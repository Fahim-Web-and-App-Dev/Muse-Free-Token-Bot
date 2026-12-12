const crypto = require("node:crypto");

const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Muse Bot Admin</title>
<style>
:root{color-scheme:dark;--bg:#0b1020;--panel:#141c31;--line:#283451;--muted:#9aa8c7;--text:#eef3ff;--accent:#7c9cff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px system-ui,sans-serif}
main{max-width:1200px;margin:auto;padding:28px 18px}h1{margin:0 0 6px;font-size:26px}p{color:var(--muted)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin:22px 0}
.card,section{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px}
.metric{font-size:28px;font-weight:700}.muted{color:var(--muted);font-size:13px}
section{margin:14px 0;overflow:auto}h2{font-size:18px;margin:0 0 14px}
table{width:100%;border-collapse:collapse;min-width:700px}th,td{text-align:left;padding:10px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600;font-size:12px;text-transform:uppercase}
input,select,button{background:#0d1528;color:var(--text);border:1px solid var(--line);border-radius:8px;padding:9px}
button{background:#29447f;border-color:#4968ad;cursor:pointer}button:hover{filter:brightness(1.2)}
form{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}.status{font-weight:600}.error{color:#ff9e9e}
header{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
small{color:var(--muted)}#message{min-height:20px;color:#b9caff}
</style></head>
<body><main>
<header><div><h1>Muse Bot Admin</h1><p>Request operations, task queue and service overview.</p></div><button onclick="load()">Refresh data</button></header>
<div id="message"></div><div class="grid" id="metrics"></div>
<section><h2>Requests</h2><div style="overflow:auto"><table><thead><tr><th>ID</th><th>User</th><th>Code / link</th><th>Status</th><th>Created</th><th>Update</th></tr></thead><tbody id="requests"></tbody></table></div></section>
<section><h2>Automation tasks</h2><form id="taskForm"><select name="taskType"><option value="database_integrity_check">Database integrity check</option><option value="request_summary">Request summary</option><option value="cleanup_old_tasks">Cleanup old tasks</option></select><button>Queue task</button></form>
<div style="overflow:auto"><table><thead><tr><th>ID</th><th>Type</th><th>Status</th><th>Created</th><th>Updated</th></tr></thead><tbody id="tasks"></tbody></table></div></section>
<footer><small>Admin-only panel. Do not share this URL or web password. Muse reward status is not independently verified by this dashboard.</small></footer>
</main>
<script>
const $=id=>document.getElementById(id);
async function api(path,options={}){const r=await fetch('/admin/api/'+path,{...options,headers:{'content-type':'application/json',...(options.headers||{})}});if(r.status===401)throw Error('Admin authentication required.');const j=await r.json();if(!r.ok)throw Error(j.error||'Request failed');return j}
function cell(v){const e=document.createElement('td');e.textContent=v==null?'':String(v);return e}
async function load(){try{$('message').textContent='Loading…';const d=await api('overview');$('metrics').replaceChildren();for(const [k,v] of Object.entries(d.metrics)){const c=document.createElement('div');c.className='card';const n=document.createElement('div');n.className='metric';n.textContent=v;const l=document.createElement('div');l.className='muted';l.textContent=k;c.append(n,l);$('metrics').append(c)}
const req=$('requests');req.replaceChildren();for(const x of d.requests){const tr=document.createElement('tr');[x.id,x.telegram_id,x.invite_code,x.status,x.created_at].forEach(v=>tr.append(cell(v)));const td=document.createElement('td');const f=document.createElement('form');const s=document.createElement('select');['submitted','checking','completed','rejected','cancelled'].forEach(v=>{const o=document.createElement('option');o.value=v;o.textContent=v;o.selected=v===x.status;s.append(o)});const b=document.createElement('button');b.textContent='Save';f.append(s,b);f.onsubmit=async e=>{e.preventDefault();try{await api('request-status',{method:'POST',body:JSON.stringify({id:x.id,status:s.value})});$('message').textContent='Request updated.';load()}catch(err){$('message').textContent=err.message}};td.append(f);tr.append(td);req.append(tr)}
const tasks=$('tasks');tasks.replaceChildren();for(const x of d.tasks){const tr=document.createElement('tr');[x.id,x.task_type,x.status,x.created_at,x.updated_at].forEach(v=>tr.append(cell(v)));tasks.append(tr)}$('message').textContent='Updated just now.'}catch(e){$('message').textContent=e.message}}
$('taskForm').onsubmit=async e=>{e.preventDefault();try{await api('tasks',{method:'POST',body:JSON.stringify({taskType:e.target.taskType.value})});$('message').textContent='Task queued.';load()}catch(err){$('message').textContent=err.message}}
load();setInterval(load,30000);
</script></body></html>`;
function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function createDashboard({ db, taskManager, adminIds, notifyUser }) {
  const username = process.env.ADMIN_WEB_USER || "";
  const password = process.env.ADMIN_WEB_PASSWORD || "";
  const enabled = username.length > 0 && password.length >= 16;
  const getJson = (res, status, data) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(data));
  };
  function authorized(req) {
    if (!enabled) return false;
    const header = req.headers.authorization || "";
    if (!header.startsWith("Basic ")) return false;
    let decoded;
    try { decoded = Buffer.from(header.slice(6), "base64").toString("utf8"); } catch { return false; }
    const split = decoded.indexOf(":");
    if (split < 0) return false;
    return safeEqual(decoded.slice(0, split), username) && safeEqual(decoded.slice(split + 1), password);
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let body = "";
      req.on("data", chunk => {
        body += chunk;
        if (body.length > 8192) { reject(new Error("Request body too large.")); req.destroy(); }
      });
      req.on("end", () => {
        try { resolve(body ? JSON.parse(body) : {}); }
        catch { reject(new Error("Invalid JSON body.")); }
      });
      req.on("error", reject);
    });
  }
  return async function handle(req, res) {
    const rawPathname = new URL(req.url, "http://localhost").pathname;
    const pathname = rawPathname === "/admin/" ? "/admin" : rawPathname;
    if (pathname !== "/admin" && !pathname.startsWith("/admin/api/")) return false;
    if (!enabled) { getJson(res, 404, { error: "Admin dashboard is not configured." }); return true; }
    if (process.env.NODE_ENV === "production" && req.headers["x-forwarded-proto"] !== "https") {
      getJson(res, 403, { error: "HTTPS is required for the admin dashboard." }); return true;
    }
    if (!authorized(req)) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="Muse Bot Admin", charset="UTF-8"', "cache-control": "no-store" });
      res.end("Authentication required."); return true;
    }
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("referrer-policy", "no-referrer");
    if (req.method === "GET" && pathname === "/admin") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'" });
      res.end(PAGE); return true;
    }
    if (req.method === "GET" && pathname === "/admin/api/overview") {
      const metrics = {
        users: db.prepare("SELECT COUNT(*) n FROM users").get().n,
        requests: db.prepare("SELECT COUNT(*) n FROM topup_requests").get().n,
        submitted: db.prepare("SELECT COUNT(*) n FROM topup_requests WHERE status='submitted'").get().n,
        checking: db.prepare("SELECT COUNT(*) n FROM topup_requests WHERE status='checking'").get().n,
        admin_marked_completed: db.prepare("SELECT COUNT(*) n FROM topup_requests WHERE status='completed'").get().n,
        queued_tasks: taskManager.getCounts().queued || 0,
        running_tasks: taskManager.getCounts().running || 0
      };
      const requests = db.prepare("SELECT id,telegram_id,invite_code,status,created_at FROM topup_requests ORDER BY id DESC LIMIT 100").all();
      const tasks = taskManager.listAllTasks(50);
      getJson(res, 200, { metrics, requests, tasks }); return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/request-status") {
      const body = await readBody(req);
      const id = Number(body.id);
      const status = String(body.status || "");
      if (!Number.isSafeInteger(id) || id < 1 || !["submitted","checking","completed","rejected","cancelled"].includes(status)) {
        getJson(res, 400, { error: "Invalid request ID or status." }); return true;
      }
      const note = String(body.note || "").trim().slice(0, 1000);
      const request = db.prepare("SELECT telegram_id FROM topup_requests WHERE id=?").get(id);
      if (!request) { getJson(res,404,{error:"Request not found."}); return true; }
      db.prepare("UPDATE topup_requests SET status=?,admin_note=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(status,note || null,id);
      let notificationSent = false;
      if (typeof notifyUser === "function") {
        try {
          const labels = { submitted: "submitted", checking: "being reviewed", completed: "marked completed by an admin (not independently verified by Muse)", rejected: "rejected", cancelled: "cancelled" };
          await notifyUser(request.telegram_id, "Your Muse request #" + id + " was " + labels[status] + "." + (note ? "\nAdmin note: " + note : ""));
          notificationSent = true;
        } catch (error) {
          console.warn("[dashboard] User notification failed for request #" + id + ":", error.message);
        }
      }
      getJson(res,200,{ok:true,notificationSent}); return true;
    }
    if (req.method === "POST" && pathname === "/admin/api/tasks") {
      const body = await readBody(req);
      const taskType = String(body.taskType || "");
      const adminId = [...adminIds][0];
      if (!adminId) { getJson(res, 503, { error: "Configure ADMIN_IDS before queueing tasks." }); return true; }
      try {
        db.prepare("INSERT OR IGNORE INTO users (telegram_id) VALUES (?)").run(adminId);
        const task = taskManager.enqueue({ telegramId: adminId, taskType, payload: { source: "admin_dashboard" } });
        getJson(res, 201, { ok: true, taskId: task.id }); return true;
      } catch (error) { getJson(res,400,{error:error.message}); return true; }
    }
    getJson(res,404,{error:"Not found."}); return true;
  };
}
module.exports = { createDashboard };
