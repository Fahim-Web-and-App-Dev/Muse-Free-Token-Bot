require("dotenv").config();

const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");
const { Telegraf, Markup } = require("telegraf");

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
db.exec(\`
  CREATE TABLE IF NOT EXISTS users (
    telegram_id TEXT PRIMARY KEY,
    username TEXT,
    first_name TEXT,
    referred_by TEXT,
    joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS referral_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL UNIQUE,
    code TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'waiting',
    assigned_to TEXT UNIQUE,
    submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    redeemed_reported_at TEXT
  );
  CREATE TABLE IF NOT EXISTS redemption_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id TEXT NOT NULL,
    referral_code TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    reviewed_at TEXT,
    reviewed_by TEXT,
    note TEXT,
    FOREIGN KEY (telegram_id) REFERENCES users(telegram_id)
  );
\`);

const upsertUser = db.prepare(\`
  INSERT INTO users (telegram_id, username, first_name, referred_by)
  VALUES (@telegram_id, @username, @first_name, @referred_by)
  ON CONFLICT(telegram_id) DO UPDATE SET username = excluded.username, first_name = excluded.first_name
\`);
const getUser = db.prepare("SELECT * FROM users WHERE telegram_id = ?");
const getMyCode = db.prepare("SELECT * FROM referral_codes WHERE owner_id = ?");
const getCodeForMe = db.prepare("SELECT * FROM referral_codes WHERE assigned_to = ?");
const bot = new Telegraf(BOT_TOKEN);

function isAdmin(ctx) {
  return ADMIN_IDS.has(String(ctx.from?.id || ""));
}
function keyboard() {
  return Markup.keyboard([
    ["➕ Submit my referral code", "🔗 Open Muse AI"],
    ["📊 My referral status", "ℹ️ Help"]
  ]).resize();
}
function ensureUser(ctx) {
  const id = String(ctx.from.id);
  if (!getUser.get(id)) {
    upsertUser.run({
      telegram_id: id,
      username: ctx.from.username || null,
      first_name: ctx.from.first_name || null,
      referred_by: null
    });
  } else {
    upsertUser.run({
      telegram_id: id,
      username: ctx.from.username || null,
      first_name: ctx.from.first_name || null,
      referred_by: null
    });
  }
}
function helpText() {
  return [
    "Muse Referral Exchange",
    "",
    "Submit your own Muse referral code. The bot will match it with another participant's code and privately send each person the other's code.",
    "",
    "Commands:",
    "/addcode YOUR_CODE — submit your referral code",
    "/status — see your match and redemption report",
    "/confirm — report that you redeemed the code you received",
    "/help — show this help",
    "",
    "You must redeem codes yourself in your own Muse account. This bot cannot create Muse tokens, access accounts, or verify Muse rewards. Only participate if this kind of code exchange is allowed by Muse's current terms."
  ].join("\\n");
}
async function sendStatus(ctx) {
  const id = String(ctx.from.id);
  const own = getMyCode.get(id);
  const received = getCodeForMe.get(id);
  const lines = ["Your referral exchange status:"];
  if (own) {
    lines.push("Your submitted code: " + own.code);
    lines.push("Your code status: " + (own.status === "waiting" ? "Waiting for a match" : own.status === "assigned" ? "Sent to another participant" : own.status));
  } else {
    lines.push("You have not submitted a referral code. Use /addcode YOUR_CODE.");
  }
  if (received) {
    lines.push("Code received from your match: " + received.code);
    lines.push("Redemption report: " + (received.redeemed_reported_at ? "You reported it redeemed" : "Not yet reported"));
  } else {
    lines.push("No partner code has been assigned to you yet.");
  }
  lines.push("", "These are participant-reported bot records, not Muse verification.");
  await ctx.reply(lines.join("\\n"));
}
async function submitCode(ctx, codeArg) {
  ensureUser(ctx);
  const userId = String(ctx.from.id);
  const code = String(codeArg || "").trim();
  if (!/^[A-Za-z0-9_-]{4,40}$/.test(code)) {
    return ctx.reply("Please send a valid-looking code (4–40 letters, numbers, _ or -). Example: /addcode ABC12345");
  }
  const existing = getMyCode.get(userId);
  if (existing) {
    return ctx.reply("You have already submitted a code. Current status: " + existing.status + ". Use /status to check it. Contact an admin if you entered it incorrectly.");
  }
  const duplicate = db.prepare("SELECT owner_id FROM referral_codes WHERE lower(code) = lower(?)").get(code);
  if (duplicate) {
    return ctx.reply("That code has already been submitted. Please submit your own unique Muse referral code.");
  }

  const waiting = db.prepare("SELECT * FROM referral_codes WHERE status = 'waiting' AND owner_id <> ? ORDER BY id ASC LIMIT 1").get(userId);
  if (!waiting) {
    db.prepare("INSERT INTO referral_codes (owner_id, code) VALUES (?, ?)").run(userId, code);
    return ctx.reply("Your referral code is saved and waiting for another participant. When someone joins the exchange, the bot will match you and send each of you the other's code. Use /status to check.", keyboard());
  }

  const pair = db.transaction(() => {
    db.prepare("INSERT INTO referral_codes (owner_id, code, status, assigned_to) VALUES (?, ?, 'assigned', ?)").run(userId, code, waiting.owner_id);
    db.prepare("UPDATE referral_codes SET status = 'assigned', assigned_to = ? WHERE id = ? AND status = 'waiting'").run(userId, waiting.id);
  });
  pair();

  await ctx.reply("Match found! Here is the other participant's Muse referral code:\\n\\n" + waiting.code + "\\n\\nOpen Muse AI and redeem it yourself if eligible. Then send /confirm. Your code has also been sent to your match.", keyboard());
  try {
    await ctx.telegram.sendMessage(
      waiting.owner_id,
      "A participant has been matched with you. Their Muse referral code is:\\n\\n" + code +
      "\\n\\nRedeem it yourself in Muse AI if eligible, then send /confirm in this bot. Use /status to check your exchange."
    );
  } catch (error) {
    console.warn("Could not deliver matched code to user", waiting.owner_id, error.message);
    await ctx.reply("Your match was created, but Telegram could not deliver the reciprocal message. Ask your match to open this bot and send /status.");
  }
}
async function confirmReceived(ctx) {
  const userId = String(ctx.from.id);
  const received = getCodeForMe.get(userId);
  if (!received) return ctx.reply("You do not have a matched code yet. Submit your code with /addcode YOUR_CODE first.");
  if (received.redeemed_reported_at) return ctx.reply("You have already reported this code as redeemed. Use /status to view it.");
  db.prepare("UPDATE referral_codes SET redeemed_reported_at = CURRENT_TIMESTAMP WHERE id = ?").run(received.id);
  await ctx.reply("Thanks! Your redemption report has been recorded. This is self-reported and does not confirm a Muse reward.");
  try {
    await ctx.telegram.sendMessage(received.owner_id, "Your matched participant reports redeeming your referral code. This is a self-reported status, not Muse verification.");
  } catch (error) {
    console.warn("Could not notify code owner:", error.message);
  }
}

bot.start(async (ctx) => {
  ensureUser(ctx);
  await ctx.reply(helpText(), keyboard());
});
bot.command("help", (ctx) => ctx.reply(helpText(), keyboard()));
bot.command("addcode", (ctx) => submitCode(ctx, ctx.message.text.replace(/^\\/addcode\\s*/i, "")));
bot.command("submitcode", (ctx) => submitCode(ctx, ctx.message.text.replace(/^\\/submitcode\\s*/i, "")));
bot.command("status", sendStatus);
bot.command("confirm", confirmReceived);

bot.command("stats", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const users = db.prepare("SELECT COUNT(*) AS n FROM users").get().n;
  const submitted = db.prepare("SELECT COUNT(*) AS n FROM referral_codes").get().n;
  const waiting = db.prepare("SELECT COUNT(*) AS n FROM referral_codes WHERE status = 'waiting'").get().n;
  const matched = db.prepare("SELECT COUNT(*) AS n FROM referral_codes WHERE status = 'assigned'").get().n;
  const confirmed = db.prepare("SELECT COUNT(*) AS n FROM referral_codes WHERE redeemed_reported_at IS NOT NULL").get().n;
  await ctx.reply("Exchange stats\\nUsers: " + users + "\\nCodes submitted: " + submitted + "\\nWaiting codes: " + waiting + "\\nMatched codes: " + matched + "\\nRedemption reports: " + confirmed + "\\n\\nThese are bot records only.");
});
bot.command("pending", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const rows = db.prepare("SELECT id, owner_id, code, submitted_at FROM referral_codes WHERE status = 'waiting' ORDER BY id ASC LIMIT 50").all();
  if (!rows.length) return ctx.reply("No unmatched codes.");
  await ctx.reply(rows.map((r) => "#" + r.id + " | user " + r.owner_id + " | " + r.code + " | " + r.submitted_at).join("\\n"));
});
bot.hears("➕ Submit my referral code", (ctx) => ctx.reply("Send your code like this:\\n/addcode YOUR_CODE"));
bot.hears("🔗 Open Muse AI", (ctx) => ctx.reply("Open Muse AI and redeem your matched code manually, if eligible.", Markup.inlineKeyboard([Markup.button.url("Open Muse AI", MUSE_URL)])));
bot.hears("📊 My referral status", sendStatus);
bot.hears("ℹ️ Help", (ctx) => ctx.reply(helpText(), keyboard()));
bot.catch((error) => console.error("Telegram bot error:", error));
bot.launch().then(() => console.log("Muse referral exchange bot is running."));
process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
