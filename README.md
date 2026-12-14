# Safe WhatsApp Title Rotator

Single-account, single-group WhatsApp group-title rotator with hard safety limits.

## Safety rules
- One WhatsApp account only. No account rotation, no multi-session.
- One target group only (`TARGET_GROUP_JID` or `.setgroup`).
- **30 second hard floor** between title changes (`ROTATE_INTERVAL_MS`, default 60s).
- Bot must be admin ("change info") in the target group before rotation starts.
- Auto-stop on rate-limit / retry-after / ban signals.
- Owner-only commands; owner numbers via `OWNER_NUMBERS`.

## Run locally
```bash
npm install
node safe-rotator.mjs
```
Requires Node.js >= 20.

## Environment
- `DATA_DIR` — persistent auth dir (Render disk: mount `/var/data`)
- `PORT` — keep-alive HTTP port (default 3000)
- `OWNER_NUMBERS` — comma-separated owner numbers, digits only
- `TARGET_GROUP_JID` — single allowed group JID (`...@g.us`)
- `ROTATION_NAMES` — comma-separated titles
- `ROTATE_INTERVAL_MS` — min 30000 (30s floor)

## Render deployment
- New → Web Service → connect this repo
- Build: `npm install`
- Start: `node safe-rotator.mjs`
- Health check path: `/`
- Persistent disk: `/var/data` → set `DATA_DIR=/var/data`
- Free tier sleeps; use Starter for 24/7.

## DM commands (owner)
`.menu` `.status` `.start` `.stop` `.setdelay <sec>` `.addname <text>` `.names` `.setgroup <jid>` `.ping` `.health`
