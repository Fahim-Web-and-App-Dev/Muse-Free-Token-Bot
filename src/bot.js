require("dotenv").config();

const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");
const { Telegraf, Markup } = require("telegraf");

const BOT_TOKEN = process.env.BOT_TOKEN;
const REFERRAL_CODE = (process.env.MUSE_REFERRAL_CODE || "C1MYC8").trim();
const MUSE_URL = process.env.MUSE_URL || "https://muse.ai";
const ADMIN_IDS = new Set(
  (process.env.ADMIN_IDS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
);
const DATABASE_PATH = process.env.DATABASE_PATH || "./data/bot.sqlite";

if (!BOT_TOKEN) {
  console.error("Missing BOT_TOKEN. Copy .env.example to .env and configure it.");
  process.exit(1);
}

fs.mkdirSync(path.dirname(path.resolve(DATABASE_PATH)), { recursive: true });
const db = new Database(DATABASE_PATH);
db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    telegram_id TEXT PRIMARY KEY,
    username TEXT,
    first_name TEXT,
    referred_by TEXT,
    joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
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
`);

const upsertUser = db.prepare(`
  INSERT INTO users (telegram_id, username, first_name, referred_by)
  VALUES (@telegram_id, @username, @first_name, @referred_by)
  ON CONFLICT(telegram_id) DO UPDATE SET
    username = excluded.username,
    first_name = excluded.first_name
`);
const getUser = db.prepare("SELECT * FROM users WHERE telegram_id = ?");
const getLatestClaim = db.prepare(
  "SELECT * FROM redemption_claims WHERE telegram_id = ? ORDER BY id DESC LIMIT 1"
);
const createClaim = db.prepare(
  "INSERT INTO redemption_claims (telegram_id, referral_code) VALUES (?, ?)"
);

const bot = new Telegraf(BOT_TOKEN);

function isAdmin(ctx) {
  return ADMIN_IDS.has(String(ctx.from?.id || ""));
}

function mainKeyboard() {
  return Markup.keyboard([
    ["🎟 Get referral code", "📘 How to redeem"],
    ["📊 My status", "ℹ️ Help"]
  ]).resize();
}

function welcomeText() {
  return [
    "Welcome to the Muse AI Referral Assistant.",
    "",
    "I can share a referral code and track your self-reported redemption status.",
    "I cannot create Muse tokens, redeem codes on your behalf, or guarantee a reward.",
    "",
    "Use the buttons below or send /help."
  ].join("\n");
}

async function sendCode(ctx) {
  await ctx.reply(
    [
      "Your Muse AI referral code:",
      "",
      REFERRAL_CODE,
      "",
      "Copy this code and redeem it yourself in Muse AI, if your account is eligible.",
      "The reward and eligibility rules shown by Muse are the ones that apply."
    ].join("\n"),
    Markup.inlineKeyboard([
      Markup.button.url("Open Muse AI", MUSE_URL)
    ])
  );
}

async function sendInstructions(ctx) {
  await ctx.reply([
    "How to redeem (manual steps):",
    "1. Open Muse AI and sign in to your own account.",
    "2. Find the Redeem invite/referral code option in Settings.",
    "3. Enter this code: " + REFERRAL_CODE,
    "4. Read Muse's current eligibility and reward terms before confirming.",
    "5. If Muse confirms redemption, return here and send /submit.",
    "",
    "Important: referral availability, time limits, and rewards can change. This bot is independent and cannot verify Muse's internal reward ledger."
  ].join("\n"));
}

async function sendStatus(ctx) {
  const claim = getLatestClaim(String(ctx.from.id));
  if (!claim) {
    return ctx.reply("No redemption claim has been submitted yet. After redeeming the code yourself in Muse AI, send /submit.");
  }
  const labels = {
    pending: "Pending manual review",
    approved: "Marked as approved by this bot's admin",
    rejected: "Not approved by this bot's admin"
  };
  await ctx.reply(
    "Latest claim #" + claim.id + "\nStatus: " + (labels[claim.status] || claim.status) +
    "\nSubmitted: " + claim.submitted_at +
    (claim.note ? "\nNote: " + claim.note : "") +
    "\n\nThis is only this bot's tracking status, not confirmation from Muse AI."
  );
}

bot.start(async (ctx) => {
  const telegramId = String(ctx.from.id);
  const payload = ctx.startPayload || "";
  const referredBy = /^ref_\d+$/.test(payload) && payload.slice(4) !== telegramId
    ? payload.slice(4)
    : null;

  upsertUser.run({
    telegram_id: telegramId,
    username: ctx.from.username || null,
    first_name: ctx.from.first_name || null,
    referred_by: referredBy
  });
  await ctx.reply(welcomeText(), mainKeyboard());
});

bot.command("help", (ctx) => ctx.reply(
  "/start — Start the bot\n/code — Show the referral code\n/redeem — Show manual redemption steps\n/submit — Report that you redeemed the code\n/status — Check your latest report\n\nAdmin: /pending, /approve USER_ID [note], /reject USER_ID [note], /stats",
  mainKeyboard()
));
bot.command("code", sendCode);
bot.command("redeem", sendInstructions);
bot.command("status", sendStatus);

bot.command("submit", async (ctx) => {
  const telegramId = String(ctx.from.id);
  if (!getUser.get(telegramId)) {
    upsertUser.run({
      telegram_id: telegramId,
      username: ctx.from.username || null,
      first_name: ctx.from.first_name || null,
      referred_by: null
    });
  }
  const latest = getLatestClaim.get(telegramId);
  if (latest?.status === "pending") {
    return ctx.reply("You already have a claim awaiting manual review. Use /status to check it.");
  }
  const result = createClaim.run(telegramId, REFERRAL_CODE);
  await ctx.reply(
    "Your report was recorded as pending (claim #" + result.lastInsertRowid + "). An admin can review this bot's record. This does not verify or grant Muse tokens. Use /status to check it."
  );
});

bot.command("pending", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const rows = db.prepare(
    "SELECT c.id, c.telegram_id, c.submitted_at, u.username FROM redemption_claims c LEFT JOIN users u ON u.telegram_id = c.telegram_id WHERE c.status = 'pending' ORDER BY c.id ASC LIMIT 50"
  ).all();
  if (!rows.length) return ctx.reply("No pending claims.");
  await ctx.reply(rows.map((r) =>
    "#" + r.id + " | user " + r.telegram_id +
    (r.username ? " (@" + r.username + ")" : "") +
    " | " + r.submitted_at
  ).join("\n"));
});

function reviewClaim(status) {
  return async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply("Admin only.");
    const match = ctx.message.text.match(/^\/(?:approve|reject)\s+(\d+)(?:\s+([\s\S]+))?$/);
    if (!match) return ctx.reply("Usage: /" + status + " TELEGRAM_USER_ID [optional note]");
    const userId = match[1];
    const note = (match[2] || "").slice(0, 300);
    const claim = getLatestClaim.get(userId);
    if (!claim || claim.status !== "pending") {
      return ctx.reply("No pending claim found for that Telegram user ID.");
    }
    db.prepare(
      "UPDATE redemption_claims SET status = ?, reviewed_at = CURRENT_TIMESTAMP, reviewed_by = ?, note = ? WHERE id = ?"
    ).run(status, String(ctx.from.id), note || null, claim.id);
    await ctx.reply("Claim #" + claim.id + " marked " + status + " in this bot.");
    try {
      await ctx.telegram.sendMessage(
        userId,
        "Your referral report (claim #" + claim.id + ") was marked " + status + " by the bot admin." +
        (note ? "\nNote: " + note : "") +
        "\nThis is not an official Muse AI reward confirmation."
      );
    } catch (error) {
      console.warn("Could not notify user:", error.message);
    }
  };
}
bot.command("approve", reviewClaim("approved"));
bot.command("reject", reviewClaim("rejected"));

bot.command("stats", async (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply("Admin only.");
  const users = db.prepare("SELECT COUNT(*) AS n FROM users").get().n;
  const pending = db.prepare("SELECT COUNT(*) AS n FROM redemption_claims WHERE status = 'pending'").get().n;
  const approved = db.prepare("SELECT COUNT(*) AS n FROM redemption_claims WHERE status = 'approved'").get().n;
  const rejected = db.prepare("SELECT COUNT(*) AS n FROM redemption_claims WHERE status = 'rejected'").get().n;
  await ctx.reply(
    "Bot stats\nUsers: " + users +
    "\nPending reports: " + pending +
    "\nAdmin-approved reports: " + approved +
    "\nAdmin-rejected reports: " + rejected +
    "\n\nThese are bot records only, not Muse-verified rewards."
  );
});

bot.hears("🎟 Get referral code", sendCode);
bot.hears("📘 How to redeem", sendInstructions);
bot.hears("📊 My status", sendStatus);
bot.hears("ℹ️ Help", (ctx) => ctx.reply("/help দেখুন।"));
bot.catch((error) => console.error("Telegram bot error:", error));
bot.launch().then(() => console.log("Muse referral assistant is running."));
process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
