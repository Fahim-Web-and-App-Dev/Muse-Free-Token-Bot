# Muse Free Token Bot

A Telegram bot for submitting Muse invite/referral codes and tracking top-up request status.

## Current features

- Telegram welcome screen and menu.
- Users submit a Muse invite code or a link hosted on muse.ai with /topup CODE_OR_LINK.
- One active request per Telegram user at a time.
- Users can view the latest request with /status and cancel a request that is still submitted with /cancel.
- Admins receive new-request notifications.
- Admin review queue: /orders or /orders submitted.
- Admin status updates: /setstatus ID checking|completed|rejected [note].
- Admin statistics: /stats.
- SQLite storage, suitable for a persistent Railway volume.
- Initial automation task queue foundation with admin status via /automation.
- Policy allowlist for mailbox health checks, email inventory, browser compatibility checks, and manual account review.

## Important capability boundary

This version records and manages requests only. It does not connect to Muse accounts, create Muse tokens, redeem referral codes, or verify rewards. An admin marking a request as completed changes the bot's internal status only; it is not proof of a Muse reward. Automatic top-up can be added only if Muse provides an official, authorized API for that operation. The initial automation queue is infrastructure only; it does not create email or Muse accounts, access inbox verification codes, use VPNs to evade region controls, or claim rewards. Those actions are intentionally not enabled.

Never ask users for Muse passwords, OTPs, session cookies, or account access tokens. Use Muse's official interface and follow its current referral/reward terms.

## Setup

1. Create a Telegram bot with @BotFather.
2. Set BOT_TOKEN privately in the hosting provider's environment variables.
3. Set ADMIN_IDS to the comma-separated Telegram numeric IDs allowed to review requests.
4. Set MUSE_URL if the official Muse URL changes.
5. Set DATABASE_PATH to a location on persistent storage.
6. Run npm install and npm start (Node.js 20+).

Do not commit a real bot token or share it in chat.

## User commands

- /start — start the bot
- /topup CODE_OR_LINK — submit an invite/referral code or Muse link
- /status — view the latest request
- /cancel — cancel the latest request while its status is Submitted
- /help — help

## Admin commands

- /orders — list latest requests
- /orders submitted — filter by status
- /setstatus ID checking|completed|rejected [note] — update a request and notify the user
- /stats — counts
- /automation — automation queue counts and enabled safe task types

## Privacy

The bot stores Telegram numeric user IDs, public usernames/first names when available, submitted invite codes/links, request statuses, and admin notes. Provide users with a suitable privacy notice. Do not collect Muse login credentials or session data.
