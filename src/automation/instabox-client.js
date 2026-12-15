const { randomUUID } = require("node:crypto");

const API_BASE = "https://api.instabox.sh";
const MAX_COMMAND_LENGTH = 1500;

function createInstaboxClient({
  apiKey = process.env.INSTABOX_API_KEY,
  machineId = process.env.INSTABOX_MACHINE_ID,
  machineName = process.env.INSTABOX_MACHINE_NAME || "dev-box-server",
  fetchImpl = globalThis.fetch
} = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("Fetch is not available.");

  async function request(path, options = {}) {
    if (!apiKey) throw new Error("InstaBox API key is not configured in Railway Variables.");
    const headers = {
      "X-API-Key": apiKey,
      Accept: "application/json",
      ...(options.headers || {})
    };
    const response = await fetchImpl(API_BASE + path, {
      ...options,
      headers,
      signal: options.signal || AbortSignal.timeout(15_000)
    });
    const raw = await response.text();
    let body = {};
    if (raw) {
      try { body = JSON.parse(raw); }
      catch { body = { message: raw.slice(0, 500) }; }
    }
    if (!response.ok) {
      const detail = body?.error?.message || body?.message || body?.error || response.statusText;
      const error = new Error("InstaBox API (" + response.status + "): " + String(detail).slice(0, 300));
      error.status = response.status;
      throw error;
    }
    return body;
  }

  function extractMachines(body) {
    if (Array.isArray(body)) return body;
    for (const key of ["machines", "items", "data", "results"]) {
      if (Array.isArray(body?.[key])) return body[key];
      if (Array.isArray(body?.data?.[key])) return body.data[key];
    }
    return [];
  }

  async function resolveMachine() {
    if (machineId) return { id: machineId, name: machineName, configured: true };
    const query = "?limit=100";
    const body = await request("/v1/machines" + query, {
      method: "GET",
      headers: { "Idempotency-Key": randomUUID() }
    });
    const machines = extractMachines(body);
    const matches = machines.filter((item) =>
      String(item.name || item.machineName || "").toLowerCase() === String(machineName).toLowerCase() &&
      !["deleted", "deleting", "error"].includes(String(item.status || item.state || "").toLowerCase())
    );
    if (matches.length === 0) {
      throw new Error("No active InstaBox machine named '" + machineName + "' was found. Check the name in Railway Variable INSTABOX_MACHINE_NAME.");
    }
    if (matches.length > 1) {
      throw new Error("More than one machine is named '" + machineName + "'. Set INSTABOX_MACHINE_ID in Railway Variables to select the correct machine.");
    }
    const id = matches[0].id || matches[0].machineId || matches[0].sandboxId;
    if (!id) throw new Error("InstaBox returned the machine but no machine ID. Set INSTABOX_MACHINE_ID in Railway Variables.");
    return { id: String(id), name: machineName, status: matches[0].status || matches[0].state || "unknown" };
  }

  return {
    isConfigured() {
      return Boolean(apiKey && (machineId || machineName));
    },
    async getMachine() {
      const selected = await resolveMachine();
      const body = await request("/v1/machines/" + encodeURIComponent(selected.id), { method: "GET" });
      const machine = body.machine || body.data || body;
      return {
        id: String(machine.id || machine.machineId || selected.id),
        name: machine.name || selected.name,
        status: machine.status || machine.state || selected.status || "unknown",
        region: machine.region || null,
        vcpus: machine.vcpus || null,
        memoryMiB: machine.memoryMiB || machine.memMiB || null
      };
    },
    async listMachines() {
      const body = await request("/v1/machines?limit=100", {
        method: "GET",
        headers: { "Idempotency-Key": randomUUID() }
      });
      return extractMachines(body).map((machine) => ({
        id: machine.id || machine.machineId || machine.sandboxId || "unknown",
        name: machine.name || machine.machineName || "unnamed",
        status: machine.status || machine.state || "unknown"
      }));
    },
    async writeFile({ workspace, relativePath, content }) {
      const base=String(workspace||""), relative=String(relativePath||"");
      if(!/^\\/data\\/ai-agent\\/plan-[1-9][0-9]*$/.test(base)) throw new Error("Invalid AI workspace path.");
      const parts=relative.split("/");
      if(!relative||relative.length>180||relative.startsWith("/")||relative.includes("\\\\")||parts.some(x=>!x||x==="."||x==="..")||!/^[A-Za-z0-9._/-]+$/.test(relative)) throw new Error("Invalid generated file path.");
      const text=String(content??""); if(text.length>40000) throw new Error("Generated file exceeds 40 KB.");
      const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
      const encoded=Buffer.from(text,"utf8").toString("base64");
      const parent=base+"/"+parts.slice(0,-1).join("/");
      const command="mkdir -p -- "+quote(parent)+" && printf '%s' '"+encoded+"' | base64 -d > "+quote(base+"/"+relative);
      const result=await this.exec(command,30);
      if(result.exitCode!==0) throw new Error("Could not write "+relative+": "+(result.stderr||result.stdout).slice(0,300));
      return {path:base+"/"+relative,bytes:Buffer.byteLength(text,"utf8")};
    },
    async exec(command, timeoutSeconds = 60) {
      const cmd = String(command || "").trim();
      if (!cmd || cmd.length > MAX_COMMAND_LENGTH) {
        throw new Error("Command must be between 1 and " + MAX_COMMAND_LENGTH + " characters.");
      }
      const selected = await resolveMachine();
      const body = await request("/v1/machines/" + encodeURIComponent(selected.id) + "/exec", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cmd, timeoutSeconds: Math.min(Math.max(Number(timeoutSeconds) || 60, 5), 120) }),
        signal: AbortSignal.timeout((Math.min(Math.max(Number(timeoutSeconds) || 60, 5), 120) + 15) * 1000)
      });
      return {
        stdout: String(body.stdout || body.output || "").slice(0, 12000),
        stderr: String(body.stderr || "").slice(0, 4000),
        exitCode: Number.isInteger(body.exitCode) ? body.exitCode : (Number.isInteger(body.exit_code) ? body.exit_code : null),
        truncated: Boolean(body.truncated)
      };
    }
  };
}

function isObviouslyDestructive(command) {
  const value = String(command || "").toLowerCase();
  const blocked = [
    /\brm\s+(?:-rf|-fr|--recursive(?:\s+--force)?|--force(?:\s+--recursive)?)\s+(?:--\s+)?\/(?:\s|$)/,
    /(^|[;&|\s])mkfs(?:\.[a-z0-9]+)?\b/,
    /(^|[;&|\s])dd\s+if=/,
    /(^|[;&|\s])(shutdown|reboot|poweroff|halt)\b/,
    /:\s*\(\)\s*\{\s*:\s*\|\s*:/,
    /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba)?sh\b/,
    /chmod\s+-r\s+777\s+\//
  ];
  return blocked.some((pattern) => pattern.test(value));
}

module.exports = { createInstaboxClient, isObviouslyDestructive, MAX_COMMAND_LENGTH };
