import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

/*
 * Server-side Model Download - frontend extension
 *
 * - Listens for smd.progress / smd.done / smd.error WebSocket events
 * - Renders a floating progress panel (bottom-right) that auto-collapses
 *   to a pill when idle and stays below app modals (z-index 1000)
 * - Registers window.__smd.start, which is called by the patched
 *   downloadModel() in the core frontend bundle
 * - On completion, triggers a model-list refresh so the "Missing Models"
 *   red error clears automatically
 */

const PANEL_ID = "smd-progress-panel";
const PILL_ID   = "smd-progress-pill";
const LIST_ID   = "smd-progress-list";

const AUTOHIDE_DONE_MS = 4000;   // remove individual finished jobs after this
const AUTOCOLLAPSE_MS  = 2500;   // collapse panel to pill when all jobs done

const jobs = new Map(); // id -> job state
let collapseTimer = null;

function fmtBytes(n) {
  if (!n || n < 0) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + " " + u[i];
}

function activeCount() {
  let n = 0;
  for (const j of jobs.values()) if (j.status === "running" || j.status === "queued") n++;
  return n;
}

function ensurePanel() {
  let p = document.getElementById(PANEL_ID);
  if (p) return p;
  p = document.createElement("div");
  p.id = PANEL_ID;
  p.style.cssText = [
    "position:fixed","right:16px","bottom:16px","z-index:1000",
    "width:320px","max-height:50vh","overflow-y:auto",
    "background:rgba(24,24,27,0.95)","color:#e5e7eb",
    "border:1px solid #3f3f46","border-radius:10px",
    "box-shadow:0 10px 30px rgba(0,0,0,0.4)",
    "font:12px/1.4 system-ui,sans-serif","padding:8px 10px",
    "backdrop-filter:blur(6px)","display:none",
  ].join(";");
  p.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;gap:6px">
      <div style="font-weight:600;font-size:12px;color:#d4d4d8">Server downloads</div>
      <div style="display:flex;gap:2px">
        <button data-act="collapse" title="Collapse" style="background:transparent;border:0;color:#a1a1aa;cursor:pointer;font-size:14px;line-height:1;padding:2px 6px">–</button>
      </div>
    </div>
    <div id="${LIST_ID}"></div>
  `;
  document.body.appendChild(p);
  p.querySelector("[data-act=collapse]").onclick = () => setCollapsed(true);
  return p;
}

function ensurePill() {
  let el = document.getElementById(PILL_ID);
  if (el) return el;
  el = document.createElement("button");
  el.id = PILL_ID;
  el.style.cssText = [
    "position:fixed","right:16px","bottom:16px","z-index:1000",
    "background:rgba(24,24,27,0.9)","color:#e5e7eb",
    "border:1px solid #3f3f46","border-radius:999px",
    "padding:6px 10px","font:11px/1 system-ui,sans-serif",
    "cursor:pointer","display:none","box-shadow:0 4px 12px rgba(0,0,0,0.3)",
    "backdrop-filter:blur(6px)",
  ].join(";");
  el.onclick = () => setCollapsed(false);
  document.body.appendChild(el);
  return el;
}

function updatePill() {
  const pill = ensurePill();
  const active = activeCount();
  if (active === 0) {
    pill.style.display = "none";
    return;
  }
  // average progress across active jobs
  let totalD = 0, totalT = 0, any = false;
  for (const j of jobs.values()) {
    if (j.status === "running" || j.status === "queued") {
      if (j.total) { totalD += j.downloaded; totalT += j.total; any = true; }
    }
  }
  const pct = any && totalT ? ((totalD / totalT) * 100).toFixed(0) + "%" : "…";
  pill.textContent = `▼ ${active} download${active > 1 ? "s" : ""} · ${pct}`;
  pill.style.display = "inline-block";
}

let _userCollapsed = false;
function isUserCollapsed() { return _userCollapsed; }
function setCollapsed(collapsed) {
  _userCollapsed = collapsed;
  const panel = ensurePanel();
  const pill = ensurePill();
  if (collapsed) {
    panel.style.display = "none";
    updatePill();
  } else {
    clearTimeout(collapseTimer);
    collapseTimer = null;
    panel.style.display = "block";
    pill.style.display = "none";
  }
}

function scheduleAutoCollapse() {
  if (activeCount() > 0) return;
  clearTimeout(collapseTimer);
  collapseTimer = setTimeout(() => setCollapsed(true), AUTOCOLLAPSE_MS);
}

async function cancelJob(jobId) {
  try {
    const r = await fetch("/api/smd/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ job_id: jobId }),
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      toast("warn", "Cancel failed", d.error || ("HTTP " + r.status));
    }
  } catch (e) {
    toast("error", "Cancel error", e.message);
  }
}

function renderRow(job) {
  const panel = ensurePanel();
  const list = panel.querySelector("#" + LIST_ID);
  let row = list.querySelector(`[data-job="${job.job_id}"]`);
  if (!row) {
    row = document.createElement("div");
    row.dataset.job = job.job_id;
    row.style.cssText = "padding:6px 0;border-top:1px solid #27272a";
    if (!list.firstChild) row.style.borderTop = "0";
    row.innerHTML = `
      <div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:3px;align-items:center">
        <span class="smd-name" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1"></span>
        <span class="smd-pct" style="color:#a1a1aa;flex-shrink:0"></span>
        <button class="smd-cancel" title="Cancel" style="background:transparent;border:0;color:#a1a1aa;cursor:pointer;font-size:14px;line-height:1;padding:0 2px;display:none">×</button>
      </div>
      <div style="background:#27272a;border-radius:3px;overflow:hidden;height:4px">
        <div class="smd-bar" style="background:#3b82f6;height:100%;width:0%;transition:width .25s"></div>
      </div>
      <div class="smd-meta" style="color:#71717a;margin-top:3px;font-size:10px"></div>
    `;
    row.querySelector(".smd-cancel").onclick = () => cancelJob(job.job_id);
    list.appendChild(row);
  }
  const pct = job.total > 0 ? Math.min(100, (job.downloaded / job.total) * 100) : 0;
  row.querySelector(".smd-name").textContent = job.filename;
  row.querySelector(".smd-name").title = `${job.directory}/${job.filename}`;
  const active = job.status === "running" || job.status === "queued";
  row.querySelector(".smd-pct").textContent =
    job.status === "done"      ? "✓"
  : job.status === "error"     ? "✗"
  : job.status === "cancelled" ? "⊘"
  : (job.total ? pct.toFixed(0) + "%" : fmtBytes(job.downloaded));
  row.querySelector(".smd-cancel").style.display = active ? "inline-block" : "none";
  const bar = row.querySelector(".smd-bar");
  bar.style.width = (job.status === "done" ? 100 : pct) + "%";
  if (job.status === "done") bar.style.background = "#22c55e";
  else if (job.status === "error") bar.style.background = "#ef4444";
  else if (job.status === "cancelled") bar.style.background = "#71717a";
  const meta = row.querySelector(".smd-meta");
  meta.textContent = job.status === "error"
    ? ("Error: " + (job.error || "unknown"))
    : job.status === "cancelled"
      ? `${job.directory} · cancelled`
      : `${job.directory} · ${fmtBytes(job.downloaded)}${job.total ? " / " + fmtBytes(job.total) : ""}`;
}

function removeRow(jobId) {
  const panel = document.getElementById(PANEL_ID);
  if (!panel) return;
  const row = panel.querySelector(`[data-job="${jobId}"]`);
  if (row) row.remove();
  const list = panel.querySelector("#" + LIST_ID);
  if (list && !list.firstChild) setCollapsed(true);
}

function upsertJob(job) {
  const existing = jobs.get(job.job_id) || {};
  const merged = { ...existing, ...job };
  jobs.set(job.job_id, merged);

  // show panel (auto-open) only while jobs are active
  if (merged.status === "running" || merged.status === "queued") {
    const panel = ensurePanel();
    if (panel.style.display === "none" && !isUserCollapsed()) {
      setCollapsed(false);
    }
  }
  renderRow(merged);
  updatePill();

  if (merged.status === "done" || merged.status === "error" || merged.status === "cancelled") {
    // remove row after delay
    setTimeout(() => {
      jobs.delete(merged.job_id);
      removeRow(merged.job_id);
      updatePill();
    }, AUTOHIDE_DONE_MS);
    scheduleAutoCollapse();
  }
}

function toast(severity, summary, detail) {
  try {
    app.extensionManager?.toast?.add?.({ severity, summary, detail, life: 4000 });
  } catch (e) { /* ignore */ }
}

async function refreshAfterDownload(job) {
  try {
    if (app && typeof app.refreshComboInNodes === "function") {
      await app.refreshComboInNodes();
    }
  } catch (e) {
    console.warn("[SMD] refreshComboInNodes failed", e);
  }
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
      await refreshAfterDownload(ev.detail);
    });
    api.addEventListener("smd.error", ev => {
      upsertJob(ev.detail);
      toast("error", "Download failed", ev.detail.error || "unknown");
    });
    api.addEventListener("smd.cancelled", ev => {
      upsertJob(ev.detail);
      toast("info", "Download cancelled", `${ev.detail.directory}/${ev.detail.filename}`);
    });
    console.log("[SMD] frontend extension loaded");
  },
});
