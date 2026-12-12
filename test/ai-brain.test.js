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
  const brain = createAiBrain({ db, apiKey: "test-key", fetchImpl: fakeFetch });
  const result = await brain.createPlan({ telegramId: "1001", taskText: "Review my service settings" });
  assert.equal(result.status, "pending_review");
  assert.equal(brain.get(result.id).status, "pending_review");
  assert.equal(brain.list().length, 1);
  db.close();
});

test("AI brain refuses planning when API key is missing", async () => {
  const db = setup();
  const brain = createAiBrain({ db, apiKey: "", fetchImpl: async () => { throw new Error("should not call"); } });
  assert.equal(brain.isConfigured(), false);
  await assert.rejects(
    brain.createPlan({ telegramId: "1001", taskText: "Review my service settings" }),
    /OPENAI_API_KEY/
  );
  db.close();
});
