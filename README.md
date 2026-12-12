# Muse Invite Request Bot

A Telegram bot and authenticated admin dashboard for submitting Muse invite/referral codes for human review, tracking requests, and running safe internal maintenance tasks. It includes SQLite persistence, a background worker, admin tools, and HTTP health endpoints.

## Features

- Telegram welcome/help menu.
- Submit Muse invite codes or HTTPS links hosted on muse.ai using /topup CODE_OR_LINK.
- One active request per Telegram user.
- User request status and cancellation.
- Admin request list and status updates with user notifications.
- Admin statistics and user broadcast.
- Admin automation queue status and background task processing.
- Admin-only web dashboard at `/admin` with Basic Authentication, request management, live metrics, and safe task controls.
- Worker tasks: SQLite integrity checks, request summaries, and old terminal-task cleanup.
- User automation task history.
- Admin-only AI task planning with saved plans and pending-review status; planning does not execute external actions.
- SQLite database with WAL, foreign keys, and busy timeout.
- HTTP endpoints: /health (liveness) and /ready (readiness).
- Graceful SIGINT/SIGTERM shutdown.
- Stale running automation records are re-queued after restart.
- JavaScript syntax check script and Docker health check.

## Commands

### User
- /start — start the bot
- /topup CODE_OR_LINK — submit an invite code/link
- /submit CODE_OR_LINK — alias for /topup
- /status — view latest request
- /cancel — cancel latest request if still submitted
- /tasks — view automation task records
- /help — show help

### Admin
- /orders — latest requests
- /orders submitted — filter by status (also checking, completed, rejected, cancelled)
- /setstatus ID checking|completed|rejected [note] — update request and notify user
- /stats — user and request statistics
- /automation — automation queue counts and enabled task-record types
- /plan TASK — ask the AI to prepare a safe task plan (admin only)
- /plans — list saved AI plans (admin only)
- /providers — list configured AI providers (admin only; keys hidden)
- /broadcast MESSAGE — send an announcement to registered bot users

## Railway deployment

1. Connect this GitHub repository to a Railway service.
2. Use the included Dockerfile as the builder/deployment source.
3. Set BOT_TOKEN to the token from @BotFather.
4. Set ADMIN_IDS to your Telegram numeric admin ID(s), comma-separated.
5. Set DATABASE_PATH to /app/data/bot.sqlite.
6. Add a Railway Volume mounted at /app/data.
7. Let Railway provide PORT automatically (the app defaults to 3000 for local use).
8. Set the service to one replica/instance. Telegram long polling should have only one active bot process per bot token; multiple replicas can cause Telegram getUpdates conflicts and restarts.
9. Set `ADMIN_WEB_USER` and a unique `ADMIN_WEB_PASSWORD` of at least 16 characters to enable `/admin`. If omitted, the dashboard returns 404.
10. Deploy the `full-system` branch (or merge its pull request) and inspect deployment logs.

The app serves GET /health and GET /ready. /ready returns HTTP 200 only after Telegram polling has started and the database is open. The container health check uses /ready.

A SIGTERM log line during a Railway redeploy or restart is a normal shutdown signal by itself, not proof of an application bug. If the process repeatedly receives SIGTERM without a deployment/restart event, inspect Railway Events and deployment logs to identify the platform-side trigger.

## Local setup

Requirements: Node.js 20 or newer.

```bash
npm install
cp .env.example .env
# Fill BOT_TOKEN and ADMIN_IDS in .env
npm run check
npm start
```

## Important capability limits

This project does not create Muse accounts, generate Muse tokens, redeem referral codes, or independently verify rewards. An admin marking a request completed changes only the bot's internal record. Automatic reward integration requires an official, authorized Muse interface/API.

The background worker actively processes safe internal maintenance tasks (SQLite integrity check, request summary, and old task cleanup). The AI brain supports a configurable provider chain: Google Gemini, Groq, OpenRouter, OpenAI, Mistral, Cerebras, SambaNova, and Cloudflare Workers AI. OpenAI-compatible providers use their chat-completions endpoints; Gemini and Cloudflare use their native APIs. Add any provider keys/models you have and set AI_PROVIDER_ORDER to choose fallback order. The brain tries the next configured provider if one fails or is rate-limited. Free tiers are quota-limited and can change; no provider is guaranteed to be unlimited or permanently free. The AI only prepares and saves plans for admin review; it does not execute browser, email, VPN, account, Muse, or reward actions. External integrations require a separate authorized provider and explicit implementation. Do not use it for bulk account creation, referral farming, region-control evasion, or verification bypass.

Never send passwords, OTPs, session cookies, or account access tokens in Telegram chat. If credential integrations are added for legitimate services later, use a dedicated encrypted secret manager and least-privilege access.

## Environment variables

- BOT_TOKEN — required Telegram bot token
- ADMIN_IDS — comma-separated Telegram numeric IDs
- MUSE_URL — optional Muse website URL
- DATABASE_PATH — persistent SQLite file path
- PORT — HTTP health server port; Railway provides this automatically
- ADMIN_WEB_USER — optional dashboard username
- ADMIN_WEB_PASSWORD — optional dashboard password (minimum 16 characters)
- WORKER_INTERVAL_MS — worker polling interval, default 5000ms
- AI_PROVIDER_ORDER — comma-separated provider fallback order
- OPENAI_API_KEY / OPENAI_MODEL — OpenAI key and exact model ID
- GEMINI_API_KEY / GEMINI_MODEL — Google Gemini key and exact model ID
- GROQ_API_KEY / GROQ_MODEL — Groq key and exact model ID
- OPENROUTER_API_KEY / OPENROUTER_MODEL — OpenRouter key and exact model ID
- MISTRAL_API_KEY / MISTRAL_MODEL — Mistral key and exact model ID
- CEREBRAS_API_KEY / CEREBRAS_MODEL — Cerebras key and exact model ID
- SAMBANOVA_API_KEY / SAMBANOVA_MODEL — SambaNova key and exact model ID
- CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_MODEL — Cloudflare Workers AI credentials and model ID
- Never commit provider keys or send them in Telegram; set them in Railway Variables.

## Privacy

The bot stores Telegram numeric user IDs, public usernames/first names when available, submitted invite codes/links, request statuses, and admin notes. Restrict access to the Railway project and persistent volume. Provide users with a suitable privacy notice.
