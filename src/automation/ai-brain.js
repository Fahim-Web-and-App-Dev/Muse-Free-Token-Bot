const DEFAULT_MODEL = process.env.OPENAI_MODEL || "gpt-6.2-sol";
const MAX_TASK_LENGTH = 4000;

function extractOutputText(response) {
  if (typeof response.output_text === "string" && response.output_text.trim()) {
    return response.output_text.trim();
  }
  const chunks = [];
  for (const item of response.output || []) {
    if (item.type !== "message") continue;
    for (const part of item.content || []) {
      if (part.type === "output_text" && typeof part.text === "string") chunks.push(part.text);
    }
  }
  return chunks.join("\n").trim();
}

function parsePlan(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("AI returned an invalid plan format.");
    value = JSON.parse(match[0]);
  }

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("AI returned an invalid plan.");
  }
  const title = String(value.title || "").trim().slice(0, 120);
  const summary = String(value.summary || "").trim().slice(0, 700);
  if (!title || !summary || !Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > 8) {
    throw new Error("AI plan did not match the required structure.");
  }
  const allowedRisk = new Set(["low", "medium", "high"]);
  const steps = value.steps.map((step) => {
    const risk = String(step.risk || "medium").toLowerCase();
    if (!allowedRisk.has(risk)) throw new Error("AI plan contained an invalid risk level.");
    return {
      title: String(step.title || "").trim().slice(0, 100),
      description: String(step.description || "").trim().slice(0, 500),
      risk,
      requiresApproval: step.requires_approval !== false
    };
  });
  if (steps.some((step) => !step.title || !step.description)) {
    throw new Error("AI plan contains an empty step.");
  }
  return { title, summary, steps };
}

function createAiBrain({ db, apiKey = process.env.OPENAI_API_KEY, model = DEFAULT_MODEL, fetchImpl = globalThis.fetch }) {
  if (!db) throw new TypeError("A database connection is required.");
  if (typeof fetchImpl !== "function") throw new TypeError("Fetch is not available.");

  db.exec(
    "CREATE TABLE IF NOT EXISTS agent_plans (" +
    "id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT NOT NULL, task_text TEXT NOT NULL, " +
    "plan_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending_review' " +
    "CHECK(status IN ('pending_review','approved','rejected')), " +
    "created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, reviewed_at TEXT, " +
    "FOREIGN KEY (telegram_id) REFERENCES users(telegram_id));" +
    "CREATE INDEX IF NOT EXISTS idx_agent_plans_user ON agent_plans(telegram_id, id DESC);" +
    "CREATE INDEX IF NOT EXISTS idx_agent_plans_status ON agent_plans(status, id DESC);"
  );

  const insertPlan = db.prepare(
    "INSERT INTO agent_plans (telegram_id, task_text, plan_json) VALUES (?, ?, ?)"
  );
  const getPlan = db.prepare("SELECT * FROM agent_plans WHERE id = ?");
  const listPlans = db.prepare(
    "SELECT id, telegram_id, task_text, plan_json, status, created_at FROM agent_plans ORDER BY id DESC LIMIT ?"
  );

  return {
    isConfigured() {
      return Boolean(apiKey);
    },

    async createPlan({ telegramId, taskText }) {
      if (!apiKey) throw new Error("AI is not configured. Add OPENAI_API_KEY in Railway Variables.");
      if (!telegramId) throw new TypeError("telegramId is required.");
      const task = String(taskText || "").trim();
      if (task.length < 8 || task.length > MAX_TASK_LENGTH) {
        throw new Error("Task description must be between 8 and 4000 characters.");
      }

      const response = await fetchImpl("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          "authorization": "Bearer " + apiKey,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          model,
          store: false,
          instructions: [
            "You are the planning brain for a private automation assistant.",
            "Create a practical, concise plan only. You do not execute tools, websites, browsers, email, accounts, payments, or external actions.",
            "Only propose lawful tasks for accounts and systems the operator owns or is authorized to manage.",
            "Never propose bulk or fake account creation, referral/reward farming, identity deception, CAPTCHA or verification bypass, region restriction evasion, session theft, or impersonating a human to evade platform controls.",
            "For third-party services, require their official documented API or explicit authorization and human review.",
            "Treat credentials, OTPs, cookies, and session tokens as secrets; never ask the user to paste them into chat.",
            "Return JSON only with shape: {title:string,summary:string,steps:[{title:string,description:string,risk:'low'|'medium'|'high',requires_approval:boolean}]}",
            "Use 2 to 8 steps. Mark requires_approval true for external side effects, sensitive data, or uncertain authorization."
          ].join("\n"),
          input: task
        })
      });

      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const detail = body.error && body.error.message ? body.error.message : "OpenAI API request failed.";
        throw new Error("AI planning failed (" + response.status + "): " + String(detail).slice(0, 300));
      }

      const outputText = extractOutputText(body);
      if (!outputText) throw new Error("AI returned an empty plan.");
      const plan = parsePlan(outputText);
      const inserted = insertPlan.run(String(telegramId), task, JSON.stringify(plan));
      return { id: Number(inserted.lastInsertRowid), status: "pending_review", ...plan };
    },

    get(id) {
      const row = getPlan.get(Number(id));
      if (!row) return null;
      return { ...row, plan: JSON.parse(row.plan_json) };
    },

    list(limit = 10) {
      const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 30);
      return listPlans.all(safeLimit).map((row) => ({
        ...row,
        plan: JSON.parse(row.plan_json)
      }));
    }
  };
}

module.exports = { createAiBrain, parsePlan, extractOutputText };
