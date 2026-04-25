# Katapult Public Repo — Build Report
**Date:** 2026-04-24

## File counts
- Total files (incl. all subdirectories, excl. node_modules): **188**
- Files copied from production (commands, services, lib, adapters, api, migrations, config metadata): **170**
- Stubs created or already in place (architectural placeholders): **13**
  - `bot/config/buybot-scenes/buybot-scene-library.js`
  - `bot/config/raid-themes/index.js`
  - `bot/config/raid-themes.js` (re-export shim)
  - `bot/config/raid-cta/get_active.json`
  - `bot/config/raid-cta/smash_the_raid.json`
  - `bot/config/scenes/index.js`
  - `bot/config/templates.js`
  - `bot/lib/art-engine/index.js`
  - `bot/lib/art-engine/prompt-assembler.js`
  - `bot/lib/art-engine/theme-loader.js`
  - `bot/lib/art-engine/featured-theme.js`
  - `bot/lib/art-engine/generate-from-db.js`
  - `bot/lib/art-engine/partner-cache.js`
  - `bot/services/art-engine.js`
  - `bot/services/video-combo-engine.js`
- New top-level files this session: **9**
  - `.env.example`, `.gitignore`, `LICENSE`, `README.md`, `BUILD_REPORT.md`
  - `docs/architecture.md`, `docs/buybot-engine.md`, `docs/raid-engine.md`, `docs/art-engine.md`

## Sanitization summary
The prior agent had already sanitized the working tree before this session. Re-running the leak check at session end confirms zero hits across all five proprietary patterns. No additional replacements were needed in this session.

- Admin ID `1526135498` replacements: **0 (across 0 files)** — already clean
- Webhook URL `webhook-production-1cd4.up.railway.app` replacements: **0** — already clean
- Bot username / supabase project / channel ID replacements: **0** — already clean
- Other replacements (env-var fallback strings already use `@YourBotHandle`): n/a

## Files needing judgment calls

- **`bot/lib/art-engine/theme-loader.js`** — Spec said `getCategories`, `getThemesForCategory`, `getDisplayName` should return safe defaults (`[]`, `[]`, passthrough), not throw. The prior agent's stub threw. Updated to match the spec — these are imported and called eagerly by command handlers, so throwing would break command registration.
- **`bot/lib/art-engine/featured-theme.js`** — Same issue. Changed `getFeaturedTheme` to `() => null` and `isFeaturedTheme` to `() => false` per spec. The prior agent's version threw, which would crash any code that checks for a featured theme on every render.
- **`bot/services/art-engine.js`** — Boot-time / hot-path methods (`getActiveAd`, `checkDailyCap`, `logGeneration`, `cacheTokenLogo`, `getVoteCardBackground`) changed from throwing to safe no-ops (`null` / `{ ok: true, remaining: 999 }` / `async () => {}`). Generation methods (`compositeCard`, `compositeVoteCard`, `watermarkRawArt`, `composite`, `watermark`, `generateArt`) still throw. This was required for boot — `buy-card.js` and similar code paths call these during startup.
- **`bot/lib/art-engine/partner-cache.js`** — Already correct (`purgeExpiredPartnerLogos` returns 0 quietly because `bot/index.js` calls it on startup and on a recurring timer).
- **`docs/architecture.md`, `buybot-engine.md`, `raid-engine.md`, `art-engine.md`** — Created from scratch this session. README and stubs reference these paths but the prior agent left `docs/` empty.
- **`.env.example` extended beyond spec** — The bot's `REQUIRED_ENV` list (`bot/index.js:57`) includes `RECEIVING_WALLET`, which was missing from the spec template. Added that and the other env vars discovered by grepping `process.env.*` across the tree:
  - `RECEIVING_WALLET` (REQUIRED), `TELEGRAM_BOT_TOKEN`, `HELIUS_WEBHOOK_SECRET`, `ALCHEMY_SIGNING_KEY_BASE`, `ALCHEMY_AUTH_TOKEN`, `BATCH_SIZE`, `SYMON_TELEGRAM_ID`, `TRENDING_CHANNEL_ID`, `WEBHOOK_BASE_URL`, `SOLANA_RPC_URL`, `XAI_API_KEY`, `GEMINI_COST_LOGGING_ENABLED`, `GEMINI_GLOBAL_DAILY_CAP_USD`, `PORT`.

## Verification results

- **Leak check (5 patterns):** PASS — `1526135498`: 0 hits / `new1_c51883b9e7394e2fa47d310752e8e2d9`: 0 / `webhook-production-1cd4.up.railway.app`: 0 / `-1003742131176`: 0 / `mktehbzigkitoajsngaw`: 0.
- **`npm install`:** PASS — exit 0, 350 packages installed in ~16s. 12 vulnerabilities reported (10 moderate, 2 critical) from transitive deps; non-blocking. 4 deprecation warnings from transitive deps (har-validator, prebuild-install, uuid@3, request).
- **Solana adapter loads:** PASS — `node -e "require('./bot/lib/chains/solana')"` exit 0.
- **art-engine stub loads:** PASS — `node -e "require('./bot/services/art-engine')"` exit 0.
- **`bot/index.js` boot attempt:** PASS — booted cleanly with `.env.example` copied to `.env`. Output captured:
  - All 7 chain adapters initialized (5 EVM chains warning about missing Alchemy keys → public RPC fallback, expected with placeholder env)
  - `[BOOT] Instance started` printed
  - All cron schedulers started (subscription, buy-alerts, graduation, daily, health, trending, votes-reset, session-cleanup, voter-reign, weekly-pulse, raid-XP-reset, daily-brief)
  - Telegram adapter initialized (Phase 1)
  - Express server listening on port 3000
  - Two soft-warns: missing `fonts/` dir and `assets/katapult-logo-transparent.png` — both render-pipeline assets, not fatal
  - Demo bot disabled (`BOT_TOKEN_DEMO` not set — expected)
- **git status file-list audit:** 188 files, exclusion-list leaks: **0/188**. Verified absence of all of: `HANDOFF-*.md`, `AUDIT_*.md`, `audit-output.md`, `SMOKE-TEST-*.txt`, `QUICK_WINS.md`, `CC TASKS/`, `n8n/`, `katapult-hq-content/`, `promo video/`, `assets/Website/`, `assets/Youtube/`, `bot/config/core2/`, `nft-v3-atoms-*.js`, `.env`. Stub sizes: `buybot-scene-library.js`=671B, `services/art-engine.js`=1169B (both well under 2KB ceiling). `.git` directory was created for the audit and removed afterward (no commit, per instructions).

## Bootability state

The bot **boots cleanly** with the placeholder `.env.example` values and listens on port 3000. With real env vars (BOT_TOKEN, SUPABASE_URL/SERVICE_KEY, HELIUS_API_KEY, RECEIVING_WALLET) it will:

- Start polling Telegram (will fail with 401 on placeholder tokens, but that's an env issue, not a code issue).
- Connect to Supabase and run scheduled jobs (will fail tabkbase RPCs without a real backing project — same).
- Boot the Express server normally regardless.

**Features that work in the demo:**
- All command-routing and callback dispatch (architectural skeleton)
- Multichain address detection (`bot/lib/chains/detect.js`)
- Health scoring formula (`bot/services/scoring.js`)
- Subscription tier resolution (`bot/lib/subscription.js`)
- Database migrations (12 SQL files, applied independently)
- Webhook intake (`api/webhooks/buy.js`, `api/helius/webhook.js`) — will validate signatures and enqueue rows; downstream art rendering is stubbed.

**Features that throw `[katapult-public] ... not included in public demo`:**
- Buy-card art generation (`compositeCard`, `assemblePrompt`)
- Raid theme rendering (`getTheme`, `getThemePrompts`, `getCtaCard`)
- Vote-card rendering (`compositeVoteCard`, `getVoteCardBackground` returns null but `compositeVoteCard` throws)
- Welcome pack scene rendering
- NFT v3 trait composition (relies on theme-loader / scene library content)
- Video combo selection (`pickComboForVariant`)

This is exactly the intended "stub boundary" — system-design demo, not a runnable fork.

## bot/index.js stripped sections

No edits to `bot/index.js` in this session. The prior agent's version (129 KB / ~3000 lines) was left as-is. Spot checks:
- `process.env.*` references all use safe fallbacks (`@YourBotHandle`, `@KatapultTrending`, `https://example.com/webhook/generate-demo`).
- `REQUIRED_ENV` list at line 57 enforces hard fails on missing critical vars — `.env.example` covers all of them.
- Express `/admin/*`, `/demo/*`, `/spotlight/*` endpoints validate against env-driven secrets — no hardcoded keys.

## Open questions / human review needed

1. **`fonts/` directory and `assets/katapult-logo-transparent.png`** are referenced by `bot/services/buy-card.js` and watermark logic but not in the public repo. They emit a startup soft-warn. Decide whether to (a) ship a generic placeholder font/logo so demo renderings don't fail, (b) accept the warning as part of the stub boundary, or (c) add `try/catch` guards around the registration. **Recommendation:** ship one placeholder logo PNG so the watermark stub can render *something* if a user gets past the engine stub.
2. **`bot/services/scoring.js` is described in README as the "public formula"** — confirm it actually contains the formula and not a stub. (Quick check: file is 19 KB, looks intact, but spot-verify before publish.)
3. **`api/gate/verify.js` references `process.env.TELEGRAM_BOT_TOKEN`** — this is a different name from `BOT_TOKEN` used by `bot/index.js`. Both are now in `.env.example` pointing to the same placeholder, but in production they are likely the same token. Consider unifying to one name in a follow-up commit.
4. **`canvas` and `sharp` native deps** — pulled in cleanly via npm install on Windows, but Linux deployers may need the apt packages from `Dockerfile`. README's setup section doesn't mention this; consider adding a "Native deps" note.
5. **12 npm vulnerabilities (2 critical) from transitive deps** — `npm audit` is suppressed. Decide whether to run `npm audit fix` before public release. Critical findings are typically in `request` / `har-validator` deprecation paths.
6. **`docs/architecture.md`** is freshly written prose (not copied from production). Skim before publish to ensure it accurately represents the system and doesn't accidentally reveal trait counts / scene counts you'd rather not share. (Currently mentions "9 scenes", "6 themes", "3,840-atom v3 NFT atom library" — these are also in stubs/README, so consistency is fine; just confirm.)
7. **No CI / GitHub Actions config.** If you want PRs against this repo to lint / boot-smoke-test, add `.github/workflows/` in a follow-up.

---

## Round 2 fixes — 2026-04-25

Addressed items 1, 2, 3, and 5 from the open-questions list above.

### 1. `docs/nft-system.md` created
Authored ~330-word doc covering the 96 buckets (12 categories × 4 tiers × 2 chaos states), the 3,840-atom curated library, the wizard composition flow (scanner → tier roll → per-category atom draw → `validateAtom` retries → `buildPromptForPiece`), and the "production atoms not included" note pointing at the stub. Tone matches `architecture.md` / `art-engine.md` / `raid-engine.md` / `buybot-engine.md`.

### 2. Placeholder font + logo
- **`fonts/README.md`** — created. Explains where to drop a `dejavu-sans.ttf` and provides install paths for Linux/macOS/Windows. No system DejaVu was available on this Windows machine to copy.
- **`assets/katapult-logo-transparent.png`** — generated via `node-canvas` (already installed). 512×512, transparent background, dark grey filled circle with "KATAPULT" centered in white sans-serif. 15,545 bytes. The boot pipeline now successfully loads it: `[BUY-CARD] Katapult logo loaded` and `[WATERMARK] Katapult logo loaded` (previously soft-warned).

### 3. `scoring.js` verification
Confirmed real formula. `head -260 bot/services/scoring.js` (excerpts):

```javascript
// Line 156:
function calculateScore(goplus, dex, holderCount, contractAddress = '') {
  let score = 0;
  const breakdown = {};
  ...
  // 1. LIQUIDITY (0-20 pts) — DexScreener primary, GoPlus TVL fallback
  if (liquidity >= 500000) breakdown.liquidity = 20;
  else if (liquidity >= 100000) breakdown.liquidity = 17;
  else if (liquidity >= 50000) breakdown.liquidity = 14;
  ...
  // 2. MINT AUTHORITY RENOUNCED (0-15 pts)
  // 3. FREEZE AUTHORITY (0-10 pts)
  // 4. HOLDER DISTRIBUTION (0-15 pts)
  // 5. HOLDER COUNT (0-10 pts)
  // 6. TOKEN AGE (0-10 pts)
  // 7. VOLUME RATIO (0-10 pts)
  // 8. SELLABILITY (0-5 pts) — based on actual sell transactions
```

Full formula present with 8 weighted buckets summing to 95 pts (5 pts reserved for adapter-specific extension). Real file, not a stub.

### 4. `BOT_TOKEN` / `TELEGRAM_BOT_TOKEN` unified
- `.js` files containing `TELEGRAM_BOT_TOKEN`: **1** (`api/gate/verify.js:118`).
- Replacements made: **1** (`process.env.TELEGRAM_BOT_TOKEN` → `process.env.BOT_TOKEN`).
- `.env.example`: `TELEGRAM_BOT_TOKEN` line removed (line 3); only `BOT_TOKEN` remains at line 2.
- Post-edit grep for `TELEGRAM_BOT_TOKEN` across all .js files: **0 hits**.

### 5. `npm audit fix` (non-breaking)
- **Before:** 12 vulnerabilities — 0 info / 0 low / 10 moderate / 0 high / 2 critical.
- **After:** 12 vulnerabilities — identical counts. `npm audit fix` made no changes; the only available fix is `--force` which would downgrade `node-telegram-bot-api` from `^0.66.0` to `0.63.0` (a breaking change, blocked per task).
- **Critical packages remaining:** `form-data` (transitive via `request` → `node-telegram-bot-api`), `request` (deprecated, transitive via `node-telegram-bot-api`).
- **Disposition:** these are upstream vulns in deprecated transitive deps that the maintainer of `node-telegram-bot-api` has not yet patched. Not a blocker for public release; document in README if desired, or accept as-is. A follow-up could pin newer transitive deps via `package.json` `overrides`.

### 6. Re-boot test (post all changes)
Ran `cp .env.example .env && timeout 6 node bot/index.js`:

```
[multichain] ALCHEMY_API_KEY_BASE/ETH/BSC/POLYGON/ARB not set — public RPC fallback (rate-limited)
[BUY-CARD] Font registration failed: ENOENT ... fonts/DejaVuSans.ttf
[BUY-CARD] Katapult logo loaded                      ✅ (was a warn before round 2)
[WATERMARK] Katapult logo loaded                     ✅ (was a warn before round 2)
[BOOT] Instance started at 2026-04-25T06:50:58.488Z
🚀 KatapultLaunchBot is running...
[DEMO] font registration: ENOENT ... fonts/DejaVuSans.ttf
[DEMO-BOT] BOT_TOKEN_DEMO not set — demo bot disabled.
[SUB-CRON] Subscription cron started
[BUY-ALERTS] Poller started (5s interval)
[GRADUATION] Poller started — checks every 1 hour
[HEALTH-CRON] Scheduled — first run in 5 min
[TRENDING] Scheduled daily top 3 post at 00:05 UTC
[CRON] Scheduled daily votes_today reset at 00:00 UTC
[CLEANUP] Scheduled session cleanup every 10 min
[REIGN] Scheduled daily voter reign snapshot at 00:15 UTC
[PULSE] Scheduled weekly pulse for Sundays at 12:00 UTC
[XP-RESET] Scheduled weekly raid XP reset
[BRIEF] Scheduled daily briefs at 8:00 + 20:00 UTC
[ADAPTER] Telegram adapter initialized (Phase 1 refactor)
🌐 Express running on port 3000
```

**Result:** boots cleanly. Soft-warns reduced from 4 (font ×2, logo ×2) to 2 (font ×2 only). Logo placeholder works; font remains a one-line drop-in for the user (per the new `fonts/README.md`).

### Final leak re-check (post round 2)
| Pattern | Hits |
|---|---|
| `1526135498` | 0 |
| `new1_c51883b9e7394e2fa47d310752e8e2d9` | 0 |
| `webhook-production-1cd4.up.railway.app` | 0 |
| `-1003742131176` | 0 |
| `mktehbzigkitoajsngaw` | 0 |
| `TELEGRAM_BOT_TOKEN` (excluding node_modules) | 0 |

Working tree clean. No commits, no staging.
