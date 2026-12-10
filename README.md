# Muse Free Token Bot

A Telegram referral assistant for sharing a Muse AI referral code and tracking user-reported redemption claims.

> **Important:** This project does not generate Muse tokens, access Muse accounts, redeem codes automatically, or guarantee rewards. Users redeem the code themselves through Muse AI. Muse's own eligibility and reward terms are authoritative. Admin approval in this bot is only an internal tracking label, not Muse verification.

## Features

- Shares the configured referral code.
- Gives manual redemption instructions.
- Lets a user submit a self-reported redemption claim.
- Lets an admin review claims as pending/approved/rejected.
- Stores bot users and claims in SQLite.
- Optional Telegram bot invite attribution (internal to this bot only).

## Requirements

- Node.js 20+
- A Telegram bot token from [@BotFather](https://t.me/BotFather)
- Your Telegram numeric user ID for admin access

## Run locally

1. Clone this repository.
2. Install dependencies: `npm install`
3. Copy `.env.example` to `.env`.
4. Set `BOT_TOKEN` and `ADMIN_IDS`. The default referral code is `C1MYC8`.
5. Start: `npm start`

Never commit your real `.env` file or share your bot token.

## Commands

### Users
- `/start` — start the bot
- `/code` — show the referral code
- `/redeem` — show manual redemption instructions
- `/submit` — report that you redeemed the code
- `/status` — show your latest report
- `/help` — command list

### Admin
- `/pending` — list pending claims
- `/approve TELEGRAM_USER_ID [note]` — mark the latest pending claim approved in this bot
- `/reject TELEGRAM_USER_ID [note]` — mark the latest pending claim rejected in this bot
- `/stats` — show bot record counts

Set `ADMIN_IDS` to one or more comma-separated Telegram numeric IDs. Admin review is manual and does not query Muse.

## Deployment

Deploy with Docker on a host that supports persistent disk storage. Set the environment variables from `.env.example` in the hosting dashboard and mount persistent storage at the directory containing `DATABASE_PATH` (default `/app/data/bot.sqlite`). Keep the bot token private.

## Privacy

The bot stores Telegram numeric user IDs, public Telegram usernames/first names when available, bot invite attribution, and user-submitted claim status. Provide an appropriate privacy notice to users before operating it publicly. Do not ask users for Muse passwords, login codes, session cookies, or access tokens.
