const test = require("node:test");
const assert = require("node:assert/strict");
const { parseNaturalCommand } = require("../src/automation/natural-command");

test("maps Bangla and English read-only requests to fixed commands", () => {
  assert.equal(parseNaturalCommand("বর্তমান ফোল্ডার দেখাও").command, "pwd");
  assert.equal(parseNaturalCommand("ডিস্ক স্পেস").command, "df -h");
  assert.equal(parseNaturalCommand("মেমোরি দেখাও").command, "free -h");
  assert.match(parseNaturalCommand("system status").command, /uptime/);
});

test("allows explicit workspace test and check tasks", () => {
  assert.match(parseNaturalCommand("test").command, /npm test/);
  assert.match(parseNaturalCommand("কোড চেক করো").command, /npm run check/);
});

test("rejects arbitrary or destructive natural language", () => {
  assert.throws(() => parseNaturalCommand("সব ফাইল মুছে দাও"), /নিরাপদ preset/);
  assert.throws(() => parseNaturalCommand(""), /১–৩০০/);
});
