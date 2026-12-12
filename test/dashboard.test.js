const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const Database = require("better-sqlite3");
const { createTaskManager } = require("../src/automation/task-manager");
const { createDashboard } = require("../src/web/dashboard");

test("admin dashboard requires authentication and queues safe tasks", async () => {
  process.env.ADMIN_WEB_USER = "dashboard-admin";
  process.env.ADMIN_WEB_PASSWORD = "test-password-long-enough-123";
  const db = new Database(":memory:");
  db.exec("CREATE TABLE users (telegram_id TEXT PRIMARY KEY, username TEXT, first_name TEXT, referred_by TEXT, joined_at TEXT DEFAULT CURRENT_TIMESTAMP)");
  db.exec("CREATE TABLE topup_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT NOT NULL, invite_code TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'submitted', admin_note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)");
  const taskManager = createTaskManager(db);
  const handler = createDashboard({ db, taskManager, adminIds: new Set(["9001"]) });
  const server = http.createServer(async (req, res) => {
    const handled = await handler(req, res);
    if (!handled) { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const auth = "Basic " + Buffer.from("dashboard-admin:test-password-long-enough-123").toString("base64");
  try {
    const denied = await fetch(base + "/admin");
    assert.equal(denied.status, 401);
    const page = await fetch(base + "/admin", { headers: { authorization: auth } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Muse Bot Admin/);
    const slashPage = await fetch(base + "/admin/", { headers: { authorization: auth } });
    assert.equal(slashPage.status, 200);
    assert.match(await slashPage.text(), /Muse Bot Admin/);
    const queued = await fetch(base + "/admin/api/tasks", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ taskType: "database_integrity_check" })
    });
    assert.equal(queued.status, 201);
    assert.equal(taskManager.listAllTasks(10).length, 1);
    assert.equal(taskManager.listAllTasks(10)[0].telegram_id, "9001");
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.close();
    delete process.env.ADMIN_WEB_USER;
    delete process.env.ADMIN_WEB_PASSWORD;
  }
});
