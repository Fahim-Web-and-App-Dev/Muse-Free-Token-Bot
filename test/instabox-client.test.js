const test = require("node:test");
const assert = require("node:assert/strict");
const { createInstaboxClient, isObviouslyDestructive } = require("../src/automation/instabox-client");

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" }
  });
}

test("discovers the configured machine by exact name and reads its status", async () => {
  const calls = [];
  const client = createInstaboxClient({
    apiKey: "ibk_test",
    machineName: "dev-box-server",
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      if (String(url).endsWith("/v1/machines?limit=100")) {
        return jsonResponse({ machines: [{ id: "m_test123", name: "dev-box-server", status: "running" }] });
      }
      return jsonResponse({ id: "m_test123", name: "dev-box-server", status: "running", vcpus: 4, memoryMiB: 8192 });
    }
  });
  const machine = await client.getMachine();
  assert.equal(machine.id, "m_test123");
  assert.equal(machine.status, "running");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.headers["X-API-Key"], "ibk_test");
});

test("executes a command only against the selected machine endpoint", async () => {
  const calls = [];
  const client = createInstaboxClient({
    apiKey: "ibk_test",
    machineName: "dev-box-server",
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      if (String(url).endsWith("/v1/machines?limit=100")) {
        return jsonResponse({ machines: [{ id: "m_test123", name: "dev-box-server", status: "running" }] });
      }
      return jsonResponse({ stdout: "/data\n", stderr: "", exitCode: 0 });
    }
  });
  const result = await client.exec("pwd", 30);
  assert.equal(result.stdout, "/data\n");
  assert.equal(result.exitCode, 0);
  const execCall = calls.find((call) => call.url.endsWith("/m_test123/exec"));
  assert.ok(execCall);
  assert.deepEqual(JSON.parse(execCall.options.body), { cmd: "pwd", timeoutSeconds: 30 });
});

test("blocks common catastrophic shell commands", () => {
  assert.equal(isObviouslyDestructive("rm -rf /"), true);
  assert.equal(isObviouslyDestructive("sudo mkfs.ext4 /dev/sda"), true);
  assert.equal(isObviouslyDestructive("pwd"), false);
  assert.equal(isObviouslyDestructive("ls -la /data"), false);
});

test("does not execute when the configured API key is missing", async () => {
  const client = createInstaboxClient({ apiKey: "", machineName: "dev-box-server" });
  await assert.rejects(() => client.getMachine(), /API key is not configured/);
});
