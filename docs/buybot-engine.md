# Buybot Engine (overview)

The buybot engine renders an AI-generated art card every time a project receives a qualifying buy. The production version (not in this repo) ships nine "scenes": `button_slam`, `power_up`, `meteor_strike`, `gold_rush`, `rally_cry`, `titan_rise`, `money_reign`, `rocket_launch`, `supercar`.

## Public stub

`bot/config/buybot-scenes/buybot-scene-library.js` exposes:

- `listScenes()` — returns the scene name list (safe in demo)
- `getScene(id)`, `getRandomScene()`, `assemblePrompt(...)` — throw the public-demo error

## Production design (described, not shipped)

Each scene is a structured prompt template combining:

1. **Tier-aware visual stems** — free/standard/premium pull different complexity tiers
2. **Token metadata injection** — ticker, theme, mascot reference
3. **Buy-size scene gates** — bigger buys unlock dramatic scenes (e.g. `meteor_strike`)
4. **Dynamic text pools** — captioning lines drawn from category pools

The assembled prompt feeds Gemini (image) or the configured provider, with a watermark+composite pass via `bot/services/art-engine.js`.

## Where it integrates

- `bot/commands/buybot-art.js` — manual user triggers
- `bot/services/buy-alerts.js` — webhook-driven automatic posting
- `bot/services/demo-cards.js` — demo bot rendering
