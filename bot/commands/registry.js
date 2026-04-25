/**
 * Command Registry — Katapult Protocol
 *
 * Single source of truth for all commands, subcommands, action patterns,
 * and autocomplete bindings. Consumed by platform adapters (Telegram,
 * Discord) to register commands and route interactions.
 *
 * Design principles:
 *   1. DATA, NOT LOGIC — plain objects and arrays, no handlers imported
 *   2. PLATFORMS ARE AN ARRAY FIELD — parked features are telegram-only
 *   3. STRUCTURED, NOT STRINGY — typed options, declared payload shapes
 *   4. INTENT-SHAPED METADATA — category, visibility, scope on every entry
 *   5. CONVENTIONS OVER CONFIGURATION — existing separator conventions preserved
 *   6. DISCORD v1 FEATURES DECLARED — autocomplete bindings declared, not implemented
 *
 * Sources:
 *   - DISCORD-PORT-AUDIT.md Sections 4 + 9
 *   - DISCORD-STRATEGIC-AUDIT.md Parts 1-3
 */

// ─── Type Definitions ────────────────────────────────────────────────

/**
 * @typedef {'core' | 'monetization' | 'engagement' | 'admin' | 'info' | 'utility'} CommandCategory
 */

/**
 * @typedef {'public' | 'admin-only' | 'verified-only' | 'owner-only'} CommandVisibility
 */

/**
 * @typedef {'guild' | 'dm' | 'both'} CommandScope
 */

/**
 * @typedef {'string' | 'integer' | 'number' | 'boolean' | 'user' | 'channel' | 'role' | 'subcommand' | 'subcommand-group'} CommandOptionType
 */

/**
 * @typedef {Object} CommandOption
 * @property {string} name
 * @property {CommandOptionType} type
 * @property {string} description
 * @property {boolean} [required]
 * @property {boolean} [autocomplete]
 * @property {Array<{name: string, value: string}>} [choices]
 * @property {number} [minValue]
 * @property {number} [maxValue]
 * @property {number} [minLength]
 * @property {number} [maxLength]
 */

/**
 * @typedef {Object} CommandDefinition
 * @property {string} name
 * @property {string} description
 * @property {CommandCategory} category
 * @property {CommandVisibility} visibility
 * @property {CommandScope} scope
 * @property {string[]} platforms
 * @property {CommandOption[]} [options]
 * @property {string[]} [subcommands] - references into subcommands array by name
 * @property {string} handlerPath
 * @property {string[]} [aliases]
 * @property {string} [notes]
 */

/**
 * @typedef {Object} SubcommandDefinition
 * @property {string} parentCommand
 * @property {string} name
 * @property {string} description
 * @property {string|null} [group] - subcommand-group name for Discord nesting (null = top-level)
 * @property {CommandOption[]} [options]
 * @property {string} handlerPath
 */

/**
 * @typedef {Object} ActionPatternDefinition
 * @property {string} prefix
 * @property {string} separator
 * @property {string[]} payloadFields
 * @property {string} handlerPath
 * @property {string[]} platforms
 * @property {string} description
 */

/**
 * @typedef {Object} AutocompleteDeclaration
 * @property {string} commandName
 * @property {string} parameterName
 * @property {string} resolverPath
 * @property {string} description
 */

/**
 * @typedef {Object} CategoryMeta
 * @property {string} id
 * @property {string} label
 * @property {string} description
 * @property {string} [icon]
 * @property {number} displayOrder
 */

// ─── Command Registry ────────────────────────────────────────────────

/** @type {CommandDefinition[]} */
const commands = [
  // ── Core ──────────────────────────────────────────────────────────

  {
    name: 'submit',
    description: 'Submit a new token listing to Katapult',
    category: 'core',
    visibility: 'public',
    scope: 'both', // ADAPTS: Discord uses modals instead of 15-step DM wizard
    platforms: ['telegram', 'discord'],
    options: [
      // TODO: review with Claude — on Telegram, submit takes no options
      // (it's a multi-step DM wizard). On Discord, 'contract' could be a
      // slash command param or the first modal field. This option is
      // declared for Discord's slash command schema; Telegram ignores it.
      { name: 'contract', type: 'string', description: 'Token contract address', required: false }
    ],
    handlerPath: 'bot/commands/submit.js#handleSubmit',
  },

  {
    name: 'buybot',
    description: 'Configure buy alert settings for this group',
    category: 'core',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    // Buybot subcommands grouped into config/media on Discord for
    // cleaner picker UX. Telegram adapter flattens to positional args
    // (/buybot on works same as before). 10 subcommands organized as:
    // setup (top), config/{on,off,status,threshold,reset},
    // media/{art,pool,upload,video}.
    subcommands: ['setup', 'on', 'off', 'status', 'threshold', 'reset', 'art', 'pool', 'upload', 'video'],
    handlerPath: 'bot/commands/buybot.js#handleBuybot',
    notes: 'Telegram: arg-based dispatch. Discord: native subcommand groups (config/media).',
  },

  {
    name: 'vote',
    description: 'Vote for a listed token',
    category: 'core',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    options: [
      { name: 'token', type: 'string', description: 'Token ticker to vote for', required: false, autocomplete: true }
    ],
    handlerPath: 'bot/commands/vote.js#handleVote',
  },

  {
    name: 'art',
    description: 'Generate an art card for a token',
    category: 'core',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    options: [
      { name: 'token', type: 'string', description: 'Token ticker', required: false, autocomplete: true }
    ],
    handlerPath: 'bot/commands/art.js#handleArt',
    notes: 'Discord: autocomplete replaces category->theme->text 3-click flow',
  },

  {
    name: 'score',
    description: 'View health score for a token',
    category: 'core',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    options: [
      { name: 'token', type: 'string', description: 'Token ticker or contract address', required: false, autocomplete: true }
    ],
    handlerPath: 'bot/commands/score.js#handleScore',
  },

  {
    name: 'video',
    description: 'Generate a video for a token',
    category: 'core',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    options: [
      { name: 'mode', type: 'string', description: 'Generation mode', required: false, choices: [
        { name: 'Quick Generate', value: 'quick' },
        { name: 'Studio Mode', value: 'studio' },
      ]}
    ],
    handlerPath: 'bot/commands/video.js#handleVideo',
  },

  {
    // TODO: review with Claude — /logo is in bot/commands/logo.js but
    // logo upload during /submit is handled in bot/commands/submit.js.
    // These are separate flows that both touch logos. Category 'core'
    // may be better as 'utility' since /logo is a secondary command.
    name: 'logo',
    description: 'View or upload a token logo',
    category: 'core',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    options: [
      { name: 'token', type: 'string', description: 'Token ticker', required: false },
      { name: 'action', type: 'string', description: 'Action to perform', required: false, choices: [
        { name: 'Upload custom logo', value: 'upload' },
      ]}
    ],
    handlerPath: 'bot/commands/logo.js#handleLogo',
  },

  // Parked: NFT collection system — mid-build, Discord has mature NFT tooling,
  // pinned dashboard pattern doesn't fit Discord rate limits (Strategic Audit Part 2)
  {
    name: 'nft',
    description: 'NFT collection generator and events',
    category: 'core',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram'],
    subcommands: ['collection', 'event', 'create', 'browse', 'gallery', 'results'],
    handlerPath: 'bot/commands/nft.js#handleNft',
  },

  // Parked: Token gating — Discord has Collab.Land / Guild.xyz (Strategic Audit Part 2)
  {
    name: 'gate',
    description: 'Configure token gating for this group',
    category: 'core',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram'],
    options: [
      { name: 'action', type: 'string', description: 'Gate action', required: false, choices: [
        { name: 'Setup wizard', value: 'setup' },
        { name: 'Enable gating', value: 'on' },
        { name: 'Disable gating', value: 'off' },
        { name: 'Show stats', value: 'stats' },
      ]}
    ],
    // TODO: review with Claude — handleGate doesn't exist as a single
    // export. gate.js exports handleGateSetup, handleGateToggle,
    // handleGateStats separately. Phase 1 needs a dispatcher or
    // individual routing.
    handlerPath: 'bot/commands/gate.js#handleGateSetup',
  },

  // Parked: Part of gate flow
  {
    name: 'verify',
    description: 'Verify token holdings for gated access',
    category: 'core',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram'],
    handlerPath: 'bot/commands/gate.js#handleVerify',
  },

  // Parked: Part of gate flow
  {
    name: 'reverify',
    description: 'Re-verify token holdings',
    category: 'core',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram'],
    handlerPath: 'bot/commands/gate.js#handleReverify',
  },

  // /threshold sets the heart/fire threshold for art card pool curation
  // (how many hearts an art card needs to enter the vote pool). Handler
  // is in hearts.js. Phase 0B misclassified it as gate-related, Rev 1
  // mischaracterized it as buybot-related — it's actually art curation.
  // TODO: review with Claude — visibility says 'admin-only' but code
  // checks token owner OR bot admin, not group admin. Different model.
  {
    name: 'threshold',
    description: 'Set the heart threshold for art card pool curation',
    category: 'engagement',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    options: [
      { name: 'ticker', type: 'string', description: 'Token ticker', required: false },
      { name: 'count', type: 'integer', description: 'Number of hearts required', required: false }
    ],
    handlerPath: 'bot/commands/hearts.js#handleThreshold',
  },

  // ── Monetization ──────────────────────────────────────────────────

  {
    name: 'upgrade',
    description: 'Upgrade group subscription tier',
    category: 'monetization',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/commands/upgrade.js#handleUpgrade',
  },

  {
    name: 'premium',
    description: 'Subscribe to Katapult Premium (personal)',
    category: 'monetization',
    visibility: 'public',
    scope: 'dm',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/commands/premium.js#handlePremium',
  },

  {
    name: 'boost',
    description: 'Boost a token for trending visibility',
    category: 'monetization',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    options: [
      { name: 'token', type: 'string', description: 'Token ticker to boost', required: false, autocomplete: true },
      { name: 'tx_hash', type: 'string', description: 'SOL transaction hash for verification', required: false }
    ],
    handlerPath: 'bot/commands/boost.js#handleBoost',
  },

  {
    name: 'promote',
    description: 'Purchase a promotional slot',
    category: 'monetization',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    options: [
      { name: 'token', type: 'string', description: 'Token ticker to promote', required: false }
    ],
    handlerPath: 'bot/commands/promote.js#handlePromote',
  },

  {
    // /subscribe is a legacy alias for /upgrade and /premium.
    // Kept on Telegram for existing user muscle memory. Discord
    // users learn /upgrade (group subs) and /premium (user subs)
    // directly.
    name: 'subscribe',
    description: 'Subscribe to a group plan',
    category: 'monetization',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram'],
    handlerPath: 'bot/commands/upgrade.js#handleUpgrade',
    aliases: ['upgrade'],
    notes: 'Legacy alias for /upgrade — telegram-only',
  },

  // ── Engagement ────────────────────────────────────────────────────

  {
    name: 'leaderboard',
    description: 'View voting leaderboard',
    category: 'engagement',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/commands/leaderboard.js#handleLeaderboard',
  },

  {
    // TODO: review with Claude — /voters handler is inline in
    // bot/index.js (no named export). leaderboard.js only exports
    // handleLeaderboard. Phase 1 should extract this.
    name: 'voters',
    description: 'View voter leaderboard for a token',
    category: 'engagement',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    options: [
      { name: 'token', type: 'string', description: 'Token ticker', required: false }
    ],
    handlerPath: 'bot/index.js#handleVoters',
  },

  {
    name: 'raid',
    description: 'Manage X/Twitter raids',
    category: 'engagement',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    subcommands: ['start', 'end', 'stats', 'leaderboard', 'streak', 'art'],
    handlerPath: 'bot/commands/raid.js#handleRaid',
  },

  {
    name: 'spotlight',
    description: 'Monitor X follower growth with AI art alerts',
    category: 'engagement',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    subcommands: ['on', 'off', 'threshold', 'status'],
    handlerPath: 'bot/commands/spotlight.js#handleSpotlight',
  },

  {
    // /raffle is a subcommand group on Discord (create/draw/view).
    // Telegram parses the same semantic actions from freeform args
    // (/raffle TICKER create HOURS PRIZE). Same handler routes both.
    name: 'raffle',
    description: 'Create or manage a raffle',
    category: 'engagement',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    subcommands: ['create', 'draw', 'view'],
    handlerPath: 'bot/commands/raffle.js#handleRaffle',
  },

  {
    // TODO: review with Claude — /badges handler is inline in
    // bot/index.js (not a separate file). Handler path is a guess;
    // the actual code is an inline block within the onText handler,
    // not a named exported function.
    name: 'badges',
    description: 'View your achievement badges',
    category: 'engagement',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/index.js#handleBadges',
  },

  // ── Admin ─────────────────────────────────────────────────────────

  {
    name: 'add',
    description: 'Register this group with Katapult',
    category: 'admin',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/index.js#handleAdd',
    notes: 'Discord: replaced by /katapult setup flow on GuildCreate',
  },

  {
    name: 'remove',
    description: 'Remove a token listing from this group',
    category: 'admin',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    options: [
      { name: 'token', type: 'string', description: 'Token ticker to remove', required: false }
    ],
    handlerPath: 'bot/commands/remove.js#handleRemove',
  },

  {
    name: 'addlast',
    description: 'Re-add the most recently removed token',
    category: 'admin',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/commands/addlast.js#handleAddLast',
  },

  {
    // /buyart is a community submission command for active buy-art
    // events. NOT an alias for /buybot art (which is admin-only art
    // generation). Separate handler (art-events.js#handleBuyArt),
    // separate purpose (community voting vs admin art gen).
    name: 'buyart',
    description: 'Submit art to an active community buy-art event',
    category: 'engagement',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/commands/art-events.js#handleBuyArt',
  },

  // ── Info ───────────────────────────────────────────────────────────

  {
    name: 'katapult',
    description: 'Katapult info, setup, and feature overview',
    category: 'info',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    subcommands: ['info', 'setup'],
    handlerPath: 'bot/commands/katapult-info.js#handleKatapult',
    notes: 'Discord: /katapult setup replaces the auto-trigger on bot-added',
  },

  {
    name: 'help',
    description: 'Show available commands',
    category: 'info',
    visibility: 'public',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/commands/katapult-info.js#handleHelp',
    aliases: ['commands'],
  },

  {
    // /news toggles the daily brief in a group. Admin-only
    // configuration, so category is 'admin' (not 'info').
    // Handler is in bot/services/daily-brief.js (service file).
    name: 'news',
    description: 'Toggle daily brief for this group',
    category: 'admin',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    options: [
      { name: 'action', type: 'string', description: 'on, off, or status', required: false, choices: [
        { name: 'Enable', value: 'on' },
        { name: 'Disable', value: 'off' },
      ]}
    ],
    handlerPath: 'bot/services/daily-brief.js#handleNewsToggle',
  },

  // ── Utility ───────────────────────────────────────────────────────

  {
    name: 'start',
    description: 'Start the bot and see the welcome message',
    category: 'utility',
    visibility: 'public',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/commands/start.js#handleStart',
  },

  {
    name: 'my',
    description: 'View your personal Katapult dashboard',
    category: 'utility',
    visibility: 'public',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/commands/my.js#handleMy',
  },

  {
    name: 'stats',
    description: 'View token statistics for this group',
    category: 'utility',
    visibility: 'public',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    options: [
      { name: 'token', type: 'string', description: 'Token ticker', required: false }
    ],
    handlerPath: 'bot/commands/stats.js#handleStats',
  },

  {
    name: 'mystatus',
    description: 'View your personal subscription status',
    category: 'utility',
    visibility: 'public',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/commands/status.js#handleMyStatus',
  },

  {
    name: 'groupstatus',
    description: 'View this group\'s subscription status',
    category: 'utility',
    visibility: 'admin-only',
    scope: 'guild',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/commands/status.js#handleGroupStatus',
  },

  // ── Owner-only admin commands ──────────────────────────────────────
  // Admin commands are owner-only (gated on a single identity across
  // platforms). Phase 1 refactor replaces the hardcoded Telegram user
  // ID check (<OWNER_USER_ID>) with a platform-agnostic owner check that
  // reads owner identity per platform from environment config.

  {
    name: 'admin_batch',
    description: 'Trigger batch art generation for all listings',
    category: 'admin',
    visibility: 'owner-only',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/index.js#handleAdminBatch',
    // TODO: review with Claude — scope was 'dm' but these could be run
    // in Katapult HQ guild channels too. Changed to 'both'.
  },

  {
    name: 'admin_rescan',
    description: 'Rescan all token health scores',
    category: 'admin',
    visibility: 'owner-only',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/index.js#handleAdminRescan',
  },

  {
    name: 'admin_channelid',
    description: 'Show the current chat ID',
    category: 'admin',
    visibility: 'owner-only',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/index.js#handleAdminChannelId',
  },

  {
    name: 'admin_milestones',
    description: 'Trigger milestone checks for all listings',
    category: 'admin',
    visibility: 'owner-only',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/index.js#handleAdminMilestones',
  },

  {
    name: 'admin_cleanup',
    description: 'Clean up stale data',
    category: 'admin',
    visibility: 'owner-only',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/index.js#handleAdminCleanup',
  },

  {
    name: 'forcedaily',
    description: 'Force-trigger the daily leaderboard post',
    category: 'admin',
    visibility: 'owner-only',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/index.js#handleForcedaily',
  },

  {
    name: 'admin_brief',
    description: 'Force-trigger the daily brief',
    category: 'admin',
    visibility: 'owner-only',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/index.js#handleAdminBrief',
  },

  {
    name: 'admin_pulse',
    description: 'Force-trigger the weekly pulse',
    category: 'admin',
    visibility: 'owner-only',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/index.js#handleAdminPulse',
  },

  {
    name: 'admin_sub',
    description: 'Manage subscriptions manually',
    category: 'admin',
    visibility: 'owner-only',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    options: [
      { name: 'action', type: 'string', description: 'Subscription admin action', required: false }
    ],
    handlerPath: 'bot/index.js#handleAdminSub',
  },

  {
    name: 'forcetrending',
    description: 'Force-trigger the trending channel post',
    category: 'admin',
    visibility: 'owner-only',
    scope: 'both',
    platforms: ['telegram', 'discord'],
    handlerPath: 'bot/index.js#handleForcetrending',
  },
];


// ─── Subcommand Registry ─────────────────────────────────────────────
//
// On Telegram, subcommands are parsed from the first argument:
//   /buybot setup  →  handler receives 'setup' as args[0]
//
// On Discord, subcommands register as native subcommand options:
//   /buybot setup  →  interaction.options.getSubcommand() === 'setup'
//
// The registry declares the structure; adapters handle translation.

/** @type {SubcommandDefinition[]} */
const subcommands = [
  // ── /buybot subcommands ───────────────────────────────────────────
  // Discord groups: setup (top-level), config/{on,off,status,threshold,reset},
  // media/{art,pool,upload,video}. Telegram flattens to /buybot <arg>.

  {
    parentCommand: 'buybot',
    name: 'setup',
    group: null,
    description: 'Launch the full buybot setup wizard',
    handlerPath: 'bot/commands/buybot.js#handleBuybotSetup',
  },
  {
    parentCommand: 'buybot',
    name: 'on',
    group: 'config',
    description: 'Enable buy alerts',
    handlerPath: 'bot/commands/buybot.js#handleBuybotOn',
  },
  {
    parentCommand: 'buybot',
    name: 'off',
    group: 'config',
    description: 'Disable buy alerts',
    handlerPath: 'bot/commands/buybot.js#handleBuybotOff',
  },
  {
    parentCommand: 'buybot',
    name: 'status',
    group: 'config',
    description: 'Show current buybot configuration',
    handlerPath: 'bot/commands/buybot.js#handleBuybotStatus',
  },
  {
    parentCommand: 'buybot',
    name: 'threshold',
    group: 'config',
    description: 'Set custom buy threshold',
    handlerPath: 'bot/commands/buybot.js#handleBuybotThreshold',
  },
  {
    parentCommand: 'buybot',
    name: 'reset',
    group: 'config',
    description: 'Reset art and config to defaults',
    handlerPath: 'bot/commands/buybot.js#handleBuybotReset',
  },
  {
    parentCommand: 'buybot',
    name: 'art',
    group: 'media',
    description: 'Launch the buy alert art wizard (generates in DM)',
    handlerPath: 'bot/commands/buybot-art.js#handleBuybotArt',
  },
  {
    parentCommand: 'buybot',
    name: 'pool',
    group: 'media',
    description: 'Browse and manage the buy alert art pool',
    handlerPath: 'bot/commands/buybot-pool.js#handleBuybotPool',
  },
  {
    parentCommand: 'buybot',
    name: 'upload',
    group: 'media',
    description: 'Upload custom art for a specific tier',
    options: [
      { name: 'tier', type: 'string', description: 'Tier to upload for (T1-T4)', required: false, choices: [
        { name: 'Tier 1', value: 'T1' },
        { name: 'Tier 2', value: 'T2' },
        { name: 'Tier 3', value: 'T3' },
        { name: 'Tier 4', value: 'T4' },
      ]}
    ],
    handlerPath: 'bot/commands/buybot-upload.js#handleBuybotUpload',
  },
  {
    parentCommand: 'buybot',
    name: 'video',
    group: 'media',
    description: 'Configure video buy alerts',
    handlerPath: 'bot/commands/buybot.js#handleBuybotVideo',
  },

  // ── /raid subcommands ─────────────────────────────────────────────

  {
    parentCommand: 'raid',
    name: 'start',
    description: 'Start a new X/Twitter raid',
    options: [
      { name: 'url', type: 'string', description: 'Tweet URL to raid', required: true }
    ],
    handlerPath: 'bot/commands/raid.js#handleRaidStart',
  },
  {
    parentCommand: 'raid',
    name: 'end',
    description: 'End the active raid',
    handlerPath: 'bot/commands/raid.js#handleRaidEnd',
  },
  {
    parentCommand: 'raid',
    name: 'stats',
    description: 'Show raid statistics',
    handlerPath: 'bot/commands/raid.js#handleRaidStats',
  },
  {
    parentCommand: 'raid',
    name: 'leaderboard',
    description: 'Show raid XP leaderboard',
    handlerPath: 'bot/commands/raid.js#handleRaidLeaderboard',
  },
  {
    parentCommand: 'raid',
    name: 'streak',
    description: 'Show raid streak info',
    handlerPath: 'bot/commands/raid.js#handleRaidStreak',
  },
  {
    parentCommand: 'raid',
    name: 'art',
    description: 'Manage raid art pool',
    handlerPath: 'bot/commands/raid-art.js#handleRaidArt',
  },

  // ── /spotlight subcommands ────────────────────────────────────────

  {
    parentCommand: 'spotlight',
    name: 'on',
    description: 'Enable Spotlight X follower monitoring',
    handlerPath: 'bot/commands/spotlight.js#handleSpotlightOn',
  },
  {
    parentCommand: 'spotlight',
    name: 'off',
    description: 'Disable Spotlight',
    handlerPath: 'bot/commands/spotlight.js#handleSpotlightOff',
  },
  {
    parentCommand: 'spotlight',
    name: 'threshold',
    description: 'Set minimum follower count for art alerts',
    options: [
      { name: 'count', type: 'integer', description: 'Minimum follower count (min 100)', required: true, minValue: 100 }
    ],
    handlerPath: 'bot/commands/spotlight.js#handleSpotlightThreshold',
  },
  {
    parentCommand: 'spotlight',
    name: 'status',
    description: 'Show current Spotlight configuration',
    handlerPath: 'bot/commands/spotlight.js#handleSpotlightStatus',
  },

  // ── /raffle subcommands ────────────────────────────────────────────
  // Telegram: /raffle TICKER create HOURS PRIZE. Discord: /raffle create.
  // Ticker is a required param on both; Telegram takes it as first arg.

  {
    parentCommand: 'raffle',
    name: 'create',
    group: null,
    description: 'Create a new raffle',
    options: [
      { name: 'ticker', type: 'string', description: 'Token ticker', required: true },
      { name: 'hours', type: 'integer', description: 'Duration in hours (1-168)', required: true, minValue: 1, maxValue: 168 },
      { name: 'prize', type: 'string', description: 'Prize description', required: true }
    ],
    handlerPath: 'bot/commands/raffle.js#handleRaffle',
  },
  {
    parentCommand: 'raffle',
    name: 'draw',
    group: null,
    description: 'Manually draw the raffle winner',
    options: [
      { name: 'ticker', type: 'string', description: 'Token ticker', required: true }
    ],
    handlerPath: 'bot/commands/raffle.js#handleRaffle',
  },
  {
    parentCommand: 'raffle',
    name: 'view',
    group: null,
    description: 'View the active raffle for a token',
    options: [
      { name: 'ticker', type: 'string', description: 'Token ticker', required: true }
    ],
    handlerPath: 'bot/commands/raffle.js#handleRaffle',
  },

  // ── /katapult subcommands ─────────────────────────────────────────

  {
    parentCommand: 'katapult',
    name: 'info',
    description: 'Show Katapult feature overview and pricing',
    handlerPath: 'bot/commands/katapult-info.js#handleKatapultInfoMenu',
  },
  {
    parentCommand: 'katapult',
    name: 'setup',
    description: 'Configure Katapult for this server',
    handlerPath: 'bot/commands/katapult-info.js#handleKatapultSetup',
    // ADAPTS: Discord-only flow replacing auto-trigger on bot-added
  },

  // ── /nft subcommands (telegram-only, parked) ──────────────────────

  {
    parentCommand: 'nft',
    name: 'collection',
    description: 'Start the NFT collection generator',
    handlerPath: 'bot/commands/nft.js#handleNftCollection',
  },
  {
    parentCommand: 'nft',
    name: 'event',
    description: 'Start a community NFT event',
    options: [
      { name: 'action', type: 'string', description: 'end or status', required: false }
    ],
    handlerPath: 'bot/commands/nft.js#handleNftEvent',
  },
  {
    parentCommand: 'nft',
    name: 'create',
    description: 'Submit an NFT piece during active event',
    handlerPath: 'bot/commands/nft.js#handleNftCreate',
  },
  {
    parentCommand: 'nft',
    name: 'browse',
    description: 'Browse generated collection',
    handlerPath: 'bot/commands/nft.js#handleNftBrowse',
  },
  {
    parentCommand: 'nft',
    name: 'gallery',
    description: 'Browse and heart event pieces',
    handlerPath: 'bot/commands/nft.js#handleNftGallery',
  },
  {
    parentCommand: 'nft',
    name: 'results',
    description: 'Download winning collection and metadata',
    handlerPath: 'bot/commands/nft.js#handleNftResults',
  },
];


// ─── Action Pattern Registry ─────────────────────────────────────────
//
// Documents every callback_data pattern from the monolithic router in
// bot/index.js. Each entry maps a prefix to its handler, payload shape,
// and platform availability. Patterns use either ':' or '_' as separator
// per existing convention.

/** @type {ActionPatternDefinition[]} */
const actionPatterns = [
  // ── Raid actions ──────────────────────────────────────────────────

  { prefix: 'raid_join:', separator: ':', payloadFields: ['raidId'],
    handlerPath: 'bot/services/raid-engine.js#handleRaidJoin',
    platforms: ['telegram', 'discord'], description: 'User joins an active raid' },

  { prefix: 'raid_edit:', separator: ':', payloadFields: ['raidId'],
    handlerPath: 'bot/services/raid-admin-dm.js#sendAdminControls',
    platforms: ['telegram', 'discord'], description: 'Admin edit button, sends DM controls' },

  // Verified: callback_data is radm_action:raidId[:extra...]. The prefix
  // uses '_' but the payload separator is ':'. radm_th: has 4 fields
  // (raidId:metric:delta). Declared as variable-length.
  { prefix: 'radm_', separator: ':', payloadFields: ['action', 'raidId', 'extra'],
    handlerPath: 'bot/services/raid-admin-dm.js#handleAdminDmCallback',
    platforms: ['telegram', 'discord'], description: 'Admin DM raid control callbacks' },

  { prefix: 'raid_start_new', separator: '_', payloadFields: [],
    handlerPath: 'bot/index.js#handleRaidStartNewToast',
    platforms: ['telegram', 'discord'], description: 'Toast: use /raid to start new' },

  { prefix: 'rart:', separator: ':', payloadFields: ['action', 'value'],
    handlerPath: 'bot/commands/raid-art.js#handleRaidArtCallback',
    platforms: ['telegram', 'discord'], description: 'Raid art pool management callbacks' },

  { prefix: 'rwiz:', separator: ':', payloadFields: ['action', 'value'],
    handlerPath: 'bot/services/raid-wizard.js#handleWizardCallback',
    platforms: ['telegram', 'discord'], description: 'Raid wizard callbacks' },

  // ── NFT actions (telegram-only, parked) ───────────────────────────

  { prefix: 'nft_col:', separator: ':', payloadFields: ['action', 'value'],
    handlerPath: 'bot/commands/nft.js#handleCollectionCallback',
    platforms: ['telegram'], description: 'NFT collection wizard callbacks (parked)' },

  { prefix: 'nft_browse:', separator: ':', payloadFields: ['action', 'value'],
    handlerPath: 'bot/commands/nft.js#handleBrowseCallback',
    platforms: ['telegram'], description: 'NFT browse callbacks (parked)' },

  { prefix: 'nft_evt:', separator: ':', payloadFields: ['action', 'value'],
    handlerPath: 'bot/commands/nft.js#handleEventCallback',
    platforms: ['telegram'], description: 'NFT event callbacks (parked)' },

  { prefix: 'nft_gal:', separator: ':', payloadFields: ['action'],
    handlerPath: 'bot/commands/nft.js#handleGalleryCallback',
    platforms: ['telegram'], description: 'NFT gallery callbacks (parked)' },

  { prefix: 'nft_heart:', separator: ':', payloadFields: ['pieceId'],
    handlerPath: 'bot/commands/nft.js#handleHeartCallback',
    platforms: ['telegram'], description: 'NFT heart callbacks (parked)' },

  // ── Leaderboard actions ───────────────────────────────────────────

  { prefix: 'leaderboard_today', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/leaderboard.js#handleLeaderboardToggle',
    platforms: ['telegram', 'discord'], description: 'Switch leaderboard to today view' },

  { prefix: 'lb_today', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/leaderboard.js#handleLeaderboardToggle',
    platforms: ['telegram', 'discord'], description: 'Switch leaderboard to today (alias)' },

  { prefix: 'leaderboard_alltime', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/leaderboard.js#handleLeaderboardToggle',
    platforms: ['telegram', 'discord'], description: 'Switch leaderboard to all-time view' },

  { prefix: 'lb_alltime', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/leaderboard.js#handleLeaderboardToggle',
    platforms: ['telegram', 'discord'], description: 'Switch leaderboard to all-time (alias)' },

  // ── Vote actions ──────────────────────────────────────────────────

  { prefix: 'vote_pick', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/vote.js#handleVotePickCallback',
    platforms: ['telegram', 'discord'], description: 'Open vote picker' },

  // TODO: review with Claude — vote_ handler is inline in bot/index.js
  // (lines ~1171-1237), not a named export. It also triggers badge checks,
  // streak updates, and takeover logic inline. Phase 1 should extract this.
  { prefix: 'vote_', separator: '_', payloadFields: ['listingId'],
    handlerPath: 'bot/index.js#handleVoteCast',
    platforms: ['telegram', 'discord'], description: 'Cast a vote for a listing' },

  // ── Boost actions ─────────────────────────────────────────────────

  { prefix: 'boost_pick', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/boost.js#handleBoostPickCallback',
    platforms: ['telegram', 'discord'], description: 'Open boost picker from leaderboard' },

  { prefix: 'boost_cancel', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/boost.js#handleBoostCallback',
    platforms: ['telegram', 'discord'], description: 'Cancel boost' },

  { prefix: 'boost_tier:', separator: ':', payloadFields: ['tier'],
    handlerPath: 'bot/commands/boost.js#handleBoostCallback',
    platforms: ['telegram', 'discord'], description: 'Select boost tier' },

  { prefix: 'boost_pick_tok:', separator: ':', payloadFields: ['ticker'],
    handlerPath: 'bot/commands/boost.js#handleBoostCallback',
    platforms: ['telegram', 'discord'], description: 'Select token to boost' },

  { prefix: 'boost_', separator: '_', payloadFields: ['listingId'],
    handlerPath: 'bot/commands/boost.js#handleBoostListingCallback',
    platforms: ['telegram', 'discord'], description: 'Boost from vote card' },

  // ── Boost subscription actions ────────────────────────────────────

  { prefix: 'boost:', separator: ':', payloadFields: ['data'],
    handlerPath: 'bot/commands/boost-sub.js#handleBoostCallback',
    platforms: ['telegram', 'discord'], description: 'Boost-sub payment flow' },

  // Verified: callback_data is boostverify:tier:chatId:timestamp
  { prefix: 'boostverify:', separator: ':', payloadFields: ['tier', 'chatId', 'timestamp'],
    handlerPath: 'bot/commands/boost-sub.js#handleBoostCallback',
    platforms: ['telegram', 'discord'], description: 'Boost-sub tx verification' },

  // ── Submit actions ────────────────────────────────────────────────

  { prefix: 'submit_start', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/submit.js#handleSubmitCallback',
    platforms: ['telegram', 'discord'], description: 'Start submit flow' },

  { prefix: 'submit_meta_confirm', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/submit.js#handleSubmitCallback',
    platforms: ['telegram', 'discord'], description: 'Confirm token metadata' },

  { prefix: 'submit_meta_edit', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/submit.js#handleSubmitCallback',
    platforms: ['telegram', 'discord'], description: 'Edit token metadata' },

  { prefix: 'submit_confirm', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/submit.js#handleSubmitCallback',
    platforms: ['telegram', 'discord'], description: 'Confirm final submission' },

  { prefix: 'submit_cancel', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/submit.js#handleSubmitCallback',
    platforms: ['telegram', 'discord'], description: 'Cancel submission' },

  // ── Score actions ─────────────────────────────────────────────────

  { prefix: 'score_', separator: '_', payloadFields: ['ticker'],
    handlerPath: 'bot/commands/score.js#handleScoreCallback',
    platforms: ['telegram', 'discord'], description: 'Score button from submit' },

  // ── Art actions ───────────────────────────────────────────────────

  { prefix: 'art_theme_locked:', separator: ':', payloadFields: ['tier'],
    handlerPath: 'bot/index.js#handleArtLockedToast',
    platforms: ['telegram', 'discord'], description: 'Locked theme toast' },

  { prefix: 'art_locked:', separator: ':', payloadFields: ['tier'],
    handlerPath: 'bot/index.js#handleArtLockedToast',
    platforms: ['telegram', 'discord'], description: 'Locked category toast' },

  { prefix: 'art_', separator: '_', payloadFields: ['ticker', 'templateKey'],
    handlerPath: 'bot/index.js#handleArtGenerate',
    platforms: ['telegram', 'discord'], description: 'Art template selection (rate-limited)' },

  { prefix: 'artmenu_', separator: '_', payloadFields: ['ticker'],
    handlerPath: 'bot/index.js#handleArtMenu',
    platforms: ['telegram', 'discord'], description: 'Art menu / style picker' },

  { prefix: 'artdbcat:', separator: ':', payloadFields: ['ticker', 'category'],
    handlerPath: 'bot/index.js#handleArtDbCategory',
    platforms: ['telegram', 'discord'], description: 'DB art category selection' },

  // TODO: review with Claude — arttext: has 4 payload fields inferred
  // from reading the callback_data format in the handler. The field names
  // 'slug', 'textChoice', 'shortToken' are inferred, not explicit in code.
  { prefix: 'arttext:', separator: ':', payloadFields: ['ticker', 'slug', 'textChoice', 'shortToken'],
    handlerPath: 'bot/index.js#handleArtText',
    platforms: ['telegram', 'discord'], description: 'Art text toggle' },

  { prefix: 'artdbtheme:', separator: ':', payloadFields: ['ticker', 'slug'],
    handlerPath: 'bot/index.js#handleArtDbTheme',
    platforms: ['telegram', 'discord'], description: 'DB art theme selection' },

  { prefix: 'artcat_', separator: '_', payloadFields: ['ticker', 'category'],
    handlerPath: 'bot/index.js#handleArtCategoryLegacy',
    platforms: ['telegram', 'discord'], description: 'Legacy art category selection' },

  { prefix: 'artrand_', separator: '_', payloadFields: ['ticker'],
    handlerPath: 'bot/index.js#handleArtRandom',
    platforms: ['telegram', 'discord'], description: 'Random art generation' },

  { prefix: 'dl_', separator: '_', payloadFields: ['promoCardId'],
    handlerPath: 'bot/index.js#handleArtDownload',
    platforms: ['telegram', 'discord'], description: 'Download raw art image' },

  // ── Art event actions ─────────────────────────────────────────────

  { prefix: 'artvote:', separator: ':', payloadFields: ['tier'],
    handlerPath: 'bot/commands/art-events.js#handleArtVoteCallback',
    platforms: ['telegram', 'discord'], description: 'Art event tier vote' },

  { prefix: 'artdl', separator: '', payloadFields: [],
    handlerPath: 'bot/commands/art-events.js#handleArtDownloadCallback',
    platforms: ['telegram', 'discord'], description: 'Art event download' },

  // Verified: callback_data is artreview:submissionId:action[:tier]
  { prefix: 'artreview:', separator: ':', payloadFields: ['submissionId', 'action'],
    handlerPath: 'bot/commands/art-events.js#handleArtReviewCallback',
    platforms: ['telegram', 'discord'], description: 'Art event admin review' },

  // ── Art manage actions ────────────────────────────────────────────

  { prefix: 'artmanage:', separator: ':', payloadFields: ['action', 'value'],
    handlerPath: 'bot/commands/art-manage.js#handleArtManageCallback',
    platforms: ['telegram', 'discord'], description: 'Art manage pool browser' },

  // ── Video actions ─────────────────────────────────────────────────

  { prefix: 'vid_', separator: '_', payloadFields: ['action'],
    handlerPath: 'bot/commands/video.js#handleVideoCallback',
    platforms: ['telegram', 'discord'], description: '/video command callbacks (scene, tier, animate, cancel)' },

  { prefix: 'vidpack:', separator: ':', payloadFields: ['packId'],
    handlerPath: 'bot/commands/video.js#handleVideoCallback',
    platforms: ['telegram', 'discord'], description: 'Video credit pack selection' },

  { prefix: 'vidpackverify:', separator: ':', payloadFields: ['txHash'],
    handlerPath: 'bot/commands/video.js#handleVideoCallback',
    platforms: ['telegram', 'discord'], description: 'Video credit pack tx verification' },

  // TODO: review with Claude — all 12 video alert wizard patterns
  // (vidoffer_ through stillnav_) are routed to a single dispatch block
  // in bot/index.js. The handler path 'handleVideoAlertWizard' is a
  // synthetic name — the actual code is inline in the callback_query
  // router. Phase 1 must extract these into a dedicated handler.
  { prefix: 'vidoffer_', separator: '_', payloadFields: ['action'],
    handlerPath: 'bot/index.js#handleVideoAlertWizard',
    platforms: ['telegram', 'discord'], description: 'Video alert offer callback' },

  { prefix: 'vidstill_', separator: '_', payloadFields: ['action'],
    handlerPath: 'bot/index.js#handleVideoAlertWizard',
    platforms: ['telegram', 'discord'], description: 'Video alert still callback' },

  { prefix: 'viddir_', separator: '_', payloadFields: ['action'],
    handlerPath: 'bot/index.js#handleVideoAlertWizard',
    platforms: ['telegram', 'discord'], description: 'Video direction callback (underscore)' },

  { prefix: 'viddir:', separator: ':', payloadFields: ['action'],
    handlerPath: 'bot/index.js#handleVideoAlertWizard',
    platforms: ['telegram', 'discord'], description: 'Video direction callback (colon)' },

  { prefix: 'vidconf_', separator: '_', payloadFields: ['action'],
    handlerPath: 'bot/index.js#handleVideoAlertWizard',
    platforms: ['telegram', 'discord'], description: 'Video confirm callback' },

  { prefix: 'vscene:', separator: ':', payloadFields: ['sceneId'],
    handlerPath: 'bot/index.js#handleVideoAlertWizard',
    platforms: ['telegram', 'discord'], description: 'Video scene selection' },

  { prefix: 'vcam:', separator: ':', payloadFields: ['motion'],
    handlerPath: 'bot/index.js#handleVideoAlertWizard',
    platforms: ['telegram', 'discord'], description: 'Video camera motion selection' },

  { prefix: 'vcam_custom:', separator: ':', payloadFields: ['motion'],
    handlerPath: 'bot/index.js#handleVideoAlertWizard',
    platforms: ['telegram', 'discord'], description: 'Video custom camera motion' },

  { prefix: 'vlock:', separator: ':', payloadFields: ['action'],
    handlerPath: 'bot/index.js#handleVideoAlertWizard',
    platforms: ['telegram', 'discord'], description: 'Video lock/premium gate' },

  { prefix: 'vidregen_buy_', separator: '_', payloadFields: ['action'],
    handlerPath: 'bot/index.js#handleVideoAlertWizard',
    platforms: ['telegram', 'discord'], description: 'Video regen purchase callback' },

  { prefix: 'vidnav_', separator: '_', payloadFields: ['direction'],
    handlerPath: 'bot/index.js#handleVideoAlertWizard',
    platforms: ['telegram', 'discord'], description: 'Video navigation' },

  { prefix: 'stillnav_', separator: '_', payloadFields: ['direction'],
    handlerPath: 'bot/index.js#handleVideoAlertWizard',
    platforms: ['telegram', 'discord'], description: 'Still image navigation' },

  // ── Demo actions (telegram-only: separate demo bot instance) ────────
  // The demo bot (bot/demo-bot/) runs as a separate Telegram bot process.
  // Not ported to Discord — Discord will have its own demo experience.

  { prefix: 'demo_', separator: '_', payloadFields: ['type', 'params'],
    handlerPath: 'bot/index.js#handleDemoCallback',
    platforms: ['telegram'], description: 'Demo card generation (n8n webhook)' },

  // ── Buybot wizard actions ─────────────────────────────────────────

  { prefix: 'bbwiz_', separator: '_', payloadFields: ['action', 'value'],
    handlerPath: 'bot/commands/buybot.js#handleBuybotWizardCallback',
    platforms: ['telegram', 'discord'], description: 'Buybot setup wizard callbacks' },

  // ── Heart actions ─────────────────────────────────────────────────

  { prefix: 'heart_', separator: '_', payloadFields: ['promoCardId'],
    handlerPath: 'bot/commands/hearts.js#handleHeartCallback',
    platforms: ['telegram', 'discord'], description: 'Heart button on promo cards' },

  // ── Remove actions ────────────────────────────────────────────────

  { prefix: 'remove_confirm_', separator: '_', payloadFields: ['listingId'],
    handlerPath: 'bot/commands/remove.js#handleRemoveConfirm',
    platforms: ['telegram', 'discord'], description: 'Confirm listing removal' },

  { prefix: 'remove_cancel', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/remove.js#handleRemoveCancel',
    platforms: ['telegram', 'discord'], description: 'Cancel listing removal' },

  // ── Buybot art wizard (wiz:) actions ──────────────────────────────

  { prefix: 'wiz:', separator: ':', payloadFields: ['action', 'value'],
    handlerPath: 'bot/commands/buybot-art.js#handleWizardCallback',
    platforms: ['telegram', 'discord'], description: 'Art wizard keep/skip/regen/done/goto' },

  { prefix: 'wiz_cancel', separator: '_', payloadFields: [],
    handlerPath: 'bot/commands/buybot-art.js#handleWizardCancel',
    platforms: ['telegram', 'discord'], description: 'Art wizard cancel' },

  // ── Upload actions ────────────────────────────────────────────────

  // TODO: review with Claude — upload: payload includes 'messageId'
  // which is a Telegram message ID used to edit the original prompt.
  // On Discord this would be an interaction ID or token instead.
  // The payload shape may need platform-specific adaptation.
  { prefix: 'upload:', separator: ':', payloadFields: ['listingId', 'messageId', 'tier'],
    handlerPath: 'bot/commands/buybot-upload.js#handleUploadCallback',
    platforms: ['telegram', 'discord'], description: 'Buybot upload tier pick' },

  // ── Pool browser actions ──────────────────────────────────────────

  { prefix: 'pool:', separator: ':', payloadFields: ['action', 'value'],
    handlerPath: 'bot/commands/buybot-pool.js#handlePoolCallback',
    platforms: ['telegram', 'discord'], description: 'Buybot pool browser (browse, nav, remove, dlimg, dlvid, etc.)' },

  // ── Katapult info actions ─────────────────────────────────────────

  { prefix: 'kinfo:', separator: ':', payloadFields: ['section'],
    handlerPath: 'bot/commands/katapult-info.js#handleInfoCallback',
    platforms: ['telegram', 'discord'], description: 'Katapult info system navigation' },

  // ── Gate actions (telegram-only, parked) ───────────────────────────

  { prefix: 'gate:', separator: ':', payloadFields: ['action', 'value'],
    handlerPath: 'bot/commands/gate.js#handleGateCallback',
    platforms: ['telegram'], description: 'Gate setup callbacks (parked)' },

  // ── Group add actions ─────────────────────────────────────────────

  { prefix: 'add_private_', separator: '_', payloadFields: ['groupId'],
    handlerPath: 'bot/index.js#handleAddPrivate',
    platforms: ['telegram', 'discord'], description: 'Add group via DM' },

  { prefix: 'add_public_', separator: '_', payloadFields: ['groupId'],
    handlerPath: 'bot/index.js#handleAddPublic',
    platforms: ['telegram', 'discord'], description: 'Add group inline' },

  // ── Logo actions ──────────────────────────────────────────────────

  { prefix: 'logo_use_auto', separator: '_', payloadFields: [],
    handlerPath: 'bot/index.js#handleLogoChoice',
    platforms: ['telegram', 'discord'], description: 'Use auto-detected logo' },

  { prefix: 'logo_upload_own', separator: '_', payloadFields: [],
    handlerPath: 'bot/index.js#handleLogoChoice',
    platforms: ['telegram', 'discord'], description: 'Upload own logo' },

  { prefix: 'logotype_', separator: '_', payloadFields: ['type'],
    handlerPath: 'bot/index.js#handleLogotypeChoice',
    platforms: ['telegram', 'discord'], description: 'Logo type selection (mascot/icon)' },

  // ── My stats action ───────────────────────────────────────────────

  { prefix: 'my_stats', separator: '_', payloadFields: [],
    handlerPath: 'bot/index.js#handleMyStats',
    platforms: ['telegram', 'discord'], description: 'Personal stats display' },

  // ── Welcome pack actions ──────────────────────────────────────────

  { prefix: 'wp_keep_', separator: '_', payloadFields: ['userId'],
    handlerPath: 'bot/services/welcome-pack.js#handleWelcomeKeep',
    platforms: ['telegram', 'discord'], description: 'Welcome pack keep card' },

  { prefix: 'wp_regen_', separator: '_', payloadFields: ['userId'],
    handlerPath: 'bot/services/welcome-pack.js#handleWelcomeRegen',
    platforms: ['telegram', 'discord'], description: 'Welcome pack regen card' },

  { prefix: 'wp_skip_', separator: '_', payloadFields: ['userId'],
    handlerPath: 'bot/services/welcome-pack.js#handleWelcomeSkip',
    platforms: ['telegram', 'discord'], description: 'Welcome pack skip card' },

  // TODO: review with Claude — handleWelcomeNoRegen is not exported
  // from welcome-pack.js. This callback may be handled inline in
  // bot/index.js or as a toast-only answerCallbackQuery. Verify handler.
  { prefix: 'wp_noregen', separator: '_', payloadFields: [],
    handlerPath: 'bot/index.js#handleWelcomeNoRegen',
    platforms: ['telegram', 'discord'], description: 'Welcome pack no regen available' },

  // ── Voter leaderboard actions ─────────────────────────────────────

  { prefix: 'voters_', separator: '_', payloadFields: ['period', 'ticker'],
    handlerPath: 'bot/index.js#handleVotersToggle',
    platforms: ['telegram', 'discord'], description: 'Voter leaderboard period toggle' },

  // ── Promote actions ───────────────────────────────────────────────

  { prefix: 'promo_', separator: '_', payloadFields: ['ticker', 'slotType'],
    handlerPath: 'bot/commands/promote.js#handlePromoCallback',
    platforms: ['telegram', 'discord'], description: 'Promote slot selection' },

  // ── Subscription flow actions ─────────────────────────────────────

  { prefix: 'sub_menu', separator: '_', payloadFields: [],
    handlerPath: 'bot/index.js#handleSubMenu',
    platforms: ['telegram', 'discord'], description: 'Subscription menu redirect' },

  // Legacy compatibility shim. Old Telegram keyboards (stale messages
  // from pre-/upgrade era) may still emit sub_bronze/silver/gold
  // callbacks. Handler redirects them to the new /upgrade or /premium
  // flow. Discord never emits these — telegram-only. Safe to remove
  // after old messages age out (post-launch cleanup task).
  { prefix: 'sub_', separator: '_', payloadFields: ['action'],
    handlerPath: 'bot/index.js#handleSubLegacy',
    platforms: ['telegram'], description: 'Legacy subscription redirects' },

  // ── Upgrade actions ───────────────────────────────────────────────

  { prefix: 'upgrade:', separator: ':', payloadFields: ['data'],
    handlerPath: 'bot/commands/upgrade.js#handleUpgradeCallback',
    platforms: ['telegram', 'discord'], description: 'Upgrade payment flow' },

  // Verified: callback_data is upgradeverify:tier:chatId:timestamp
  { prefix: 'upgradeverify:', separator: ':', payloadFields: ['tier', 'chatId', 'timestamp'],
    handlerPath: 'bot/commands/upgrade.js#handleUpgradeCallback',
    platforms: ['telegram', 'discord'], description: 'Upgrade tx verification' },

  // ── Premium (user sub) actions ────────────────────────────────────

  { prefix: 'usersub:', separator: ':', payloadFields: ['data'],
    handlerPath: 'bot/commands/premium.js#handlePremiumCallback',
    platforms: ['telegram', 'discord'], description: 'Premium payment flow' },

  // Verified: callback_data is usersubverify:tier:timestamp
  { prefix: 'usersubverify:', separator: ':', payloadFields: ['tier', 'timestamp'],
    handlerPath: 'bot/commands/premium.js#handlePremiumCallback',
    platforms: ['telegram', 'discord'], description: 'Premium tx verification' },

  // ── Demo bot actions (telegram-only) ──────────────────────────────

  { prefix: 'demo:cancel', separator: ':', payloadFields: [],
    handlerPath: 'bot/demo-bot/index.js#handleDemoCancel',
    platforms: ['telegram'], description: 'Cancel demo session' },

  { prefix: 'demo:reset', separator: ':', payloadFields: [],
    handlerPath: 'bot/demo-bot/index.js#handleDemoReset',
    platforms: ['telegram'], description: 'Reset demo flow' },

  { prefix: 'demo:type', separator: ':', payloadFields: ['typeKey', 'ownerId'],
    handlerPath: 'bot/demo-bot/index.js#handleDemoType',
    platforms: ['telegram'], description: 'Pick demo type + generate' },

  { prefix: 'demo:again:same', separator: ':', payloadFields: ['ownerId'],
    handlerPath: 'bot/demo-bot/index.js#handleDemoAgainSame',
    platforms: ['telegram'], description: 'Regenerate same type' },

  { prefix: 'demo:again:type', separator: ':', payloadFields: ['ownerId'],
    handlerPath: 'bot/demo-bot/index.js#handleDemoAgainType',
    platforms: ['telegram'], description: 'Pick new demo type' },
];


// ─── Autocomplete Declarations ───────────────────────────────────────
//
// Discord-only feature. Declares which command parameters should
// offer live autocomplete suggestions. Resolver implementations
// are Phase 2 work; this registry declares the binding contract
// so the Discord adapter registers parameters with autocomplete: true.

/** @type {AutocompleteDeclaration[]} */
const autocompleteDeclarations = [
  {
    commandName: 'vote',
    parameterName: 'token',
    resolverPath: 'bot/resolvers/token-autocomplete.js#resolveToken',
    description: 'Autocomplete with tokens listed in this server',
  },
  {
    commandName: 'art',
    parameterName: 'token',
    resolverPath: 'bot/resolvers/token-autocomplete.js#resolveToken',
    description: 'Autocomplete with tokens listed in this server',
  },
  {
    commandName: 'score',
    parameterName: 'token',
    resolverPath: 'bot/resolvers/token-autocomplete.js#resolveToken',
    description: 'Autocomplete with tokens listed in this server',
  },
  {
    commandName: 'boost',
    parameterName: 'token',
    resolverPath: 'bot/resolvers/token-autocomplete.js#resolveToken',
    description: 'Autocomplete with tokens listed in this server',
  },
  // TODO: review with Claude — /raid start theme autocomplete requires
  // the raid theme list, which differs from token autocomplete
  {
    commandName: 'raid',
    parameterName: 'theme',
    resolverPath: 'bot/resolvers/raid-theme-autocomplete.js#resolveTheme',
    description: 'Autocomplete with available raid themes for the server tier',
  },
  {
    commandName: 'video',
    parameterName: 'scene',
    resolverPath: 'bot/resolvers/video-scene-autocomplete.js#resolveScene',
    description: 'Autocomplete with available video scenes for the server tier',
  },
];


// ─── Category Metadata ───────────────────────────────────────────────

/** @type {CategoryMeta[]} */
const categoryMetadata = [
  {
    id: 'core',
    label: 'Core',
    description: 'Token submission, listings, art generation, voting, health scoring',
    icon: '🎯',
    displayOrder: 1,
  },
  {
    id: 'engagement',
    label: 'Engagement',
    description: 'Raids, spotlight, leaderboards, voter reign, badges',
    icon: '🔥',
    displayOrder: 2,
  },
  {
    id: 'monetization',
    label: 'Monetization',
    description: 'Subscriptions, boosts, raffles, promote, ad slots',
    icon: '💎',
    displayOrder: 3,
  },
  {
    id: 'admin',
    label: 'Admin',
    description: 'Setup, configuration, admin-only commands',
    icon: '⚙️',
    displayOrder: 4,
  },
  {
    id: 'info',
    label: 'Info',
    description: 'Katapult feature overview, help, news',
    icon: '📖',
    displayOrder: 5,
  },
  {
    id: 'utility',
    label: 'Utility',
    description: 'Personal dashboard, status, stats',
    icon: '🔧',
    displayOrder: 6,
  },
];


// ─── Helper Functions ────────────────────────────────────────────────

function getCommandsForPlatform(platform) {
  return commands.filter(c => c.platforms.includes(platform));
}

function getActionPatternsForPlatform(platform) {
  return actionPatterns.filter(a => a.platforms.includes(platform));
}

function getCommandByName(name) {
  return commands.find(c => c.name === name || (c.aliases && c.aliases.includes(name)));
}

function getActionPatternByPrefix(prefix) {
  return actionPatterns.find(a => a.prefix === prefix);
}

function getSubcommandsForCommand(commandName) {
  return subcommands.filter(s => s.parentCommand === commandName);
}

function getAutocompleteForCommand(commandName) {
  return autocompleteDeclarations.filter(a => a.commandName === commandName);
}


// ─── Exports ─────────────────────────────────────────────────────────

module.exports = {
  commands,
  subcommands,
  actionPatterns,
  autocompleteDeclarations,
  categoryMetadata,
  getCommandsForPlatform,
  getActionPatternsForPlatform,
  getCommandByName,
  getActionPatternByPrefix,
  getSubcommandsForCommand,
  getAutocompleteForCommand,
};
