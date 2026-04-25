# NFT System (overview)

The NFT v3 engine generates collection art by composing pieces from a curated library of "atoms" — small, weighted prompt fragments that describe a single trait. A piece is the union of one atom from each enabled category, validated against capability and conflict rules, then rendered as a single Gemini image with the user's uploaded mascot as the identity anchor.

## Library shape

Production ships **3,840 atoms** organized into **96 buckets** along three axes:

- **12 categories** — `headwear`, `eyewear`, `mouth_object`, `neckwear`, `torso_overlay`, `held_object`, `skin_effect`, `background_scene`, `background_minimal`, `atmospheric_effect`, `border_frame`, `texture_overlay`
- **4 tiers** — `common`, `uncommon`, `rare`, `legendary`
- **2 chaos states** — `is_chaos: false` (stable, on-brand traits) and `is_chaos: true` (surreal/hero atoms only sampled when chaos is enabled)

Each atom carries a `fragment` (prompt text), `weight` (sampling probability inside its bucket), `body_parts` (occupation map), `requires` (capability gates from the logo scanner), `conflicts_with`, and an `overrides_character_lock` flag for chaos atoms that intentionally redraw the mascot.

## Wizard flow

1. User uploads a mascot logo. A Haiku-backed scanner classifies the image and returns a `capabilities` object (`has_face`, `has_visible_hands`, `occupied_categories`, `available_trait_slots`, …).
2. The wizard pre-fills enabled categories from `available_trait_slots` and lets the user toggle further. They pick collection size, background style, rarity preset, and chaos on/off.
3. A worker creates one slot per piece, then for each slot samples atoms by rolling a tier-rarity matrix and drawing one atom per enabled category from the matching bucket.
4. `validateAtom` checks each candidate against the running occupation map and capability requires. Up to 20 retries before the slot moves on.
5. `buildPromptForPiece` assembles the final Gemini prompt from a character-lock preamble, the theme prefix, the sorted atom fragments, the theme suffix, and a final reminder. The image is generated multimodally with the mascot attached as a reference part.

## Public stub

Everything that loads atom rows or theme content from the library is stubbed: the safe code paths (`bot/services/nft-trait-engine.js`, `bot/services/nft-generation-worker.js`, `bot/commands/nft.js`) are shipped, but the proprietary atom seeds (`scripts/nft-v3-atoms-*.js`) and theme prompt content are not.

**Production atoms not included.** When the wizard runs without the seeded `nft_atoms` table, validation will silently skip empty buckets and the worker will return early — see the stub error pattern in [art-engine.md](art-engine.md).
