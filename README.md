# Katapult Protocol

AI-powered Telegram bot for crypto token communities. Five tools in one: real-time buy alerts with AI-generated art, raid coordination, community voting, multichain health scoring, and an NFT collection generator.

Built for Solana. Live on seven chains: Solana, Base, Ethereum, BSC, Polygon, Arbitrum, SUI.

**Live product:** https://t.me/KatapultLaunchBot
**Website:** https://usekaplex.com

## What's in this repo

This is a **public demo** of the Katapult architecture. It includes the full system design, multichain adapter pattern, command/service layer, and database schema. It does NOT include:

- Production prompt libraries (buybot scenes, raid themes, art-engine templates)
- The 3,840-atom NFT v3 trait library
- n8n workflow exports
- Operational handoff documents

These are excluded as proprietary content. The architecture they plug into is fully shown.

## Architecture

See [docs/architecture.md](docs/architecture.md) for the full breakdown.

Highlights:
- **Multichain Chain Registry / Adapter pattern** — `bot/lib/chains/` shows how Katapult abstracts seven different chains behind one interface.
- **Subscription-tier feature gating** — free/standard/premium tiers with per-feature gates.
- **Health scoring** — `bot/services/scoring.js` is the public formula. Liquidity, mint authority, holder distribution, contract risk.
- **Webhook-driven buy detection** — `api/helius/webhook.js` for Solana, EVM equivalents in `bot/lib/chains/`.

## Setup

1. Copy `.env.example` to `.env` and fill in your own values
2. `npm install`
3. `node bot/index.js`

The bot will start but several features will throw "not included in public demo" errors when invoked — that's the stub boundary protecting proprietary content.

## License

MIT — see [LICENSE](LICENSE).

This repo represents architecture, not a production-ready fork. Production assets, prompt libraries, and operational tooling are not included.
