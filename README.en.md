# Claude Status Board · Claude 状态站

[简体中文](README.md) | **English**

A lightweight, self-hosted board that brings two kinds of information together in one place:

1. **Is Claude up? / "Claude down"** — pulls the official status page `status.claude.com` (Statuspage API) in real time, showing the overall status, per-component indicators, ongoing incidents, and scheduled maintenance.
2. **Official updates (usage resets / new models / new features)** — fetches tweets from the official X (Twitter) accounts (default `@ClaudeDevs`, `@AnthropicAI`, `@claudeai`) and automatically **classifies** them into five categories: `reset / new_model / new_feature / news / other` (the board shows the first three by default; `news`/`other` are archived but hidden). For resets it also extracts structured fields like scope / affected / coverage / type.

> Why reset info comes from X rather than the status page: the official "early reset / partial users / which limits are covered" explanations are usually posted in plain language by accounts like `@ClaudeDevs` (see the real tweets in the seed data), while the status page only records the incident itself. So this site is a **hybrid**: down/incidents ← status page, resets/new models/news ← X.

---

## Architecture

Plain Node (minimal dependencies) + a static frontend, no build step:

```
server.js              HTTP server: serves public/ + the /api/* endpoints
config.js             config + a minimal .env loader
src/
  statusProxy.js      proxies + caches status.claude.com, computes "down"
  fetchTweets.js      X API v2 fetch; falls back to fixtures when no token
  classify.js         classification: keyword rules + optional Claude/LLM API (structured output)
  pipeline.js         runtime-agnostic core pipeline (shared by Node & Cloudflare)
  poller.js           timed polling for the long-running Node process (calls pipeline, writes local files)
  store.js            data/events.json read/write ({ since, events })
data/
  fixtures/tweets.json  seed tweets (includes the real reset tweets from the screenshots)
  events.json           classification results (generated at runtime, gitignored)
public/
  index.html / styles.css / app.js   bilingual (中/EN) frontend (Swiss-minimal style)
worker.js             Cloudflare Worker entry (Cron + KV + static assets)
wrangler.toml         Cloudflare deployment config
```

**Data flow**: a scheduled job runs `pipeline.runPipeline` → uses each account's `since_id` to **fetch only new tweets** (key to keeping costs low under pay-per-use) → classifies only unseen ids → merges and persists (Node writes `data/events.json`, CF writes KV). The frontend **fetches live status directly from `status.claude.com`** (CORS is open; falls back to `/api/status`), and reads events from `/api/events`.

---

## Quick start

```bash
# 1. Copy the config (can leave everything blank — runs on fake data first)
cp .env.example .env

# 2. (Optional) install deps: only needed for Claude-based classification (@anthropic-ai/sdk)
npm install

# 3. Start
npm start
# -> http://localhost:8787
```

**You get a working board with no key/token at all**: it runs on the seed data in `data/fixtures/tweets.json` (which includes two real `@ClaudeDevs` reset tweets) + pure keyword-rule classification, exercising the whole pipeline.

---

## Wiring in real data

### 1) X / Twitter API (fetch real tweets)

Reading **other** accounts' timelines requires the paid X API. **Since 2026, new developers default to "pay-per-use"** (the old fixed $100/$200 Basic tiers are closed to new sign-ups): about **$0.005** to read a tweet, **$0.010** to look up a user; the free tier basically can't read other people's tweets.

> The cost lever is **incremental fetching**: this project records a `since_id` per account and only pulls new tweets each time. The official accounts post a few times a day, so with a low-frequency cron a personal user typically spends a few dollars a month; full re-pulls every time would burn through quota under timed polling.

Once you have a Bearer Token:

```ini
# .env
X_BEARER_TOKEN=AAAA...your-bearer-token
X_ACCOUNTS=ClaudeDevs,AnthropicAI,claudeai
```

Once set, it switches from fixtures to real fetching automatically (`x_enabled` becomes `true` in `/api/health`). A failure on one account doesn't affect the others; if all fail it falls back to fixtures so the page is never empty.

### 2) LLM classification (more accurate, choose a provider)

Pure rules misjudge "ambiguous tweets" (e.g. the Jun 19 one whose real scope was "~3% of affected users" but which the rules tagged as everyone because it matched "everyone"), and merged threads need **summarizing**. An LLM extracts scope/impact correctly and produces bilingual summaries. Two providers are supported:

```ini
# .env — Option A: DeepSeek / any OpenAI-compatible endpoint (cheap, recommended)
CLASSIFY_MODE=hybrid
LLM_API_KEY=sk-...
LLM_BASE_URL=https://api.deepseek.com   # default, can be omitted
CLASSIFIER_MODEL=deepseek-v4-flash      # or deepseek-v4-pro; the old deepseek-chat is retired

# Option B: Anthropic Claude
CLASSIFY_MODE=hybrid
ANTHROPIC_API_KEY=sk-ant-...
CLASSIFIER_MODEL=claude-haiku-4-5
```

- If `CLASSIFIER_PROVIDER` is unset it is **inferred**: set `LLM_API_KEY` → openai (DeepSeek), otherwise → anthropic.
- DeepSeek uses native `fetch` (zero extra deps) + `response_format: json_object`; Claude uses the SDK's structured output. Both responses go through `normalize()` to settle into stable fields, and the LLM falls back to rules on error.

---

## API

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/health` | Runtime status, whether X / Claude are enabled, last poll info |
| GET | `/api/status` | Proxied status.claude.com (incl. a `down` boolean, components, incidents, scheduled maintenance); `?force=1` skips the cache |
| GET | `/api/events` | Classified events; filter with `?type=reset\|new_model\|new_feature\|news` |
| GET | `/feed.xml` (`/rss.xml`) | RSS 2.0 output; `?lang=zh\|en`, `?type=` filter (excludes news/other by default, matching the board) |
| POST | `/api/refresh` | Trigger a fetch+classify immediately. When `REFRESH_TOKEN` is set, requires the `x-refresh-token` header (prevents the public from running up costs) |
| GET | `/api/push/config` | Returns `{ enabled, publicKey }` (the VAPID public key) for the frontend to subscribe |
| POST | `/api/push/subscribe` | Stores one browser push subscription (only accepts known push-service hosts + valid keys) |
| POST | `/api/push/unsubscribe` | Deletes a subscription by `{ endpoint }` |
| POST | `/api/push/test` | Sends a test notification to all subscriptions. **Requires** `x-refresh-token` (disabled entirely when `REFRESH_TOKEN` is unset) |

> The frontend **⟳** button only re-reads stored data; it does **not** trigger a paid fetch. Real fetching is left to the backend cron / scheduler.

Event object (reset example):

```json
{
  "id": "...", "account": "ClaudeDevs", "url": "https://x.com/...",
  "created_at": "2026-06-19T23:50:00.000Z",
  "category": "reset",
  "scope": "partial", "affected": "~3% of Claude Code Max and Pro users",
  "coverage": "5-hour and weekly usage limits", "reset_type": "incident",
  "title_zh": "...", "title_en": "...", "summary_zh": "...", "summary_en": "...",
  "classifier": "claude", "sample": false
}
```

---

## Notifications · Web Push

When the service status or official updates change, push a system-level notification to subscribed browsers.
Zero-dependency hand-rolled implementation (`src/webpush.js`, pure Web Crypto, works on both Node and Workers), standard VAPID, **no Apple Developer account required**.

**What gets pushed** (after each cron run, by diffing against the previous KV snapshot):
- **Service components**: any top-level component status transition (operational ↔ degraded ↔ partial outage ↔ major outage ↔ maintenance). Multiple component changes in one run are merged into **a single** notification.
- **Incidents**: status-page incident created / updated / resolved, one push each (a later update to the same incident replaces the previous one).
- **Official updates**: newly added `reset` / `new_model` / `new_feature` events (`news` / `other` are not pushed, matching the board).
- The first run (no previous snapshot) only stores, never pushes — avoids a false burst on first deploy.

- **Desktop Safari / Chrome / Firefox / Edge**: click the 🔔 in the top-right to grant permission.
- **iOS**: first "Share ↑ → Add to Home Screen" in Safari, then open from the home screen to subscribe (an Apple restriction — a normal tab has no `PushManager`); the UI prompts for this automatically.

Generate a VAPID keypair before deploying (one time only):

```bash
npm run gen:vapid
# prints VAPID_PUBLIC_KEY= / VAPID_PRIVATE_KEY=
#   public/private key + subject are all injected via `npx wrangler secret put` (see "Deploy"), not committed
#   for local dev, put them in .env; set VAPID_SUBJECT to your mailto: email (required by push services)
npm run gen:icons      # (optional) regenerate PWA / notification icons
```

Subscriptions live in KV as **one key each** `sub:<sha256(endpoint)>` (idempotent write/delete, no read-modify-write race); the status snapshot is stored under `status_snap`. After each cron run it diffs and broadcasts (subscriptions are loaded lazily, only enumerated when something actually needs sending), and expired subscriptions (404/410) are removed automatically. In local dev, subscriptions are stored in `data/push-subs.json` (gitignored).

**Security notes** (after three independent rounds of Codex review):
- `/subscribe` is public (it must be), but only accepts allow-listed push-service hosts (FCM / Apple / Mozilla / Windows) + `https` + a p256dh that is **actually a point on the P-256 curve** + a 16-byte auth + an endpoint length cap — otherwise an attacker could submit an internal/arbitrary URL and turn the cron broadcast into an **SSRF pivot**.
- Per-IP rate limiting (KV-based, 10/min; Cloudflare's native Rate Limiting binding was verified not to take effect on this account, so it's self-implemented) + a `MAX_SUBS` cap.
- `/test` is disabled when `REFRESH_TOKEN` is unset (fail-closed); broadcasts are batched with a per-send timeout; notification clicks are forced same-origin inside the service worker (no open redirect); payloads are end-to-end encrypted per RFC 8291 (the push service can't read the content either); the VAPID private key lives only in a secret.

## Deploy

Two forms, sharing the exact same logic (`pipeline.js` / `classify.js` / `fetchTweets.js`) — only the storage and scheduling "shell" differs.

### A) Cloudflare (recommended: almost entirely free, flexible cron)

The static frontend goes through the ASSETS binding, classification results are stored in KV, and fetching is triggered by a Cron Trigger. `worker.js` + `wrangler.toml` are ready to go.

```bash
npm install                       # installs wrangler
npx wrangler login

# 1. Create the KV namespace, put the returned id into wrangler.toml's kv_namespaces.id
npx wrangler kv namespace create STATUS_KV

# 2. Inject secrets (not committed)
npx wrangler secret put X_BEARER_TOKEN
npx wrangler secret put LLM_API_KEY        # DeepSeek key (used when provider=openai; for Claude use ANTHROPIC_API_KEY instead)
npx wrangler secret put REFRESH_TOKEN      # required: locks /api/refresh, else the public can trigger paid fetches
npx wrangler secret put VAPID_PRIVATE_KEY  # notifications: the private key printed by npm run gen:vapid
npx wrangler secret put VAPID_PUBLIC_KEY   # notifications: the public key printed by npm run gen:vapid
npx wrangler secret put VAPID_SUBJECT      # notifications: your contact email, e.g. mailto:you@example.com

# 3. Local preview / deploy
npm run cf:dev
npm run cf:deploy

# 4. Seed: write data/events.json into KV
#    (otherwise live /api/events is empty, and an empty since cursor makes the first cron re-fetch + re-classify everything)
npm run cf:seed
```

- Change the fetch frequency in `wrangler.toml`'s `[triggers] crons` (default is time-of-day adaptive: every 5 min during the US-Pacific daytime when the official accounts are active, every 30 min otherwise; thanks to `since_id` incremental fetch, raising the frequency barely adds cost).
- To trigger once manually: `curl -X POST https://<your-worker>/api/refresh -H "x-refresh-token: <REFRESH_TOKEN>"`.
- Status is fetched by the frontend directly from `status.claude.com`, so even a static-only deploy shows live status.

> Note: `worker.js` reuses the exact same core logic as local (verified under Node), but the Cloudflare runtime (KV/cron/resource bindings/SDK bundling) needs to be tested with `wrangler dev/deploy`; `compatibility_flags = ["nodejs_compat"]` is already enabled.

### B) Long-running Node (simplest, zero rewrite)

Drop the ready-made `server.js` onto anything that runs Node ≥20 (Fly.io / Railway / Render / VPS / container):

```bash
npm install && npm start          # reads .env, polls via setInterval, writes data/events.json
```

- `data/events.json` is a local file — it won't persist on an **ephemeral filesystem**; use a persistent volume, or switch to option A.
- Put a reverse proxy (Nginx/Caddy) in front of `PORT` and add HTTPS.

### Security items for both

- Keep secrets (`X_BEARER_TOKEN` / `ANTHROPIC_API_KEY`) only in server-side env / wrangler secret — **never in the frontend**.
- Set `REFRESH_TOKEN` to lock `/api/refresh` (otherwise anyone on the public internet can trigger paid fetches).
- Control cost with `since_id` incremental fetch + low-frequency cron + X's 2M/month cap.

---

## Notes

- Seed records marked `sample: true` (one new-model and one news item) are just placeholders; the frontend shows a "sample data" badge. The two reset tweets are the real content from the screenshots.
- The `classifier` field marks each record as `rules` / `claude` / `rules(fallback)` for easier debugging.

---

## License

[MIT](LICENSE)
