# Raid Engine (overview)

The raid engine coordinates X/Twitter engagement campaigns. A project owner starts a raid, members complete actions (likes, replies, reposts), and the bot tracks progress against goals using the TwitterAPI.io provider.

## Themes (production)

Six themes ship in production: `war_room`, `cyber_ops`, `street_takeover`, `the_trenches`, `viking_raid`, `x_hq_takeover`. Each has tier-gated availability and stage-specific art prompts.

## Stages

Every active raid passes through five stages: `early`, `building`, `surging`, `peak`, `closing`. The stage is computed from elapsed time and progress toward the action goal. Stage transitions trigger fresh CTA art.

## Public stub

`bot/config/raid-themes/index.js` exposes:

- `STAGE_LABELS` — readable labels for each stage (real data, used by render code)
- `listThemes()` — name list
- All other methods (`getTheme`, `getThemePrompts`, `getRaidStage`, `getCtaCard`, `getCtaSlots`, `getAvailableThemes`, `canUseRaidTheme`, `loadThemePrompts`) throw the public-demo error.

## Where it integrates

- `bot/commands/raid.js`, `raid-art.js` — start/stop, manual art
- `bot/services/raid-engine.js` — state machine + verification poller
- `bot/services/raid-wizard.js` — setup flow
- `bot/services/raid-verifier.js` — TwitterAPI.io action confirmation
- `bot/services/raid-card.js`, `raid-closing-card.js`, `raid-card-compositor.js` — render layer
