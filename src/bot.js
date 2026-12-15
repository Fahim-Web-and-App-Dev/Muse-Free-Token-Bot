require("dotenv").config();

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const http = require("node:http");
const Database = require("better-sqlite3");
const { Telegraf, Markup } = require("telegraf");
const { createTaskManager, ALLOWED_TASK_TYPES } = require("./automation/task-manager");
const { createWorker } = require("./automation/worker");
const { createAiBrain } = require("./automation/ai-brain");
const { createInstaboxClient, isObviouslyDestructive } = require("./automation/instabox-client");
const { buildInspectCommand } = require("./automation/browser-agent");
const { parseNaturalCommand } = require("./automation/natural-command");
const { createDashboard } = require("./web/dashboard");

const BOT_TOKEN = process.env.BOT_TOKEN;
const MUSE_URL = process.env.MUSE_URL || "https://muse.ai";
const ADMIN_IDS = new Set((process.env.ADMIN_IDS || "").split(",").map((v) => v.trim()).filter(Boolean));
const DATABASE_PATH = process.env.DATABASE_PATH || "./data/bot.sqlite";
const PORT = Number(process.env.PORT || 3000);
const MAX_MESSAGE_LENGTH = 3500;

if (!BOT_TOKEN) {
  console.error("[startup] Missing BOT_TOKEN environment variable.");
  process.exit(1);
}
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("[startup] PORT must be a valid TCP port.");
  process.exit(1);
}

fs.mkdirSync(path.dirname(path.resolve(DATABASE_PATH)), { recursive: true });

const db = new Database(DATABASE_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");

db.exec(
  "CREATE TABLE IF NOT EXISTS users (" +
  "telegram_id TEXT PRIMARY KEY, username TEXT, first_name TEXT, referred_by TEXT, " +
  "joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);" +
  "CREATE TABLE IF NOT EXISTS topup_requests (" +
  "id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT NOT NULL, invite_code TEXT NOT NULL, " +
  "status TEXT NOT NULL DEFAULT 'submitted' CHECK(status IN " +
  "('submitted','checking','completed','rejected','cancelled')), admin_note TEXT, " +
  "created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, " +
  "FOREIGN KEY (telegram_id) REFERENCES users(telegram_id));" +
  "CREATE INDEX IF NOT EXISTS idx_topup_user_created ON topup_requests(telegram_id, id DESC);" +
  "CREATE INDEX IF NOT EXISTS idx_topup_status_created ON topup_requests(status, id DESC);"
);

const upsertUser = db.prepare(
  "INSERT INTO users (telegram_id, username, first_name) VALUES (@telegram_id, @username, @first_name) " +
  "ON CONFLICT(telegram_id) DO UPDATE SET username = excluded.username, first_name = excluded.first_name"
);
const getLatestRequest = db.prepare(
  "SELECT * FROM topup_requests WHERE telegram_id = ? ORDER BY id DESC LIMIT 1"
);
const getActiveRequest = db.prepare(
  "SELECT * FROM topup_requests WHERE telegram_id = ? AND status IN ('submitted','checking') ORDER BY id DESC LIMIT 1"
);
const taskManager = createTaskManager(db);
const aiBrain = createAiBrain({ db });
const recoveredTaskCount = taskManager.recoverStaleRunningTasks();
if (recoveredTaskCount > 0) console.log("[automation] Re-queued " + recoveredTaskCount + " stale task(s).");
const dashboard = createDashboard({ db, taskManager, adminIds: ADMIN_IDS, notifyUser: (telegramId, message) => bot.telegram.sendMessage(telegramId, message) });
let worker;
const bot = new Telegraf(BOT_TOKEN, {
  handlerTimeout: 30_000,
  telegram: { webhookReply: false }
});

const instabox = createInstaboxClient();
const pendingBoxCommands = new Map();
const pendingBrowserCommands = new Map();

async function executeAiPlan({planId,telegramId,onProgress}) {
  const saved=aiBrain.get(planId);
  if(!saved||String(saved.telegram_id)!==String(telegramId)||saved.status!=="approved") throw new Error("Approved AI plan was not found for this admin.");
  if(!instabox.isConfigured()) throw new Error("InstaBox is not configured; no files were written.");
  const machine=await instabox.getMachine();
  if(String(machine.status).toLowerCase()!=="running") throw new Error("InstaBox machine is not running; status: "+machine.status);
  const workspace="/data/ai-agent/plan-"+planId, created=[];
  await onProgress("AI execution started for plan #"+planId+". Workspace: "+workspace);
  for(let i=0;i<saved.plan.steps.length;i++){
    const step=saved.plan.steps[i];
    await onProgress("Plan #"+planId+" — generating files for step "+(i+1)+"/"+saved.plan.steps.length+": "+step.title);
    const generated=await aiBrain.generateFilesForStep({taskText:saved.task_text,plan:saved.plan,step,existingFiles:created.map(x=>x.path)});
    for(const file of generated){const result=await instabox.writeFile({workspace,relativePath:file.path,content:file.content});created.push({path:file.path,bytes:result.bytes});}
  }
  const unique=Array.from(new Map(created.map(x=>[x.path,x])).values());
  return "Created "+unique.length+" project file(s) in "+workspace+":\n"+unique.map(x=>"- "+x.path+" ("+x.bytes+" bytes)").join("\n")+"\n\nNo build, tests, external API calls, or deployment were run.";
}
worker=createWorker({db,taskManager,executeAiPlan,notifyTaskResult:async(id,message)=>{
  try{await bot.telegram.sendMessage(id,String(message).slice(0,MAX_MESSAGE_LENGTH));}
  catch(error){console.warn("[worker] Progress notification failed:",error.message);}
}});

let botStarted = false;
let shuttingDown = false;
let shutdownPromise = null;

function isAdmin(ctx) {
  return ADMIN_IDS.has(String(ctx.from?.id || ""));
}

function ensureUser(ctx) {
  if (!ctx.from?.id) return;
  upsertUser.run({
    telegram_id: String(ctx.from.id),
    username: ctx.from.username || null,
    first_name: ctx.from.first_name || null
  });
}

function keyboard() {
  return Markup.keyboard([
    ["➕ Submit invite code", "📊 My request status"],
    ["🔗 Open Muse AI", "ℹ️ Help"]
  ]).resize();
}

function helpText() {
  return [
    "Muse Invite Request Bot",
    "",
    "Submit a Muse invite/referral code or muse.ai link for admin review.",
    "",
    "User commands:",
    "/topup CODE_OR_LINK — submit a request",
    "/status — view your latest request",
    "/cancel — cancel a request while it is submitted",
    "/tasks — view your automation task records",
    "/browser https://example.com — open and inspect a website on InstaBox (admin only)",
    "/run কাজ — run a supported Bangla/English task on InstaBox (admin only; confirmation required)",
    "/ai or /ask — create an AI implementation plan",
    "/approve PLAN_ID — approve source-file generation on InstaBox",
    "/reject PLAN_ID — reject a pending AI plan",
    "/plan TASK — create a task plan",
    "/providers and /testproviders — check AI provider configuration",
    "/help — show this help",
    "",
    "This bot does not create Muse accounts, generate tokens, redeem referral codes, or verify rewards. A completed status is an admin's update inside this bot, not proof of a Muse reward.",
    "Never send passwords, OTPs, session cookies, or account access tokens to this bot."
  ].join("\n");
}

function validInviteInput(value) {
  const input = String(value || "").trim();
  if (input.length < 4 || input.length > 300) return false;
  if (/^https?:\/\//i.test(input)) {
    try {
      const parsed = new URL(input);
      return parsed.protocol === "https:" &&
        ["muse.ai", "www.muse.ai"].includes(parsed.hostname.toLowerCase());
    } catch {
      return false;
    }
  }
  return /^[A-Za-z0-9_-]{4,100}$/.test(input);
}

async function notifyAdmins(ctx, message) {
  for (const adminId of ADMIN_IDS) {
    try {
      await ctx.telegram.sendMessage(adminId, message.slice(0, MAX_MESSAGE_LENGTH));
    } catch (error) {
      console.warn("[admin-notify] Could not notify admin", adminId, error.message);
    }
  }
}

async function submitTopup(ctx, rawInput) {
  ensureUser(ctx);
  const userId = String(ctx.from.id);
  const inviteInput = String(rawInput || "").trim();

  if (!validInviteInput(inviteInput)) {
    return ctx.reply(
      "Please send a valid-looking Muse invite code or an HTTPS link hosted on muse.ai.\nExample: /topup ABC12345",
      keyboard()
    );
  }

  const active = getActiveRequest.get(userId);
  if (active) {
    return ctx.reply(
      "You already have an active request (#" + active.id + ") with status: " + active.status +
      ". Wait for review or use /cancel while it is still submitted.",
      keyboard()
    );
  }

  const result = db.prepare(
    "INSERT INTO topup_requests (telegram_id, invite_code) VALUES (?, ?)"
  ).run(userId, inviteInput);
  const requestId = Number(result.lastInsertRowid);

  await ctx.reply(
    "Request submitted.\n\nRequest ID: #" + requestId +
    "\nStatus: Submitted\n\nAn admin can review it. Use /status for updates. Token delivery is not automatic or guaranteed.",
    keyboard()
  );

  await notifyAdmins(
    ctx,
    "New Muse invite request #" + requestId +
    "\nUser ID: " + userId +
    "\nInvite code/link: " + inviteInput +
    "\n\nReview with /orders, then /setstatus " + requestId + " checking|completed|rejected [note]"
  );
}

async function showStatus(ctx) {
  ensureUser(ctx);
  const request = getLatestRequest.get(String(ctx.from.id));
  if (!request) {
    return ctx.reply("You have no requests yet. Use /topup YOUR_CODE_OR_LINK.");
  }

  const labels = {
    submitted: "Submitted — waiting for review",
    checking: "Checking — under admin review",
    completed: "Marked completed by admin (not Muse-verified)",
    rejected: "Rejected by admin",
    cancelled: "Cancelled"
  };
  const lines = [
    "Your latest request",
    "Request ID: #" + request.id,
    "Status: " + (labels[request.status] || request.status),
    "Submitted: " + request.created_at
  ];
  if (request.admin_note) lines.push("Admin note: " + request.admin_note);
  lines.push("", "This is the bot's record, not live verification from Muse.");
  return ctx.reply(lines.join("\n"), keyboard());
}

async function cancelLatest(ctx) {
  ensureUser(ctx);
  const userId = String(ctx.from.id);
  const request = getLatestRequest.get(userId);
  if (!request) return ctx.reply("You have no request to cancel.");
  if (request.status !== "submitted") {
    return ctx.reply("Only a Submitted request can be cancelled. Latest status: " + request.status + ".");
  }
  db.prepare(
    "UPDATE topup_requests SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND telegram_id = ? AND status = 'submitted'"
  ).run(request.id, userId);
  return ctx.reply("Request #" + request.id + " has been cancelled.");
}

bot.start(async (ctx) => {
  ensureUser(ctx);
  await ctx.reply(helpText(), keyboard());
});
bot.command("help", (ctx) => ctx.reply(helpText(), keyboard()));
bot.command("topup", (ctx) => submitTopup(ctx, ctx.message.text.replace(/^\/topup(?:@\w+)?\s*/i, "")));
bot.command("submit", (ctx) => submitTopup(ctx, ctx.message.text.replace(/^\/submit(?:@\w+)?\s*/i, "")));
bot.command("status", showStatus);
bot.command("cancel", cancelLatest);

bot.command("tasks", async (ctx) => {
  ensureUser(ctx);
  const rows = taskManager.listForUser(String(ctx.from.id), 10);
  if (!rows.length) return ctx.reply("You have no automation task records.");
  const message = rows.map((row) =>
    "#" + row.id + " | " + row.task_type + " | " + row.status + "\n" + row.created_at
  ).join("\n\n");
  return ctx.reply(message.slice(0, MAX_MESSAGE_LENGTH));
});

bot.command("boxstatus", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  if (!instabox.isConfigured()) {
    return ctx.reply("InstaBox is not configured yet. Add INSTABOX_API_KEY and INSTABOX_MACHINE_NAME in Railway Variables.");
  }
  try {
    const machine = await instabox.getMachine();
    return ctx.reply([
      "InstaBox machine",
      "Name: " + machine.name,
      "ID: " + machine.id,
      "Status: " + machine.status,
      machine.region ? "Region: " + machine.region : null,
      machine.vcpus ? "CPU: " + machine.vcpus + " vCPU" : null,
      machine.memoryMiB ? "Memory: " + machine.memoryMiB + " MiB" : null
    ].filter(Boolean).join("\n"));
  } catch (error) {
    console.error("[instabox] Status check failed:", error.message);
    return ctx.reply("Could not read InstaBox machine: " + error.message.slice(0, 350));
  }
});

bot.command("boxls", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  if (!instabox.isConfigured()) return ctx.reply("InstaBox is not configured in Railway Variables.");
  try {
    const machines = await instabox.listMachines();
    if (!machines.length) return ctx.reply("No InstaBox machines were returned.");
    return ctx.reply(("InstaBox machines\n\n" + machines.map((machine) =>
      machine.name + " | " + machine.status + "\nID: " + machine.id
    ).join("\n\n")).slice(0, MAX_MESSAGE_LENGTH));
  } catch (error) {
    console.error("[instabox] Machine listing failed:", error.message);
    return ctx.reply("Could not list InstaBox machines: " + error.message.slice(0, 350));
  }
});

bot.command("run", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  if (!instabox.isConfigured()) return ctx.reply("InstaBox is not configured in Railway Variables.");
  const request = ctx.message.text.replace(/^\\/run(?:@\\w+)?\\s*/i, "").trim();
  let parsed;
  try { parsed = parseNaturalCommand(request); }
  catch (error) { return ctx.reply(error.message); }
  const token = randomUUID().replaceAll("-", "");
  pendingBoxCommands.set(token, {
    command: parsed.command, telegramId: String(ctx.from.id),
    chatId: String(ctx.chat.id), createdAt: Date.now()
  });
  const keyboard = Markup.inlineKeyboard([[
    Markup.button.callback("▶️ Run task", "ibx:run:" + token),
    Markup.button.callback("Cancel", "ibx:cancel:" + token)
  ]]);
  return ctx.reply("কাজ: " + parsed.description + "\\nমেশিন: dev-box-server\\nনির্ধারিত কমান্ড: " + parsed.command +
    "\\n\\nচালাতে নিশ্চিত করুন। এটি শুধু অনুমোদিত preset কমান্ড চালাবে।", keyboard);
});

bot.command("box", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  if (!instabox.isConfigured()) {
    return ctx.reply("InstaBox is not configured. Add INSTABOX_API_KEY and INSTABOX_MACHINE_NAME in Railway Variables.");
  }
  const command = ctx.message.text.replace(/^\/box(?:@\w+)?\s*/i, "").trim();
  if (!command) {
    return ctx.reply("Usage: /box pwd\nEvery Linux command requires a confirmation tap before it runs on dev-box-server.");
  }
  if (command.length > 1500) return ctx.reply("Command is too long (maximum 1500 characters).");
  if (isObviouslyDestructive(command)) {
    return ctx.reply("This command matches a blocked high-risk pattern and was not queued. Use the InstaBox dashboard for deliberate machine recovery or disk-level operations.");
  }
  const token = randomUUID().replaceAll("-", "");
  pendingBoxCommands.set(token, {
    command,
    telegramId: String(ctx.from.id),
    chatId: String(ctx.chat.id),
    createdAt: Date.now()
  });
  const keyboard = Markup.inlineKeyboard([[
    Markup.button.callback("▶️ Run on dev-box-server", "ibx:run:" + token),
    Markup.button.callback("Cancel", "ibx:cancel:" + token)
  ]]);
  return ctx.reply(
    "Command needs your confirmation\n\nMachine: dev-box-server\nCommand:\n" + command +
    "\n\nOnly tap Run if you understand the command and its effects. Shell commands can change or delete files.",
    keyboard
  );
});

bot.action(/^ibx:(run|cancel):([a-f0-9]{32})$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCbQuery("Admin only.", { show_alert: true });
  const action = ctx.match[1];
  const token = ctx.match[2];
  const pending = pendingBoxCommands.get(token);
  if (!pending || pending.telegramId !== String(ctx.from.id) || pending.chatId !== String(ctx.chat?.id)) {
    return ctx.answerCbQuery("This confirmation is expired or belongs to another chat.", { show_alert: true });
  }
  if (Date.now() - pending.createdAt > 90_000) {
    pendingBoxCommands.delete(token);
    return ctx.answerCbQuery("Confirmation expired. Send /box again.", { show_alert: true });
  }
  pendingBoxCommands.delete(token);
  if (action === "cancel") {
    await ctx.answerCbQuery("Cancelled.");
    return ctx.editMessageText("InstaBox command cancelled.");
  }
  await ctx.answerCbQuery("Running command...");
  await ctx.editMessageText("Running on dev-box-server:\n" + pending.command);
  try {
    const result = await instabox.exec(pending.command, 60);
    const sections = [
      "InstaBox command finished",
      "Exit code: " + (result.exitCode === null ? "not reported" : result.exitCode),
      result.stdout ? "\nSTDOUT\n" + result.stdout : "",
      result.stderr ? "\nSTDERR\n" + result.stderr : "",
      result.truncated ? "\n(Output was truncated by InstaBox.)" : "",
      (!result.stdout && !result.stderr) ? "\n(No output.)" : ""
    ];
    await ctx.reply(sections.join("\n").slice(0, MAX_MESSAGE_LENGTH));
  } catch (error) {
    console.error("[instabox] Command execution failed:", error.message);
    await ctx.reply("InstaBox command failed: " + error.message.slice(0, 500));
  }
});

bot.command("browser", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  if (!instabox.isConfigured()) return ctx.reply("InstaBox is not configured in Railway Variables.");
  const url = ctx.message.text.replace(/^\/browser(?:@\w+)?\s*/i, "").trim();
  if (!url) return ctx.reply("Usage: /browser https://example.com\nThis first Browser Agent version opens a public website and returns its title and visible text.");
  let command;
  try { command = buildInspectCommand(url); }
  catch (error) { return ctx.reply("Website URL rejected: " + error.message); }
  const token = randomUUID().replaceAll("-", "");
  pendingBrowserCommands.set(token, {
    command, url, telegramId: String(ctx.from.id), chatId: String(ctx.chat.id), createdAt: Date.now()
  });
  const keyboard = Markup.inlineKeyboard([[
    Markup.button.callback("🌐 Open website", "mbr:run:" + token),
    Markup.button.callback("Cancel", "mbr:cancel:" + token)
  ]]);
  return ctx.reply(
    "Browser action needs your confirmation\n\nMachine: dev-box-server\nWebsite: " + url +
    "\n\nThis opens a fresh temporary browser session and reads the page. It does not log in or save cookies.",
    keyboard
  );
});

bot.action(/^mbr:(run|cancel):([a-f0-9]{32})$/, async (ctx) => {
  if (!isAdmin(ctx)) return ctx.answerCbQuery("Admin only.", { show_alert: true });
  const action = ctx.match[1];
  const token = ctx.match[2];
  const pending = pendingBrowserCommands.get(token);
  if (!pending || pending.telegramId !== String(ctx.from.id) || pending.chatId !== String(ctx.chat?.id)) {
    return ctx.answerCbQuery("This Browser confirmation is expired or belongs to another chat.", { show_alert: true });
  }
  if (Date.now() - pending.createdAt > 90_000) {
    pendingBrowserCommands.delete(token);
    return ctx.answerCbQuery("Confirmation expired. Send /browser again.", { show_alert: true });
  }
  pendingBrowserCommands.delete(token);
  if (action === "cancel") {
    await ctx.answerCbQuery("Cancelled.");
    return ctx.editMessageText("Browser action cancelled.");
  }
  await ctx.answerCbQuery("Opening website...");
  await ctx.editMessageText("Opening on dev-box-server:\n" + pending.url);
  try {
    const result = await instabox.exec(pending.command, 45);
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout || "Browser command failed.").slice(0, 1800);
      return ctx.reply("Browser action failed (exit " + result.exitCode + "):\n" + detail);
    }
    let page;
    try { page = JSON.parse(result.stdout); }
    catch { return ctx.reply("Browser opened, but the page summary could not be parsed:\n" + result.stdout.slice(0, 1800)); }
    return ctx.reply([
      "Browser inspection completed",
      "Title: " + String(page.title || "(no title)").slice(0, 250),
      "URL: " + String(page.url || pending.url).slice(0, 500),
      "",
      "Visible page text:",
      String(page.text || "(no visible text)").slice(0, 2200),
      "",
      "Session: temporary; cookies were not saved."
    ].join("\n").slice(0, MAX_MESSAGE_LENGTH));
  } catch (error) {
    console.error("[browser-agent] Website inspection failed:", error.message);
    return ctx.reply("Browser action failed: " + error.message.slice(0, 500));
  }
});

bot.command("orders", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const status = (ctx.message.text.split(/\s+/)[1] || "").toLowerCase();
  const allowed = ["submitted", "checking", "completed", "rejected", "cancelled"];
  if (status && !allowed.includes(status)) {
    return ctx.reply("Usage: /orders [submitted|checking|completed|rejected|cancelled]");
  }
  const rows = status
    ? db.prepare("SELECT id, telegram_id, invite_code, status, created_at FROM topup_requests WHERE status = ? ORDER BY id DESC LIMIT 30").all(status)
    : db.prepare("SELECT id, telegram_id, invite_code, status, created_at FROM topup_requests ORDER BY id DESC LIMIT 30").all();
  if (!rows.length) return ctx.reply("No requests found.");
  const chunks = [];
  let current = "";
  for (const row of rows) {
    const part = "#" + row.id + " | " + row.status +
      "\nUser: " + row.telegram_id +
      "\nCode/link: " + row.invite_code +
      "\nDate: " + row.created_at + "\n\n";
    if ((current + part).length > MAX_MESSAGE_LENGTH) {
      chunks.push(current);
      current = "";
    }
    current += part;
  }
  if (current) chunks.push(current);
  for (const chunk of chunks) await ctx.reply(chunk);
});

bot.command("setstatus", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const parts = ctx.message.text.split(/\s+/);
  const requestId = Number(parts[1]);
  const status = String(parts[2] || "").toLowerCase();
  const note = parts.slice(3).join(" ").trim().slice(0, 1000);
  if (!Number.isInteger(requestId) || requestId < 1 ||
      !["checking", "completed", "rejected"].includes(status)) {
    return ctx.reply("Usage: /setstatus ID checking|completed|rejected [note]");
  }

  const request = db.prepare("SELECT * FROM topup_requests WHERE id = ?").get(requestId);
  if (!request) return ctx.reply("Request #" + requestId + " was not found.");
  db.prepare(
    "UPDATE topup_requests SET status = ?, admin_note = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
  ).run(status, note || null, requestId);

  await ctx.reply("Request #" + requestId + " updated to " + status + ".");
  const messages = {
    checking: "Your Muse invite request #" + requestId + " is now being reviewed.",
    completed: "An admin marked request #" + requestId + " completed in this bot. This is not independent Muse verification.",
    rejected: "Your Muse invite request #" + requestId + " was rejected."
  };
  try {
    await ctx.telegram.sendMessage(
      request.telegram_id,
      messages[status] + (note ? "\nAdmin note: " + note : "")
    );
  } catch (error) {
    await ctx.reply("Status updated, but the user could not be notified: " + error.message);
  }
});

const pendingAiPrompts = new Map();

async function handleAiPrompt(ctx, taskText) {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const prompt = String(taskText || "").trim();
  if (!prompt) {
    pendingAiPrompts.set(String(ctx.from.id), String(ctx.chat.id));
    return ctx.reply("আমি প্রস্তুত। এখন তোমার কাজটি বাংলায় লিখে পাঠাও।\\nউদাহরণ: একটি সম্পূর্ণ Android Chat App তৈরি করো Java দিয়ে।\\n\\nআমি প্রথমে কাজের পরিকল্পনা তৈরি করব; এখনো নিজে থেকে কোড লিখে বা সার্ভারে পরিবর্তন করে execute করব না।");
  }
  pendingAiPrompts.delete(String(ctx.from.id));
  if (!aiBrain.isConfigured()) {
    return ctx.reply("AI Provider configured নেই। /providers দিয়ে status দেখো। Railway Variables-এ provider API key এবং model name থাকতে হবে। API key কখনো Telegram-এ পাঠাবে না।");
  }
  if (prompt.length < 8 || prompt.length > 4000) {
    return ctx.reply("কাজের বর্ণনা ৮ থেকে ৪০০০ অক্ষরের মধ্যে পাঠাও।");
  }
  await ctx.reply("AI তোমার নির্দেশ বুঝে পরিকল্পনা তৈরি করছে। একটু অপেক্ষা করো...");
  try {
    const plan = await aiBrain.createPlan({ telegramId: String(ctx.from.id), taskText: prompt });
    const lines = [
      "AI Plan #" + plan.id + " — Admin review pending",
      "",
      plan.title,
      plan.summary,
      "",
      ...plan.steps.map((step, index) =>
        (index + 1) + ". " + step.title + " [" + step.risk.toUpperCase() + "]" +
        "\\n" + step.description +
        (step.requiresApproval ? "\\nApproval required" : "\\nNo approval flag")
      ),
      "",
      "এটি এখনো শুধু পরিকল্পনা। execute করতে /approve " + plan.id + " পাঠাও।",
      "অনুমোদনের পর AI source files তৈরি করে InstaBox-এ রাখবে; build/test/deploy আলাদা অনুমতি ছাড়া হবে না।",
      "Saved plans দেখতে /plans পাঠাও।"
    ];
    await ctx.reply(lines.join("\\n").slice(0, MAX_MESSAGE_LENGTH));
  } catch (error) {
    console.error("[ai-brain] Planning failed:", error.message);
    await ctx.reply("AI উত্তর তৈরি করতে পারেনি: " + error.message.slice(0, 500) + "\\n/providers এবং /testproviders দিয়ে AI connection পরীক্ষা করো।");
  }
}

for (const command of ["ai", "ask", "plan"]) {
  bot.command(command, async (ctx) => {
    const taskText = ctx.message.text.replace(new RegExp("^/" + command + "(?:@\\w+)?\\s*", "i"), "").trim();
    return handleAiPrompt(ctx, taskText);
  });
}

bot.on("text", async (ctx, next) => {
  const userId = String(ctx.from?.id || "");
  if (!isAdmin(ctx) || pendingAiPrompts.get(userId) !== String(ctx.chat?.id)) return next();
  if (ctx.message.text.startsWith("/")) return next();
  return handleAiPrompt(ctx, ctx.message.text);
});

bot.command("providers", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const providers = aiBrain.getProviders();
  if (!providers.length) return ctx.reply("No AI providers configured. Add provider API keys and model names in Railway Variables.");
  return ctx.reply("Configured AI providers (keys hidden):\n" +
    providers.map((provider, index) => (index + 1) + ". " + provider.name + " — " + provider.model).join("\n"));
});

bot.command("testproviders", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  await ctx.reply("Testing configured Free AI providers (Gemini, Groq, OpenRouter). This sends one small test request to each configured provider; no paid provider is tested.");
  try {
    const results = await aiBrain.testProviders();
    if (!results.length) {
      return ctx.reply("No supported Free AI providers are configured. Check AI_PROVIDER_ORDER and the Gemini, Groq, and OpenRouter Variables.");
    }
    const lines = results.map((result, index) =>
      (index + 1) + ". " + result.name + " — " + result.model +
      "\nStatus: " + (result.status === "ok" ? "CONNECTED" : "FAILED") +
      "\nResponse time: " + result.latencyMs + " ms" +
      "\n" + result.message
    );
    return ctx.reply(("Free AI provider connectivity results\n\n" + lines.join("\n\n") +
      "\n\nNote: this checks API response only; it does not guarantee quota availability later.").slice(0, MAX_MESSAGE_LENGTH));
  } catch (error) {
    console.error("[ai-brain] Provider test failed:", error.message);
    return ctx.reply("Could not complete provider tests: " + String(error.message).slice(0, 300));
  }
});

bot.command("approve", async (ctx) => {
  if(!isAdmin(ctx)) return ctx.reply("Admin only.");
  const planId=Number(ctx.message.text.split(/\s+/)[1]);
  if(!Number.isInteger(planId)||planId<1) return ctx.reply("ব্যবহার: /approve PLAN_ID");
  const plan=aiBrain.get(planId);
  if(!plan||String(plan.telegram_id)!==String(ctx.from.id)) return ctx.reply("এই ID-তে তোমার কোনো AI plan পাওয়া যায়নি।");
  if(plan.status!=="pending_review") return ctx.reply("Plan #"+planId+" এখন "+plan.status+" অবস্থায় আছে।");
  if(!instabox.isConfigured()) return ctx.reply("InstaBox configured নেই। কোনো task queue করা হয়নি।");
  try{
    const task=db.transaction(()=>{
      const changed=db.prepare("UPDATE agent_plans SET status='approved', reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND telegram_id=? AND status='pending_review'").run(planId,String(ctx.from.id)).changes;
      if(changed!==1) throw new Error("Plan was already reviewed.");
      return taskManager.enqueue({telegramId:String(ctx.from.id),taskType:"ai_plan_execution",payload:{planId}});
    })();
    await ctx.reply("Plan #"+planId+" approved and queued. Queue task: #"+task.id+"\nAI source files will be created in /data/ai-agent/plan-"+planId+" on dev-box-server. No build, test, external integration, or deployment will run.");
  }catch(error){console.error("[ai-execution] Approval failed:",error.message);await ctx.reply("Approve করা যায়নি: "+error.message.slice(0,250));}
});

bot.command("reject", async (ctx) => {
  if(!isAdmin(ctx)) return ctx.reply("Admin only.");
  const planId=Number(ctx.message.text.split(/\s+/)[1]);
  if(!Number.isInteger(planId)||planId<1) return ctx.reply("ব্যবহার: /reject PLAN_ID");
  const changed=db.prepare("UPDATE agent_plans SET status='rejected', reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND telegram_id=? AND status='pending_review'").run(planId,String(ctx.from.id)).changes;
  return ctx.reply(changed===1?"Plan #"+planId+" rejected.":"Pending plan not found.");
});

bot.command("plans", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const plans = aiBrain.list(10);
  if (!plans.length) return ctx.reply("No AI plans have been saved yet.");
  const lines = plans.map((item) =>
    "#" + item.id + " | " + item.status + " | " + item.plan.title + "\n" +
    item.created_at + "\n" + item.task_text.slice(0, 180)
  );
  return ctx.reply(("Saved AI plans\n\n" + lines.join("\n\n")).slice(0, MAX_MESSAGE_LENGTH));
});

bot.command("automation", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const counts = taskManager.getCounts();
  const lines = [
    "Automation queue status",
    "Queued: " + (counts.queued || 0),
    "Running: " + (counts.running || 0),
    "Completed: " + (counts.completed || 0),
    "Failed: " + (counts.failed || 0),
    "Cancelled: " + (counts.cancelled || 0),
    "",
    "Enabled task record types:",
    ...Array.from(ALLOWED_TASK_TYPES).map((type) => "- " + type),
    "",
    "Queue infrastructure is enabled; external email, VPN, and Muse integrations are not configured."
  ];
  return ctx.reply(lines.join("\n"));
});

bot.command("stats", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const users = db.prepare("SELECT COUNT(*) AS n FROM users").get().n;
  const total = db.prepare("SELECT COUNT(*) AS n FROM topup_requests").get().n;
  const counts = db.prepare("SELECT status, COUNT(*) AS n FROM topup_requests GROUP BY status").all();
  const byStatus = Object.fromEntries(counts.map((row) => [row.status, row.n]));
  return ctx.reply([
    "Bot statistics",
    "Users: " + users,
    "Total requests: " + total,
    "Submitted: " + (byStatus.submitted || 0),
    "Checking: " + (byStatus.checking || 0),
    "Admin-marked completed: " + (byStatus.completed || 0),
    "Rejected: " + (byStatus.rejected || 0),
    "Cancelled: " + (byStatus.cancelled || 0)
  ].join("\n"));
});

bot.command("broadcast", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const message = ctx.message.text.replace(/^\/broadcast(?:@\w+)?\s*/i, "").trim();
  if (!message) return ctx.reply("Usage: /broadcast Your announcement");
  if (message.length > 3500) return ctx.reply("Message is too long (maximum 3500 characters).");
  const users = db.prepare("SELECT telegram_id FROM users").all();
  let sent = 0;
  let failed = 0;
  for (const user of users) {
    try {
      await ctx.telegram.sendMessage(user.telegram_id, message);
      sent += 1;
    } catch {
      failed += 1;
    }
  }
  return ctx.reply("Broadcast finished.\nSent: " + sent + "\nFailed: " + failed);
});

bot.hears("➕ Submit invite code", (ctx) =>
  ctx.reply("Send your Muse invite code or link using:\n/topup YOUR_CODE_OR_LINK")
);
bot.hears("📊 My request status", showStatus);
bot.hears("🔗 Open Muse AI", (ctx) =>
  ctx.reply(
    "Open Muse AI in your browser. Use only Muse's official interface and follow its current terms.",
    Markup.inlineKeyboard([Markup.button.url("Open Muse AI", MUSE_URL)])
  )
);
bot.hears("ℹ️ Help", (ctx) => ctx.reply(helpText()));

bot.catch((error, ctx) => {
  console.error("[telegram-handler] Update failed:", error);
  if (ctx?.chat?.id) {
    ctx.reply("An internal error occurred. Please try again later.").catch(() => {});
  }
});

const healthServer = http.createServer(async (req, res) => {
  try {
    if (await dashboard(req, res)) return;
  } catch (error) {
    console.error("[dashboard] Request failed:", error);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "Internal server error." }));
    }
    return;
  }
  const pathname = new URL(req.url, "http://localhost").pathname;
  if (req.method !== "GET" || !["/health", "/ready"].includes(pathname)) {
    res.writeHead(404, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: false, error: "not_found" }));
  }
  const ready = botStarted && db.open && !shuttingDown;
  const ok = pathname === "/health" ? !shuttingDown : ready;
  res.writeHead(ok ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({
    ok,
    service: "muse-free-token-bot",
    bot: botStarted ? "running" : "starting",
    database: db.open ? "connected" : "closed"
  }));
});

function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  console.log("[shutdown] Received " + signal + "; stopping gracefully.");
  shutdownPromise = (async () => {
    try {
      if (botStarted) bot.stop(signal);
      await worker.stop();
      await new Promise((resolve) => healthServer.close(() => resolve()));
      if (db.open) db.close();
      console.log("[shutdown] Completed.");
    } catch (error) {
      console.error("[shutdown] Error:", error);
      process.exitCode = 1;
    }
  })();
  return shutdownPromise;
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.on("unhandledRejection", (error) => {
  console.error("[process] Unhandled rejection:", error);
});
process.on("uncaughtException", (error) => {
  console.error("[process] Uncaught exception:", error);
  shutdown("uncaughtException").finally(() => process.exit(1));
});

healthServer.listen(PORT, "0.0.0.0", () => {
  console.log("[http] Health server listening on port " + PORT);
});

bot.launch({ dropPendingUpdates: false }).then(() => {
  botStarted = true;
  worker.start();
  console.log("[telegram] Bot polling started successfully.");
}).catch((error) => {
  console.error("[telegram] Failed to start polling:", error);
  process.exitCode = 1;
  shutdown("polling-start-failed").finally(() => process.exit(1));
});
