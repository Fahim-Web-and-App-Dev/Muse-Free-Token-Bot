const test = require("node:test");
const assert = require("node:assert/strict");
const { validateBrowserUrl, buildInspectCommand } = require("../src/automation/browser-agent");

test("accepts public HTTP and HTTPS website URLs", () => {
  assert.equal(validateBrowserUrl("https://example.com/path?q=1"), "https://example.com/path?q=1");
  assert.equal(validateBrowserUrl("http://example.org"), "http://example.org/");
});

test("rejects non-web protocols, credentials, localhost and private IP addresses", () => {
  for (const value of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "https://user:pass@example.com",
    "http://localhost:3000",
    "http://127.0.0.1",
    "http://192.168.1.10",
    "http://169.254.169.254",
    "http://service.internal"
  ]) {
    assert.throws(() => validateBrowserUrl(value), undefined, value);
  }
});

test("builds a fixed Playwright command and safely quotes a URL", () => {
  const command = buildInspectCommand("https://example.com/?q=a%27b");
  assert.match(command, /^cd \/data\/home\/browser-agent && node -e /);
  assert.match(command, /require\("playwright"\)/);
  assert.match(command, /https:\/\/example\.com/);
  assert.ok(command.length < 1500);
});

test("rejects overly long URLs before building a command", () => {
  assert.throws(() => buildInspectCommand("https://example.com/" + "a".repeat(600)), /URL must be/);
});
