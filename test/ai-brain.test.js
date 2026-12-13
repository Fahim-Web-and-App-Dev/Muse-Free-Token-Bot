const test = require("node:test");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const { createAiBrain, parsePlan, extractOutputText } = require("../src/automation/ai-brain");

function setup() {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE users (telegram_id TEXT PRIMARY KEY)");
  db.prepare("INSERT INTO users (telegram_id) VALUES (?)").run("1001");
  return db;
}

test("AI plan parser validates and normalizes a safe plan", () => {
  const plan = parsePlan(JSON.stringify({
    title: "Review mailbox setup",
    summary: "Check authorized mailbox configuration.",
    steps: [{ title: "Check settings", description: "Review provider settings.", risk: "low", requires_approval: false }]
  }));
  assert.equal(plan.title, "Review mailbox setup");
  assert.equal(plan.steps[0].risk, "low");
  assert.equal(plan.steps[0].requiresApproval, false);
});

test("AI plan parser rejects malformed plans", () => {
  assert.throws(() => parsePlan('{"title":"missing steps","summary":"no steps"}'), /required structure/i);
});

test("AI response text extraction reads Responses API message output", () => {
  assert.equal(extractOutputText({
    output: [{ type: "message", content: [{ type: "output_text", text: '{"title":"A"}' }] }]
  }), '{"title":"A"}');
});

test("AI brain stores a plan for admin review without executing it", async () => {
  const db = setup();
  const fakeFetch = async (url, options) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(options.method, "POST");
    return {
      ok: true,
      json: async () => ({
        output: [{
          type: "message",
          content: [{
            type: "output_text",
            text: JSON.stringify({
              title: "Check my service",
              summary: "A safe review plan.",
              steps: [{ title: "Inspect settings", description: "Review configuration.", risk: "low", requires_approval: true }]
            })
          }]
        }]
      })
    };
  };
  const brain = createAiBrain({ db, apiKey: "test-key", model: "gpt-test", fetchImpl: fakeFetch });
  const result = await brain.createPlan({ telegramId: "1001", taskText: "Review my service settings" });
  assert.equal(result.status, "pending_review");
  assert.equal(brain.get(result.id).status, "pending_review");
  assert.equal(brain.list().length, 1);
  db.close();
});

test("AI brain refuses planning when API key is missing", async () => {
  const db = setup();
  const brain = createAiBrain({ db, apiKey: "", env: {}, fetchImpl: async () => { throw new Error("should not call"); } });
  assert.equal(brain.isConfigured(), false);
  await assert.rejects(
    brain.createPlan({ telegramId: "1001", taskText: "Review my service settings" }),
    /No AI provider is configured/
  );
  db.close();
});

test("AI brain falls back from one configured provider to the next", async () => {
  const db = setup();
  const env = {
    AI_PROVIDER_ORDER: "groq,openrouter",
    GROQ_API_KEY: "groq-test",
    GROQ_MODEL: "groq-model",
    OPENROUTER_API_KEY: "router-test",
    OPENROUTER_MODEL: "router-model"
  };
  let calls = 0;
  const fakeFetch = async (url) => {
    calls += 1;
    if (url.includes("groq.com")) return { ok: false, status: 429, json: async () => ({ error: { message: "rate limited" } }) };
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify({
          title: "Fallback plan",
          summary: "Created by the backup provider.",
          steps: [{ title: "Review", description: "Review configuration.", risk: "low", requires_approval: true }]
        }) } }]
      })
    };
  };
  const brain = createAiBrain({ db, env, fetchImpl: fakeFetch });
  const result = await brain.createPlan({ telegramId: "1001", taskText: "Review my service settings" });
  assert.equal(calls, 2);
  assert.equal(result.provider, "openrouter");
  assert.equal(brain.isConfigured(), true);
  db.close();
});

test("provider registry hides API keys from its public status", () => {
  const db = setup();
  const brain = createAiBrain({
    db,
    env: { AI_PROVIDER_ORDER: "groq", GROQ_API_KEY: "secret-value", GROQ_MODEL: "test-model" },
    fetchImpl: async () => { throw new Error("not used"); }
  });
  assert.deepEqual(brain.getProviders(), [{ name: "groq", model: "test-model" }]);
  assert.equal(JSON.stringify(brain.getProviders()).includes("secret-value"), false);
  db.close();
});


test("Free provider connectivity test checks only Gemini, Groq, and OpenRouter", async () => {
  const db = setup();
  const env = {
    AI_PROVIDER_ORDER: "gemini,groq,openrouter,openai",
    GEMINI_API_KEY: "gemini-secret",
    GEMINI_MODEL: "gemini-test",
    GROQ_API_KEY: "groq-secret",
    GROQ_MODEL: "groq-test",
    OPENROUTER_API_KEY: "router-secret",
    OPENROUTER_MODEL: "router-test",
    OPENAI_API_KEY: "paid-secret",
    OPENAI_MODEL: "paid-test"
  };
  const requested = [];
  const fakeFetch = async (url) => {
    requested.push(url);
    if (url.includes("generativelanguage.googleapis.com")) {
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: "OK" }] } }] }) };
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: "OK" } }] }) };
  };
  const brain = createAiBrain({ db, env, fetchImpl: fakeFetch });
  const results = await brain.testProviders();
  assert.deepEqual(results.map((result) => result.name), ["gemini", "groq", "openrouter"]);
  assert.ok(results.every((result) => result.status === "ok"));
  assert.equal(requested.length, 3);
  assert.ok(requested.every((url) => !url.includes("api.openai.com")));
  assert.equal(JSON.stringify(results).includes("secret"), false);
  db.close();
});

test("Free provider connectivity test reports failures without exposing API keys", async () => {
  const db = setup();
  const env = {
    AI_PROVIDER_ORDER: "groq",
    GROQ_API_KEY: "groq-secret",
    GROQ_MODEL: "groq-test"
  };
  const brain = createAiBrain({
    db,
    env,
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: { message: "Invalid API key" } })
    })
  });
  const results = await brain.testProviders();
  assert.equal(results.length, 1);
  assert.equal(results[0].status, "failed");
  assert.equal(JSON.stringify(results).includes("groq-secret"), false);
  db.close();
});
