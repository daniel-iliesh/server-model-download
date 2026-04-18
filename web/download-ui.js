import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

/*
 * Server-side Model Download - frontend extension
 *
 * - Listens for smd.progress / smd.done / smd.error WebSocket events
 * - Renders a floating progress panel (bottom-right)
 * - Registers window.__smd.start, which is called by the patched
 *   downloadModel() in the core frontend bundle
 * - On completion, triggers a model-list refresh so the "Missing Models"
 *   red error clears automatically
 */

const PANEL_ID = "smd-progress-panel";
const LIST_ID = "smd-progress-list";

function fmtBytes(n) {
  if (!n || n < 0) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + " " + u[i];
}

function ensurePanel() {
  let p = document.getElementById(PANEL_ID);
  if (p) return p;
  p = document.createElement("div");
  p.id = PANEL_ID;
  p.style.cssText = [
    "position:fixed","right:16px","bottom:16px","z-index:99999",
    "width:340px","max-height:60vh","overflow-y:auto",
    "background:rgba(24,24,27,0.95)","color:#e5e7eb",
    "border:1px solid #3f3f46","border-radius:10px",
    "box-shadow:0 10px 30px rgba(0,0,0,0.4)",
    "font:12px/1.4 system-ui,sans-serif","padding:10px 12px",
    "backdrop-filter:blur(6px)","display:none",
  ].join(";");
  p.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
      <div style="font-weight:600;font-size:13px">Server Model Downloads</div>
      <button id="smd-close" title="Hide" style="background:transparent;border:0;color:#a1a1aa;cursor:pointer;font-size:16px;line-height:1">×</button>
    </div>
    <div id="${LIST_ID}"></div>
  `;
  document.body.appendChild(p);
  p.querySelector("#smd-close").onclick = () => { p.style.display = "none"; };
  return p;
}

function upsertJob(job) {
  const panel = ensurePanel();
  panel.style.display = "block";
  const list = panel.querySelector("#" + LIST_ID);
  let row = list.querySelector(`[data-job="${job.job_id}"]`);
  if (!row) {
    row = document.createElement("div");
    row.dataset.job = job.job_id;
    row.style.cssText = "padding:8px 0;border-top:1px solid #27272a";
    if (!list.firstChild) row.style.borderTop = "0";
    row.innerHTML = `
      <div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:4px">
        <span class="smd-name" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span>
        <span class="smd-pct" style="color:#a1a1aa;flex-shrink:0"></span>
      </div>
      <div style="background:#27272a;border-radius:4px;overflow:hidden;height:6px">
        <div class="smd-bar" style="background:#3b82f6;height:100%;width:0%;transition:width .25s"></div>
      </div>
      <div class="smd-meta" style="color:#71717a;margin-top:4px;font-size:11px"></div>
    `;
    list.appendChild(row);
  }
  const pct = job.total > 0 ? Math.min(100, (job.downloaded / job.total) * 100) : 0;
  row.querySelector(".smd-name").textContent = job.filename;
  row.querySelector(".smd-name").title = `${job.directory}/${job.filename}`;
  row.querySelector(".smd-pct").textContent =
    job.status === "done" ? "✓ done"
    : job.status === "error" ? "✗ error"
    : (job.total ? pct.toFixed(1) + "%" : fmtBytes(job.downloaded));
  const bar = row.querySelector(".smd-bar");
  bar.style.width = (job.status === "done" ? 100 : pct) + "%";
  if (job.status === "done") bar.style.background = "#22c55e";
  else if (job.status === "error") bar.style.background = "#ef4444";
  const meta = row.querySelector(".smd-meta");
  if (job.status === "error") {
    meta.textContent = "Error: " + (job.error || "unknown");
  } else {
    meta.textContent = `${job.directory} · ${fmtBytes(job.downloaded)}${job.total ? " / " + fmtBytes(job.total) : ""}`;
  }
}

function toast(severity, summary, detail) {
  try {
    app.extensionManager?.toast?.add?.({ severity, summary, detail, life: 5000 });
  } catch (e) { /* ignore */ }
}

async function refreshAfterDownload(job) {
  // Best-effort: tell ComfyUI to re-read model lists so the missing model
  // warning clears. refreshComboInNodes re-fetches object_info and updates
  // widget choices, which feeds the "Missing Models" panel.
  try {
    if (app && typeof app.refreshComboInNodes === "function") {
      await app.refreshComboInNodes();
    }
  } catch (e) {
    console.warn("[SMD] refreshComboInNodes failed", e);
  }
  // Nudge the asset store if exposed (best-effort, may not exist in all versions)
  try {
    const store = window.__pinia_stores?.assets;
    if (store && typeof store.invalidateCategory === "function") {
      store.invalidateCategory(job.directory);
    }
  } catch (e) { /* ignore */ }
}

window.__smd = window.__smd || {};
window.__smd.start = async function(model) {
  try {
    const resp = await fetch("/api/smd/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: model.url,
        filename: model.name,
        directory: model.directory,
      }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      toast("error", "Server download failed", data?.error || "unknown error");
      return;
    }
    upsertJob({
      job_id: data.job_id,
      filename: data.filename,
      directory: data.directory,
      downloaded: 0,
      total: 0,
      status: "queued",
    });
    toast("info", "Server download queued", `${data.directory}/${data.filename}`);
  } catch (e) {
    toast("error", "Server download error", e.message);
  }
};

app.registerExtension({
  name: "ServerModelDownload",
  async setup() {
    api.addEventListener("smd.progress", ev => upsertJob(ev.detail));
    api.addEventListener("smd.done", async ev => {
      upsertJob(ev.detail);
      toast("success", "Download finished", `${ev.detail.directory}/${ev.detail.filename}`);
      await refreshAfterDownload(ev.detail);
    });
    api.addEventListener("smd.error", ev => {
      upsertJob(ev.detail);
      toast("error", "Download failed", ev.detail.error || "unknown");
    });
    console.log("[SMD] frontend extension loaded");
  },
});
