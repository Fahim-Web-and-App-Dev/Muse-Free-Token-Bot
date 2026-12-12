const ALLOWED_TASK_TYPES = new Set([
  "mailbox_health_check",
  "email_inventory",
  "browser_compatibility_check",
  "manual_account_review"
]);

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

function createTaskManager(db) {
  if (!db) throw new TypeError("A database connection is required.");

  db.exec(`
    CREATE TABLE IF NOT EXISTS automation_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id TEXT NOT NULL,
      task_type TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'queued'
        CHECK(status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
      result_text TEXT,
      error_text TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (telegram_id) REFERENCES users(telegram_id)
    );
    CREATE INDEX IF NOT EXISTS idx_automation_tasks_status
      ON automation_tasks(status, id);
    CREATE INDEX IF NOT EXISTS idx_automation_tasks_user
      ON automation_tasks(telegram_id, id DESC);
  `);

  const insertTask = db.prepare(
    "INSERT INTO automation_tasks (telegram_id, task_type, payload_json) VALUES (?, ?, ?)"
  );
  const getTask = db.prepare("SELECT * FROM automation_tasks WHERE id = ?");
  const listForUser = db.prepare(
    "SELECT id, task_type, status, created_at, updated_at FROM automation_tasks WHERE telegram_id = ? ORDER BY id DESC LIMIT ?"
  );
  const listAll = db.prepare(
    "SELECT id, telegram_id, task_type, status, created_at, updated_at FROM automation_tasks ORDER BY id DESC LIMIT ?"
  );
  const counts = db.prepare(
    "SELECT status, COUNT(*) AS count FROM automation_tasks GROUP BY status"
  );
  const claimNext = db.prepare(
    "UPDATE automation_tasks SET status = 'running', updated_at = CURRENT_TIMESTAMP WHERE id = (SELECT id FROM automation_tasks WHERE status = 'queued' ORDER BY id LIMIT 1) AND status = 'queued'"
  );
  const finish = db.prepare(
    "UPDATE automation_tasks SET status = ?, result_text = ?, error_text = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'running'"
  );

  return {
    enqueue({ telegramId, taskType, payload = {} }) {
      if (!telegramId) throw new TypeError("telegramId is required.");
      if (!ALLOWED_TASK_TYPES.has(taskType)) {
        throw new Error("This automation task type is not enabled by policy.");
      }
      const serialized = JSON.stringify(payload);
      if (serialized.length > 8000) throw new Error("Task payload is too large.");
      const result = insertTask.run(String(telegramId), taskType, serialized);
      return getTask.get(Number(result.lastInsertRowid));
    },

    get(id) {
      return getTask.get(Number(id)) || null;
    },

    listForUser(telegramId, limit = 10) {
      return listForUser.all(String(telegramId), Math.min(Math.max(Number(limit) || 10, 1), 50));
    },

    listAllTasks(limit = 30) {
      return listAll.all(Math.min(Math.max(Number(limit) || 30, 1), 100));
    },

    getCounts() {
      return Object.fromEntries(counts.all().map((row) => [row.status, row.count]));
    },

    claimNext() {
      const claim = db.transaction(() => {
        const result = claimNext.run();
        if (!result.changes) return null;
        return db.prepare(
          "SELECT * FROM automation_tasks WHERE status = 'running' ORDER BY updated_at DESC, id DESC LIMIT 1"
        ).get() || null;
      });
      return claim();
    },

    complete(id, resultText = "") {
      return finish.run("completed", String(resultText).slice(0, 4000), null, Number(id)).changes === 1;
    },

    fail(id, errorText = "") {
      return finish.run("failed", null, String(errorText).slice(0, 2000), Number(id)).changes === 1;
    },

    cancel(id, telegramId) {
      return db.prepare(
        "UPDATE automation_tasks SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND telegram_id = ? AND status = 'queued'"
      ).run(Number(id), String(telegramId)).changes === 1;
    },

    isTerminal(status) {
      return TERMINAL_STATUSES.has(status);
    }
  };
}

module.exports = { createTaskManager, ALLOWED_TASK_TYPES };
