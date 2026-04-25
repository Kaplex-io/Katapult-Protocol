# Katapult Architecture

This document describes the high-level architecture of the Katapult bot and the boundary between public demo code and proprietary content.

## Overview

Katapult is a Node.js Telegram bot backed by Supabase (Postgres + storage), with chain-specific adapters for seven blockchains. Five major product surfaces share one process:

1. **Buy alerts** — webhook-driven detection of token buys, AI-generated art cards posted to project chats.
2. **Raids** — coordinated X/Twitter engagement campaigns with stage-based theme art.
3. **Voting / leaderboard** — community curation of new launches.
4. **Health scoring** — multichain liquidity / authority / holder analysis.
5. **NFT collection generator** — v3 atom-engine trait composition.

## Layers

```
api/                  HTTP entry points (Helius webhook, EVM webhooks, gate verify)
bot/index.js          Main process: Telegram polling, Express webhooks, cron schedulers
bot/adapters/         Platform adapters (Telegram today; Discord stub planned)
bot/commands/         User-facing /commands and callback handlers
bot/services/         Domain services (buy-alerts, raid-engine, scoring, etc.)
bot/lib/              Shared utilities: chain adapters, supabase client, guards, subs
bot/config/           Static configuration (tier limits, theme metadata)
migrations/           Numbered Postgres migrations
```

## Multichain Chain Registry

`bot/lib/chains/index.js` is the registry. Each chain implements the same interface:

- `validateAddress(addr)`
- `fetchMetadata(addr)`
- `fetchLiquidity(addr)`
- `fetchHolders(addr)`
- `registerWebhook(addr, opts)`
- `parseWebhookPayload(body)`

Chains: `solana`, `ethereum`, `base`, `bsc`, `polygon`, `arbitrum`, `sui`.

The `detect.js` helper auto-classifies an address by format (Solana base58 vs EVM hex vs SUI 0x-prefixed long-form).

## Subscription tier gating

`bot/lib/subscription.js` resolves the active tier for a project (free, standard, premium). `bot/config/tier-limits.js` declares per-feature caps. Commands and services consult these before running expensive operations.

## What's stubbed in this public repo

The following modules are stubs that throw `[katapult-public] ... not included in public demo` when their generation methods are invoked. Boot-time / health-check methods are safe no-ops so the bot can start.

- `bot/config/buybot-scenes/buybot-scene-library.js` — see [buybot-engine.md](buybot-engine.md)
- `bot/config/raid-themes/index.js` — see [raid-engine.md](raid-engine.md)
- `bot/config/templates.js` — inline message template pool
- `bot/config/scenes/index.js` — welcome / scene pools
- `bot/lib/art-engine/*` — see [art-engine.md](art-engine.md)
- `bot/services/art-engine.js` — see [art-engine.md](art-engine.md)
- `bot/services/video-combo-engine.js` — video variant picker

## Health scoring

`bot/services/scoring.js` is the public formula. Inputs: liquidity USD, mint authority status, top-holder concentration, contract risk flags. Output: 0-100 score with traffic-light bands.

## Webhook flow (Solana example)

1. Helius dispatches a buy event to `/api/helius/webhook` (legacy) or `/api/webhooks/buy?chain=solana`.
2. `api/webhooks/buy.js` validates the signature header against `HELIUS_WEBHOOK_SECRET`.
3. The handler enqueues a row in `pending_buys` and acks 200.
4. `bot/services/buy-alerts.js`'s poller picks it up, looks up the project, runs `art-engine.compositeCard()` (stub in public demo), and posts to the project's chat.
