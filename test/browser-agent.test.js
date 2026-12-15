const test = require("node:test");
const assert = require("node:assert/strict");
const { gunzipSync } = require("node:zlib");
const {
  validateBrowserUrl,
  parseBrowserRequest,
  buildInspectCommand
} = require("../src/automation/browser-agent");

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

test("parses inspect, click, type and bounded scroll requests", () => {
  assert.equal(parseBrowserRequest("https://example.com").mode, "inspect");
  assert.deepEqual(parseBrowserRequest("click https://example.com | Learn more"), {
    mode: "click", url: "https://example.com/", target: "Learn more"
  });
  assert.deepEqual(parseBrowserRequest("type https://example.com | Search | hello world"), {
    mode: "type", url: "https://example.com/", field: "Search", value: "hello world"
  });
  assert.equal(parseBrowserRequest("scroll https://example.com | -500").pixels, -500);
});

test("rejects unsafe type targets and OTP-like values", () => {
  assert.throws(() => parseBrowserRequest("type https://example.com | Password | secret"), /Password, OTP/);
  assert.throws(() => parseBrowserRequest("type https://example.com | Verification code | 123456"), /Password, OTP/);
  assert.throws(() => parseBrowserRequest("type https://example.com | Search | 123456"), /Password, OTP/);
});

test("rejects ambiguous, malformed and excessive browser actions", () => {
  assert.throws(() => parseBrowserRequest("click https://example.com | "), /must not be empty/);
  assert.throws(() => parseBrowserRequest("scroll https://example.com | 2501"), /between -2000 and 2000/);
  assert.throws(() => parseBrowserRequest("type https://example.com | Search | " + "x".repeat(301)), /maximum 300/);
  assert.throws(() => parseBrowserRequest("execute https://example.com"), /Use:/);
});

test("builds a fixed Playwright command with action arguments safely quoted", () => {
  const command = buildInspectCommand("type https://example.com | Search | hello 'world'");
  assert.match(command, /^cd \/data\/home\/browser-agent && node -e /);
  assert.match(command, /node:zlib/);
  assert.match(command, /https:\/\/example\.com/);
  assert.match(command, /base64/);
  assert.ok(command.length <= 1500);
});

test("rejects overly long URLs before building a command", () => {
  assert.throws(() => buildInspectCommand("https://example.com/" + "a".repeat(600)), /URL must be/);
});


test("keeps click, type and scroll commands under the InstaBox 1500-character limit", () => {
  for (const input of [
    "https://example.com",
    "click https://example.com | Learn more",
    "type https://example.com | Search | hello world",
    "scroll https://example.com | 600"
  ]) assert.ok(buildInspectCommand(input).length <= 1500, input);
});

test("gzip loader decodes the runner before shifting URL and action arguments", () => {
  const command = buildInspectCommand("click https://example.com | Learn more");
  const encoded = command.match(/'([A-Za-z0-9+/=]{100,})' 'https:\\/\\/example\\.com\\/'/);
  assert.ok(encoded, "compressed runner argument should be present");
  const runner = gunzipSync(Buffer.from(encoded[1], "base64")).toString();
  assert.match(runner, /getByText\\(a\\.target,\\{exact:true\\}\\)/);
  const loader = command.match(/node -e '([^']+)'/);
  assert.ok(loader, "node loader should be present");
  assert.match(loader[1], /s=process\\.argv\\[1\\]/);
  assert.match(loader[1], /process\\.argv\\.splice\\(1,1\\)/);
  assert.match(loader[1], /Buffer\\.from\\(s,"base64"\\)/);
});
