"""Server-side Model Download for ComfyUI.

Intercepts the built-in "Missing Models" panel Download button and redirects
the download to the ComfyUI server, rather than the user's browser.

- Registers POST /api/smd/download endpoint (starts an async background download)
- Registers GET  /api/smd/status endpoint (returns all active/recent downloads)
- Patches the bundled frontend module `missingModelDownload-*.js` so that
  `downloadModel()` calls the endpoint instead of creating a detached <a> tag.

The frontend patch is idempotent and re-applied on every ComfyUI startup,
surviving frontend package upgrades.
"""

from __future__ import annotations

import asyncio
import glob
import logging
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any

import aiohttp
from aiohttp import web

import folder_paths  # type: ignore
from server import PromptServer  # type: ignore

log = logging.getLogger("server-model-download")

NODE_CLASS_MAPPINGS: dict[str, Any] = {}
NODE_DISPLAY_NAME_MAPPINGS: dict[str, Any] = {}
WEB_DIRECTORY = "./web"

_DOWNLOADS: dict[str, dict[str, Any]] = {}
_PATCH_MARKER = "/*SMD_PATCHED*/"


# ---------------------------------------------------------------------------
# Frontend patcher
# ---------------------------------------------------------------------------

def _find_bundle() -> Path | None:
    try:
        import comfyui_frontend_package  # type: ignore
    except ImportError:
        return None
    base = Path(comfyui_frontend_package.__file__).parent / "static" / "assets"
    matches = sorted(base.glob("missingModelDownload-*.js"))
    for p in matches:
        text = p.read_text(encoding="utf-8", errors="ignore")
        if "function downloadModel(" in text:
            return p
    return None


def _build_replacement(var_t: str, var_n: str) -> str:
    """Replacement body for downloadModel(t, n).

    Delegates to the global handler registered by our frontend extension
    (smd/download-ui.js). Falls back to a plain fetch+toast if the extension
    did not load.
    """
    return (
        f"function downloadModel({var_t},{var_n}){{"
        f"try{{if(window.__smd&&window.__smd.start){{window.__smd.start({var_t});return;}}}}"
        "catch(e){console.error('[SMD] extension handler error',e);}"
        "try{"
        "fetch('/api/smd/download',{method:'POST',headers:{'Content-Type':'application/json'},"
        f"body:JSON.stringify({{url:{var_t}.url,filename:{var_t}.name,directory:{var_t}.directory}})"
        "}).then(function(r){return r.json()}).then(function(d){console.log('[SMD] queued',d)})"
        ".catch(function(e){console.error('[SMD] error',e);});"
        "}catch(e){console.error('[SMD] exception',e);}"
        "}"
    )


def _patch_bundle(path: Path) -> bool:
    """Patch the downloadModel function in the minified bundle.

    Returns True if a patch was applied, False if already patched or not found.
    """
    src = path.read_text(encoding="utf-8")
    if _PATCH_MARKER in src:
        return False

    # Match `function downloadModel(X,Y){`
    m = re.search(r"function downloadModel\((\w+),(\w+)\)\{", src)
    if not m:
        log.warning("[SMD] downloadModel signature not found in %s", path.name)
        return False

    start = m.start()
    body_start = m.end()

    # Find matching closing brace by counting
    depth = 1
    i = body_start
    n = len(src)
    in_str: str | None = None
    escape = False
    while i < n and depth > 0:
        ch = src[i]
        if in_str:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == in_str:
                in_str = None
        else:
            if ch in ("'", '"', "`"):
                in_str = ch
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    break
        i += 1
    if depth != 0:
        log.warning("[SMD] could not find closing brace of downloadModel")
        return False
    end = i + 1  # include closing brace

    replacement = _PATCH_MARKER + _build_replacement(m.group(1), m.group(2))
    patched = src[:start] + replacement + src[end:]

    # Keep a one-time backup
    backup = path.with_suffix(path.suffix + ".smd-backup")
    if not backup.exists():
        backup.write_text(src, encoding="utf-8")

    path.write_text(patched, encoding="utf-8")
    return True


def _apply_patch() -> None:
    bundle = _find_bundle()
    if not bundle:
        log.warning("[SMD] Could not locate missingModelDownload bundle; patch skipped")
        return
    try:
        if _patch_bundle(bundle):
            log.info("[SMD] Patched %s", bundle.name)
        else:
            log.info("[SMD] %s already patched", bundle.name)
    except Exception as e:
        log.exception("[SMD] Failed to patch bundle: %s", e)


# ---------------------------------------------------------------------------
# Download worker
# ---------------------------------------------------------------------------

def _resolve_save_dir(directory: str) -> Path:
    """Resolve a ComfyUI model folder name to a filesystem path."""
    try:
        paths = folder_paths.get_folder_paths(directory)
    except Exception:
        paths = None
    if paths:
        return Path(paths[0])
    # fallback: models/<directory>
    base = Path(folder_paths.models_dir) if hasattr(folder_paths, "models_dir") else Path("models")
    return base / directory


def _sanitize_filename(name: str) -> str:
    name = os.path.basename(name)
    # strip path traversal chars
    name = name.replace("\x00", "").strip()
    if not name or name in (".", ".."):
        raise ValueError("invalid filename")
    return name


def _emit(event: str, payload: dict[str, Any]) -> None:
    try:
        PromptServer.instance.send_sync(event, payload)
    except Exception:
        pass


def _cleanup_partial(tmp_path: Path) -> None:
    try:
        if tmp_path.exists():
            tmp_path.unlink()
    except Exception:
        pass


async def _download_task(job_id: str, url: str, save_path: Path, filename: str, directory: str) -> None:
    job = _DOWNLOADS[job_id]
    tmp_path = save_path / (filename + ".partial")
    final_path = save_path / filename
    save_path.mkdir(parents=True, exist_ok=True)

    _emit("smd.progress", {
        "job_id": job_id, "status": "running", "filename": filename, "directory": directory,
        "url": url, "downloaded": 0, "total": 0,
    })

    try:
        timeout = aiohttp.ClientTimeout(total=None, sock_read=300)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.get(url, allow_redirects=True) as resp:
                if resp.status >= 400:
                    raise RuntimeError(f"HTTP {resp.status}")
                total = int(resp.headers.get("content-length") or 0)
                job["total"] = total
                downloaded = 0
                last_emit = 0.0
                with open(tmp_path, "wb") as f:
                    async for chunk in resp.content.iter_chunked(1024 * 256):
                        f.write(chunk)
                        downloaded += len(chunk)
                        job["downloaded"] = downloaded
                        now = time.monotonic()
                        if now - last_emit >= 0.5:
                            _emit("smd.progress", {
                                "job_id": job_id, "status": "running",
                                "filename": filename, "directory": directory,
                                "downloaded": downloaded, "total": total,
                            })
                            last_emit = now
        tmp_path.rename(final_path)
        job["status"] = "done"
        job["finished_at"] = time.time()
        log.info("[SMD] Finished: %s", final_path)
        _emit("smd.done", {
            "job_id": job_id, "status": "done", "filename": filename,
            "directory": directory, "path": str(final_path),
            "downloaded": job.get("downloaded", 0), "total": job.get("total", 0),
        })
    except asyncio.CancelledError:
        job["status"] = "cancelled"
        job["finished_at"] = time.time()
        _cleanup_partial(tmp_path)
        log.info("[SMD] Cancelled: %s", filename)
        _emit("smd.cancelled", {
            "job_id": job_id, "status": "cancelled",
            "filename": filename, "directory": directory,
        })
        raise
    except Exception as e:
        job["status"] = "error"
        job["error"] = str(e)
        job["finished_at"] = time.time()
        log.exception("[SMD] Download failed for %s: %s", filename, e)
        _cleanup_partial(tmp_path)
        _emit("smd.error", {
            "job_id": job_id, "status": "error", "filename": filename,
            "directory": directory, "error": str(e),
        })
    finally:
        job.pop("task", None)


# ---------------------------------------------------------------------------
# HTTP routes
# ---------------------------------------------------------------------------

@PromptServer.instance.routes.post("/api/smd/download")
async def _route_download(request: web.Request) -> web.Response:
    try:
        data = await request.json()
    except Exception:
        return web.json_response({"error": "invalid json"}, status=400)

    url = (data.get("url") or "").strip()
    filename = (data.get("filename") or "").strip()
    directory = (data.get("directory") or "").strip()

    if not url or not filename or not directory:
        return web.json_response({"error": "url, filename, directory required"}, status=400)
    if not (url.startswith("http://") or url.startswith("https://")):
        return web.json_response({"error": "unsupported url scheme"}, status=400)

    try:
        filename = _sanitize_filename(filename)
    except ValueError as e:
        return web.json_response({"error": str(e)}, status=400)

    # Block traversal on directory
    if "/" in directory or "\\" in directory or directory.startswith("."):
        return web.json_response({"error": "invalid directory"}, status=400)

    save_dir = _resolve_save_dir(directory)
    final_path = save_dir / filename

    if final_path.exists():
        return web.json_response({
            "error": f"file already exists at {final_path}",
            "path": str(final_path),
        }, status=409)

    job_id = uuid.uuid4().hex
    _DOWNLOADS[job_id] = {
        "id": job_id,
        "url": url,
        "filename": filename,
        "directory": directory,
        "path": str(final_path),
        "status": "running",
        "downloaded": 0,
        "total": 0,
        "started_at": time.time(),
    }
    task = asyncio.create_task(_download_task(job_id, url, save_dir, filename, directory))
    _DOWNLOADS[job_id]["task"] = task

    log.info("[SMD] Queued download: %s -> %s", url, final_path)
    return web.json_response({
        "job_id": job_id,
        "filename": filename,
        "directory": directory,
        "path": str(final_path),
    })


@PromptServer.instance.routes.get("/api/smd/status")
async def _route_status(request: web.Request) -> web.Response:
    # Strip non-serializable task handle from response
    jobs = [{k: v for k, v in j.items() if k != "task"} for j in _DOWNLOADS.values()]
    return web.json_response({"jobs": jobs})


@PromptServer.instance.routes.post("/api/smd/cancel")
async def _route_cancel(request: web.Request) -> web.Response:
    try:
        data = await request.json()
    except Exception:
        return web.json_response({"error": "invalid json"}, status=400)
    job_id = (data.get("job_id") or "").strip()
    if not job_id:
        return web.json_response({"error": "job_id required"}, status=400)
    job = _DOWNLOADS.get(job_id)
    if not job:
        return web.json_response({"error": "unknown job"}, status=404)
    task: asyncio.Task | None = job.get("task")
    if task is None or task.done():
        return web.json_response({"error": "job not active"}, status=409)
    task.cancel()
    return web.json_response({"job_id": job_id, "status": "cancelling"})


# ---------------------------------------------------------------------------
# Init
# ---------------------------------------------------------------------------

_apply_patch()
log.info("[SMD] server-model-download loaded")
