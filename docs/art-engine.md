# Art Engine (overview)

The art engine is the shared rendering layer used by buybot, raids, voting, NFT generation, and welcome packs.

## Modules (all stubs in this demo)

- `bot/lib/art-engine/prompt-assembler.js` — Composes prompts from theme + token metadata.
- `bot/lib/art-engine/theme-loader.js` — Loads theme metadata (`CATEGORY_INFO`, `getCategories`, `getThemesForCategory`, etc.). Returns empty / passthrough defaults in the demo so commands that list themes don't crash on import.
- `bot/lib/art-engine/featured-theme.js` — Time-windowed featured theme (returns null in demo).
- `bot/lib/art-engine/generate-from-db.js` — Pulls custom prompts stored per-project in Supabase.
- `bot/lib/art-engine/partner-cache.js` — Caches partner-logo composites in Supabase storage. The startup `purgeExpiredPartnerLogos()` is a boot-safe no-op in the demo so the bot can boot.
- `bot/lib/art-engine/index.js` — Aggregator that re-exports all of the above.

- `bot/services/art-engine.js` — Higher-level service consumed by commands. Boot-safe no-ops for `getActiveAd`, `checkDailyCap`, `logGeneration`, `cacheTokenLogo`, `getVoteCardBackground`. Generation methods (`compositeCard`, `compositeVoteCard`, `watermarkRawArt`, etc.) throw the public-demo error.
- `bot/services/video-combo-engine.js` — Video variant picker. `pickComboForVariant` throws the public-demo error.

## Production design (described, not shipped)

The production implementation:

1. Resolves the active theme (featured > project-custom > default).
2. Pulls trait/scene metadata for that theme from the in-memory library.
3. Composes a structured Gemini prompt with token-specific overrides.
4. Generates the raw image, watermarks it via `sharp`, composites token logo + ticker text via `canvas`.
5. Writes the result to a Supabase storage bucket and logs a row in `gemini_call_log` for cost tracking.
6. Returns a Telegram-ready `Buffer`.

## What's intentionally excluded

- Per-theme prompt content (the actual creative writing)
- Trait pool JSON (the 3,840-atom v3 NFT atom library)
- Compositing pixel coordinates and watermark assets
- Vote-card and raid-card background imagery
