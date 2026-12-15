const MAX_TASK_LENGTH = 4000;
const { configuredProviders, requestProvider } = require("./ai-providers");

function extractOutputText(response) {
  if (typeof response.output_text === "string" && response.output_text.trim()) return response.output_text.trim();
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
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("AI returned an invalid plan.");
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
  if (steps.some((step) => !step.title || !step.description)) throw new Error("AI plan contains an empty step.");
  return { title, summary, steps };
}

function parseGeneratedFiles(text) {
  let value;
  try { value = JSON.parse(text); } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("AI returned an invalid file bundle.");
    value = JSON.parse(match[0]);
  }
  if (!value || typeof value !== "object" || !Array.isArray(value.files) || value.files.length < 1 || value.files.length > 12) throw new Error("AI file bundle must contain 1-12 files.");
  const allowed = new Set([".java",".xml",".gradle",".kts",".json",".md",".properties",".txt",".js",".ts",".html",".css",".yml",".yaml",".gitignore",".pro",".sh",".sql",".kt"]);
  let total=0; const seen=new Set();
  return value.files.map(file => {
    const path=String(file.path||"").trim(), content=String(file.content??"");
    const parts=path.split("/"), leaf=parts.at(-1)||"", ext=leaf.startsWith(".")?leaf:leaf.slice(leaf.lastIndexOf("."));
    if(!path||path.length>180||path.startsWith("/")||path.includes("\\")||parts.some(x=>!x||x==="."||x==="..")||!/^[A-Za-z0-9._/-]+$/.test(path)||!allowed.has(ext.toLowerCase())) throw new Error("Unsafe or unsupported generated path: "+path.slice(0,100));
    if(seen.has(path)) throw new Error("Duplicate generated path: "+path);
    if(content.length>40000) throw new Error("Generated file exceeds 40 KB: "+path);
    total+=content.length; if(total>120000) throw new Error("Generated bundle exceeds 120 KB.");
    seen.add(path); return {path,content};
  });
}

function createAiBrain({ db, apiKey, model, fetchImpl = globalThis.fetch, env = process.env }) {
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

  const insertPlan = db.prepare("INSERT INTO agent_plans (telegram_id, task_text, plan_json) VALUES (?, ?, ?)");
  const getPlan = db.prepare("SELECT * FROM agent_plans WHERE id = ?");
  const listPlans = db.prepare("SELECT id, telegram_id, task_text, plan_json, status, created_at FROM agent_plans ORDER BY id DESC LIMIT ?");

  function getProviders() {
    const providers = configuredProviders(env);
    if (apiKey) {
      const custom = {
        name: "openai", kind: "responses", url: "https://api.openai.com/v1/responses",
        apiKey, model: model || env.OPENAI_MODEL || ""
      };
      if (custom.model) {
        const index = providers.findIndex((provider) => provider.name === "openai");
        if (index >= 0) providers[index] = custom;
        else providers.unshift(custom);
      }
    }
    return providers;
  }

  return {
    getProviders() {
      return getProviders().map(({ name, model: providerModel }) => ({ name, model: providerModel }));
    },
    isConfigured() {
      return getProviders().length > 0;
    },
    async testProviders() {
      const freeProviderNames = new Set(["gemini", "groq", "openrouter"]);
      const providers = getProviders().filter((provider) => freeProviderNames.has(provider.name));
      const results = [];

      for (const provider of providers) {
        const startedAt = Date.now();
        try {
          const response = await requestProvider(provider, {
            instructions: "You are performing a connectivity check. Return a valid JSON object only. The object must contain a string property named status with the value OK. Do not include markdown or any text outside the JSON object.",
            input: "Return exactly this JSON object: {\"status\":\"OK\"}.",
            env,
            fetchImpl,
            timeoutMs: 7000
          });
          results.push({
            name: provider.name,
            model: provider.model,
            status: response ? "ok" : "failed",
            latencyMs: Date.now() - startedAt,
            message: response ? "API responded successfully." : "Provider returned an empty response."
          });
        } catch (error) {
          const safeMessage = String(error.message || "Provider request failed.")
            .replaceAll(provider.apiKey, "[hidden]")
            .slice(0, 180);
          results.push({
            name: provider.name,
            model: provider.model,
            status: "failed",
            latencyMs: Date.now() - startedAt,
            message: safeMessage
          });
        }
      }
      return results;
    },
    async createPlan({ telegramId, taskText }) {
      const providers = getProviders();
      if (!providers.length) {
        throw new Error("No AI provider is configured. Add a provider API key and model in Railway Variables.");
      }
      if (!telegramId) throw new TypeError("telegramId is required.");
      const task = String(taskText || "").trim();
      if (task.length < 8 || task.length > MAX_TASK_LENGTH) {
        throw new Error("Task description must be between 8 and 4000 characters.");
      }

      const instructions = [
        "You are the planning brain for a private automation assistant.",
        "Create a practical, concise plan only. You do not execute tools, websites, browsers, email, accounts, payments, or external actions.",
        "Only propose lawful tasks for accounts and systems the operator owns or is authorized to manage.",
        "Never propose bulk or fake account creation, referral/reward farming, identity deception, CAPTCHA or verification bypass, region restriction evasion, session theft, or impersonating a human to evade platform controls.",
        "For third-party services, require their official documented API or explicit authorization and human review.",
        "Treat credentials, OTPs, cookies, and session tokens as secrets; never ask the user to paste them into chat.",
        "Return JSON only with shape: {title:string,summary:string,steps:[{title:string,description:string,risk:'low'|'medium'|'high',requires_approval:boolean}]}.",
        "Use 2 to 8 steps. Mark requires_approval true for external side effects, sensitive data, or uncertain authorization."
      ].join("\n");

      let outputText = "";
      let selectedProvider = "";
      const failures = [];
      for (const provider of providers) {
        try {
          outputText = await requestProvider(provider, { instructions, input: task, env, fetchImpl });
          selectedProvider = provider.name;
          break;
        } catch (error) {
          failures.push(provider.name + ": " + error.message);
        }
      }
      if (!outputText) {
        throw new Error("All configured AI providers failed. " + failures.join(" | ").slice(0, 700));
      }

      const plan = parsePlan(outputText);
      const inserted = insertPlan.run(String(telegramId), task, JSON.stringify(plan));
      return { id: Number(inserted.lastInsertRowid), status: "pending_review", provider: selectedProvider, ...plan };
    },
    async generateFilesForStep({ taskText, plan, step, existingFiles = [] }) {
      const providers=getProviders();
      if(!providers.length) throw new Error("No AI provider is configured.");
      const instructions=[
        "You are a careful software implementation agent. Generate source files for exactly the supplied project task and current plan step.",
        "Return JSON only: {files:[{path:string,content:string}]}.",
        "Paths must be relative, never absolute, never contain .., and use text source/config/document files only.",
        "Never generate secrets, malware, credential theft, stealth, persistence, or destructive scripts.",
        "Do not output shell commands or claim to have built, tested, run, or deployed anything.",
        "Generate complete useful files. At most 12 files and 120 KB total. Use placeholders for credentials."
      ].join("\n");
      const input=JSON.stringify({originalTask:String(taskText).slice(0,4000),projectPlan:{title:plan.title,summary:plan.summary},currentStep:{title:step.title,description:step.description},filesAlreadyCreated:existingFiles.slice(-80)});
      let outputText="";
      for(const provider of providers){try{outputText=await requestProvider(provider,{instructions,input,env,fetchImpl});if(outputText)break;}catch(error){console.warn("[ai-executor] Provider failed:",provider.name,error.message);}}
      if(!outputText) throw new Error("All configured AI providers failed to generate files.");
      return parseGeneratedFiles(outputText);
    },
    get(id) {
      const row = getPlan.get(Number(id));
      if (!row) return null;
      return { ...row, plan: JSON.parse(row.plan_json) };
    },
    list(limit = 10) {
      const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 30);
      return listPlans.all(safeLimit).map((row) => ({ ...row, plan: JSON.parse(row.plan_json) }));
    }
  };
}

module.exports = { createAiBrain, parsePlan, parseGeneratedFiles, extractOutputText };
