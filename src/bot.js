require("dotenv").config();

const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");
const { Telegraf, Markup } = require("telegraf");
const { createTaskManager, ALLOWED_TASK_TYPES } = require("./automation/task-manager");

const BOT_TOKEN = process.env.BOT_TOKEN;
const MUSE_URL = process.env.MUSE_URL || "https://muse.ai";
const ADMIN_IDS = new Set((process.env.ADMIN_IDS || "").split(",").map((v) => v.trim()).filter(Boolean));
const DATABASE_PATH = process.env.DATABASE_PATH || "./data/bot.sqlite";

if (!BOT_TOKEN) {
  console.error("Missing BOT_TOKEN. Configure it as an environment variable.");
  process.exit(1);
}

fs.mkdirSync(path.dirname(path.resolve(DATABASE_PATH)), { recursive: true });
const db = new Database(DATABASE_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    telegram_id TEXT PRIMARY KEY,
    username TEXT,
    first_name TEXT,
    referred_by TEXT,
    joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS topup_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id TEXT NOT NULL,
    invite_code TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'submitted'
      CHECK(status IN ('submitted', 'checking', 'completed', 'rejected', 'cancelled')),
    admin_note TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (telegram_id) REFERENCES users(telegram_id)
  );
  CREATE INDEX IF NOT EXISTS idx_topup_user_created
    ON topup_requests(telegram_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_topup_status_created
    ON topup_requests(status, id DESC);
`);

const upsertUser = db.prepare(
  "INSERT INTO users (telegram_id, username, first_name) VALUES (@telegram_id, @username, @first_name) " +
  "ON CONFLICT(telegram_id) DO UPDATE SET username = excluded.username, first_name = excluded.first_name"
);
const getLatestRequest = db.prepare(
  "SELECT * FROM topup_requests WHERE telegram_id = ? ORDER BY id DESC LIMIT 1"
);
const getActiveRequest = db.prepare(
  "SELECT * FROM topup_requests WHERE telegram_id = ? AND status IN ('submitted', 'checking') ORDER BY id DESC LIMIT 1"
);
const taskManager = createTaskManager(db);
const bot = new Telegraf(BOT_TOKEN);

function isAdmin(ctx) {
  return ADMIN_IDS.has(String(ctx.from?.id || ""));
}

function keyboard() {
  return Markup.keyboard([
    ["➕ Submit invite code", "📊 My request status"],
    ["🔗 Open Muse AI", "ℹ️ Help"]
  ]).resize();
}

function ensureUser(ctx) {
  upsertUser.run({
    telegram_id: String(ctx.from.id),
    username: ctx.from.username || null,
    first_name: ctx.from.first_name || null
  });
}

function helpText() {
  return [
    "Muse Token Top-Up Request Bot",
    "",
    "Submit your Muse invite/referral code or invite link to create a top-up request.",
    "The bot records your request and shows its status. An admin may review it and update the status.",
    "",
    "User commands:",
    "/topup YOUR_CODE_OR_LINK — submit a request",
    "/status — view your latest request",
    "/cancel — cancel your latest request while it is still submitted",
    "/help — show this help",
    "",
    "Important: this bot does not currently connect to Muse's account or reward systems. It cannot create tokens, redeem codes, or verify a Muse reward automatically. A status marked completed means an admin updated this bot record; it is not independent confirmation from Muse.",
    "Never send your Muse password, OTP, session cookie, or account access token."
  ].join("\n");
}

function validInviteInput(value) {
  const input = String(value || "").trim();
  if (input.length < 4 || input.length > 300) return false;
  if (/^https?:\/\//i.test(input)) {
    try {
      const parsed = new URL(input);
      return ["muse.ai", "www.muse.ai"].includes(parsed.hostname.toLowerCase());
    } catch {
      return false;
    }
  }
  return /^[A-Za-z0-9_-]{4,100}$/.test(input);
}

async function submitTopup(ctx, rawInput) {
  ensureUser(ctx);
  const userId = String(ctx.from.id);
  const inviteInput = String(rawInput || "").trim();

  if (!validInviteInput(inviteInput)) {
    return ctx.reply(
      "Please send a valid-looking Muse invite code or a link hosted on muse.ai.\nExample: /topup ABC12345",
      keyboard()
    );
  }

  const active = getActiveRequest.get(userId);
  if (active) {
    return ctx.reply(
      "You already have an active request (#" + active.id + ") with status: " + active.status +
      ". Wait for it to be reviewed or use /cancel while it is still submitted.",
      keyboard()
    );
  }

  const result = db.prepare(
    "INSERT INTO topup_requests (telegram_id, invite_code) VALUES (?, ?)"
  ).run(userId, inviteInput);
  const requestId = Number(result.lastInsertRowid);

  await ctx.reply(
    "Your request has been submitted successfully.\n\n" +
    "Request ID: #" + requestId +
    "\nStatus: Submitted\n\n" +
    "An admin can review the request. Use /status to check updates. " +
    "This is a request record only; token delivery is not automatic or guaranteed.",
    keyboard()
  );

  for (const adminId of ADMIN_IDS) {
    try {
      await ctx.telegram.sendMessage(
        adminId,
        "New Muse top-up request #" + requestId +
        "\nUser ID: " + userId +
        "\nInvite code/link: " + inviteInput +
        "\n\nReview with /orders, then update using /setstatus " + requestId +
        " checking|completed|rejected [note]"
      );
    } catch (error) {
      console.warn("Could not notify admin", adminId, error.message);
    }
  }
}

async function showStatus(ctx) {
  ensureUser(ctx);
  const request = getLatestRequest.get(String(ctx.from.id));
  if (!request) {
    return ctx.reply("You have no top-up requests yet. Tap Submit invite code or use /topup YOUR_CODE_OR_LINK.");
  }

  const statusLabels = {
    submitted: "Submitted — waiting for review",
    checking: "Checking — under admin review",
    completed: "Marked completed by admin",
    rejected: "Rejected by admin",
    cancelled: "Cancelled"
  };
  const lines = [
    "Your latest request",
    "Request ID: #" + request.id,
    "Status: " + (statusLabels[request.status] || request.status),
    "Submitted: " + request.created_at
  ];
  if (request.admin_note) lines.push("Admin note: " + request.admin_note);
  lines.push("", "This status is stored by this bot and is not live verification from Muse.");
  await ctx.reply(lines.join("\n"), keyboard());
}

async function cancelLatest(ctx) {
  const userId = String(ctx.from.id);
  const request = getLatestRequest.get(userId);
  if (!request) return ctx.reply("You have no request to cancel.");
  if (request.status !== "submitted") {
    return ctx.reply("Only a request with Submitted status can be cancelled. Your latest request is " + request.status + ".");
  }
  db.prepare(
    "UPDATE topup_requests SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND telegram_id = ?"
  ).run(request.id, userId);
  return ctx.reply("Request #" + request.id + " has been cancelled.");
}

bot.start(async (ctx) => {
  ensureUser(ctx);
  await ctx.reply(helpText(), keyboard());
});
bot.command("help", (ctx) => ctx.reply(helpText(), keyboard()));
bot.command("topup", (ctx) => {
  const input = ctx.message.text.replace(/^\/topup(?:@\w+)?\s*/i, "");
  return submitTopup(ctx, input);
});
bot.command("submit", (ctx) => {
  const input = ctx.message.text.replace(/^\/submit(?:@\w+)?\s*/i, "");
  return submitTopup(ctx, input);
});
bot.command("status", showStatus);
bot.command("cancel", cancelLatest);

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
  const message = rows.map((row) =>
    "#" + row.id + " | " + row.status +
    "\nUser: " + row.telegram_id +
    "\nCode/link: " + row.invite_code +
    "\nDate: " + row.created_at
  ).join("\n\n");
  await ctx.reply(message);
});

bot.command("setstatus", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const parts = ctx.message.text.split(/\s+/);
  const requestId = Number(parts[1]);
  const status = String(parts[2] || "").toLowerCase();
  const note = parts.slice(3).join(" ").trim();
  if (!Number.isInteger(requestId) || requestId < 1 ||
      !["checking", "completed", "rejected"].includes(status)) {
    return ctx.reply(
      "Usage: /setstatus REQUEST_ID checking|completed|rejected [optional note]\n" +
      "Example: /setstatus 12 checking Reviewing invite code"
    );
  }

  const request = db.prepare("SELECT * FROM topup_requests WHERE id = ?").get(requestId);
  if (!request) return ctx.reply("Request #" + requestId + " was not found.");
  db.prepare(
    "UPDATE topup_requests SET status = ?, admin_note = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
  ).run(status, note || null, requestId);

  await ctx.reply("Request #" + requestId + " updated to " + status + ".");
  const userMessages = {
    checking: "Your Muse top-up request #" + requestId + " is now being reviewed.",
    completed: "An admin has marked your Muse top-up request #" + requestId + " as completed. This is a bot-side status update, not independent Muse verification.",
    rejected: "Your Muse top-up request #" + requestId + " was rejected." + (note ? "\nNote: " + note : "")
  };
  try {
    await ctx.telegram.sendMessage(
      request.telegram_id,
      userMessages[status] + (note && status !== "rejected" ? "\nAdmin note: " + note : "")
    );
  } catch (error) {
    await ctx.reply("Status was updated, but Telegram could not notify the user: " + error.message);
  }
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
    "Enabled safe task types:",
    ...Array.from(ALLOWED_TASK_TYPES).map((type) => "• " + type),
    "",
    "Account creation, referral farming, region evasion, and verification bypass tasks are not enabled."
  ];
  await ctx.reply(lines.join("\\n"));
});

bot.command("stats", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const users = db.prepare("SELECT COUNT(*) AS n FROM users").get().n;
  const total = db.prepare("SELECT COUNT(*) AS n FROM topup_requests").get().n;
  const submitted = db.prepare("SELECT COUNT(*) AS n FROM topup_requests WHERE status = 'submitted'").get().n;
  const checking = db.prepare("SELECT COUNT(*) AS n FROM topup_requests WHERE status = 'checking'").get().n;
  const completed = db.prepare("SELECT COUNT(*) AS n FROM topup_requests WHERE status = 'completed'").get().n;
  const rejected = db.prepare("SELECT COUNT(*) AS n FROM topup_requests WHERE status = 'rejected'").get().n;
  await ctx.reply(
    "Bot statistics\nUsers: " + users +
    "\nTotal requests: " + total +
    "\nSubmitted: " + submitted +
    "\nChecking: " + checking +
    "\nAdmin-marked completed: " + completed +
    "\nRejected: " + rejected
  );
});

bot.hears("➕ Submit invite code", (ctx) =>
  ctx.reply("Send your Muse invite code or link using:\n/topup YOUR_CODE_OR_LINK")
);
bot.hears("📊 My request status", showStatus);
bot.hears("🔗 Open Muse AI", (ctx) =>
  ctx.reply(
    "Open Muse AI in your browser. Redeem invite codes only through Muse's official interface if eligible.",
    Markup.inlineKeyboard([Markup.button.url("Open Muse AI", MUSE_URL)])
  )
);
bot.hears("ℹ️ Help", (ctx) => ctx.reply(helpText()));

bot.catch((error) => console.error("Telegram bot error:", error));
bot.launch().then(() => console.log("Muse top-up request bot is running."));
process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
