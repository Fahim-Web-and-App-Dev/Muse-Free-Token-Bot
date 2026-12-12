const test = require("node:test");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const { createTaskManager } = require("../src/automation/task-manager");
const { createWorker } = require("../src/automation/worker");

function setup() {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE users (telegram_id TEXT PRIMARY KEY, username TEXT, first_name TEXT, referred_by TEXT, joined_at TEXT DEFAULT CURRENT_TIMESTAMP)");
  db.exec("CREATE TABLE topup_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT NOT NULL, invite_code TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'submitted', admin_note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)");
  db.prepare("INSERT INTO users (telegram_id) VALUES (?)").run("1001");
  return db;
}

test("worker completes a database integrity task", async () => {
  const db = setup();
  const manager = createTaskManager(db);
  const task = manager.enqueue({ telegramId: "1001", taskType: "database_integrity_check" });
  const worker = createWorker({ db, taskManager: manager });
  worker.start();
  for (let i = 0; i < 50 && manager.get(task.id).status !== "completed"; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await worker.stop();
  assert.equal(manager.get(task.id).status, "completed");
  assert.match(manager.get(task.id).result_text, /integrity check passed/i);
  db.close();
});

test("worker produces a request summary", async () => {
  const db = setup();
  const manager = createTaskManager(db);
  const task = manager.enqueue({ telegramId: "1001", taskType: "request_summary" });
  const worker = createWorker({ db, taskManager: manager });
  worker.start();
  for (let i = 0; i < 50 && manager.get(task.id).status !== "completed"; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await worker.stop();
  assert.equal(manager.get(task.id).status, "completed");
  assert.equal(manager.get(task.id).result_text, "{}");
  db.close();
});

test("task manager rejects unregistered task types", () => {
  const db = setup();
  const manager = createTaskManager(db);
  assert.throws(() => manager.enqueue({ telegramId: "1001", taskType: "create_external_accounts" }), /not enabled/i);
  db.close();
});
