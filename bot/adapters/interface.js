/**
 * KATAPULT ADAPTER INTERFACE
 *
 * The contract both TelegramAdapter and DiscordAdapter implement.
 * Every platform-specific call in bot/commands/ and bot/services/
 * routes through this interface.
 *
 * Design principles:
 *   1. Intent-shaped, not API-shaped — methods describe WHAT the
 *      caller wants, not which platform primitive to invoke.
 *   2. Interaction-based for user actions, channel-based for bot
 *      actions — two natural entry points for two natural contexts.
 *   3. One intent per method — no mode flags, no type branches.
 *   4. The adapter carries the opinions — callers never specify
 *      embeds vs. HTML, ephemeral vs. public, buttons vs. selects.
 *   5. Platform-specific features marked clearly — DISCORD v1
 *      methods are labeled; Telegram adapter no-ops or throws.
 *   6. Errors are first-class — every method documents what it
 *      throws and what the caller should do about it.
 *   7. No leaky platform concepts — public types use platform-
 *      neutral vocabulary (id, not chat_id or snowflake).
 *
 * This file is PURE CONTRACT. No implementation. Methods throw
 * 'Interface method: override in adapter' — adapters override.
 *
 * For adaptation strategy per feature, see
 * DISCORD-STRATEGIC-AUDIT.md Part 2.
 *
 * For the semantic intent classification that shaped this
 * interface, see DISCORD-STRATEGIC-AUDIT.md Part 1.
 *
 * For the full inventory of existing Telegram coupling this
 * replaces, see DISCORD-PORT-AUDIT.md.
 *
 * Methods marked `// DISCORD v1` are Discord-only. Telegram
 * adapter implements as no-ops or throws
 * PlatformNotSupportedError where calling on Telegram is a
 * logic bug.
 */

'use strict';

// ============================================================
// Section 1 — Error Classes
// ============================================================

/**
 * Base error for all adapter failures. Every error thrown by an
 * adapter method is either this type or a subclass. Callers can
 * catch AdapterError to handle all adapter failures uniformly
 * while still inspecting .code for specific recovery logic.
 */
class AdapterError extends Error {
  /**
   * @param {string} message - Human-readable description
   * @param {Object} opts
   * @param {Platform} opts.platform - Which platform threw
   * @param {string} opts.code - Machine-readable error code (e.g. 'RATE_LIMITED', 'NOT_FOUND', 'FORBIDDEN')
   * @param {Error} [opts.cause] - Original platform SDK error
   */
  constructor(message, { platform, code, cause } = {}) {
    super(message);
    this.name = 'AdapterError';
    this.platform = platform;
    this.code = code;
    this.cause = cause;
  }
}

/**
 * Thrown when a caller invokes a method that only exists on one
 * platform (e.g. createThread on Telegram). Indicates a logic
 * bug in the caller — platform-gated code paths should check
 * getPlatform() before calling these methods.
 */
class PlatformNotSupportedError extends AdapterError {
  /**
   * @param {string} method - The method name that was called
   * @param {Platform} platform - The platform that does not support it
   */
  constructor(method, platform) {
    super(`${method} is not supported on ${platform}`, {
      platform,
      code: 'PLATFORM_NOT_SUPPORTED',
    });
    this.name = 'PlatformNotSupportedError';
  }
}

// ============================================================
// Section 2 — Type Definitions
// ============================================================

/**
 * @typedef {'telegram' | 'discord'} Platform
 */

/**
 * Platform-neutral channel reference. Maps to a Telegram chat or
 * Discord channel/thread. Callers never see chat_id or snowflake —
 * just id and platform.
 *
 * @typedef {Object} Channel
 * @property {Platform} platform
 * @property {string} id - Platform-specific identifier, stored as string
 * @property {'group' | 'channel' | 'dm' | 'thread' | 'forum'} type
 * @property {string} [name] - Human-readable channel name
 * @property {number} [memberCount]
 */

/**
 * Platform-neutral user reference. Maps to a Telegram user or
 * Discord member. The id is always a string to avoid precision
 * loss with large snowflakes.
 *
 * @typedef {Object} User
 * @property {Platform} platform
 * @property {string} id - Platform-specific identifier, stored as string
 * @property {string} [username] - @handle without the @
 * @property {string} [displayName] - Display name / first name
 * @property {boolean} [isBot]
 */

/**
 * Platform-neutral guild/group reference. On Telegram a "group"
 * maps here; on Discord it's a guild (server). Provides a
 * consistent abstraction for the top-level container that holds
 * channels, members, and permissions.
 *
 * @typedef {Object} Guild
 * @property {Platform} platform
 * @property {string} id - Platform-specific identifier, stored as string
 * @property {string} name
 * @property {number} [memberCount]
 */

/**
 * Interaction context. Created by the adapter when a user
 * clicks a button, submits a modal, or invokes a slash command.
 * Callers pass this object to interaction methods (replyEphemeral,
 * updateInteraction, etc.) — the adapter unpacks the platform-
 * specific internals.
 *
 * Most fields (platform, id, user, channel, guild) are safe to
 * read. customData and modalValues are conditionally populated
 * and require runtime checks — see per-field notes.
 *
 * @typedef {Object} Interaction
 * @property {Platform} platform - Always present
 * @property {string} id - Unique interaction identifier, always present
 * @property {User} user - The user who triggered the interaction, always present
 * @property {Channel} channel - Where the interaction happened, always present
 * @property {Guild} [guild] - The guild context; undefined in DM interactions
 * @property {string} [customData] - Parsed payload from button/select action IDs. Only populated when the action ID included payload data (e.g. `vote:listing_123` parses `listing_123` into customData). Undefined for bare action IDs and for command/modal interactions.
 * @property {Object<string, string>} [modalValues] - Key-value map of submitted modal field values. Only populated on modal-submit interactions (delivered via onModalSubmit handlers). Undefined for command and action interactions.
 */

/**
 * A file or image to attach to a message. Accepts either a
 * pre-loaded buffer or a URL that the adapter will fetch.
 *
 * @typedef {Object} MediaAttachment
 * @property {Buffer} [buffer] - Raw file bytes (mutually exclusive with url)
 * @property {string} [url] - Fetchable URL (mutually exclusive with buffer)
 * @property {string} filename - e.g. 'buy-alert.png'
 * @property {string} mimeType - e.g. 'image/png', 'video/mp4'
 * @property {string} [caption] - Text displayed alongside the media
 */

/**
 * A single interactive button. Used inside ActionRow arrays to
 * build button grids on messages. The adapter renders these as
 * Telegram inline keyboard buttons or Discord button components.
 *
 * @typedef {Object} Action
 * @property {string} id - Callback identifier (matched by onAction handlers)
 * @property {string} label - Button text
 * @property {'primary' | 'secondary' | 'danger' | 'link'} style
 * @property {string} [url] - For link-style buttons; opens in browser
 * @property {boolean} [disabled] - Render as greyed-out, non-clickable
 */

/**
 * A row of actions. Max 5 per row (Discord hard limit, Telegram
 * respects it naturally). Messages can have up to 5 rows.
 *
 * @typedef {Action[]} ActionRow
 */

/**
 * A single option in a select menu / dropdown.
 *
 * @typedef {Object} SelectOption
 * @property {string} value - The value sent to the handler on selection
 * @property {string} label - Displayed text
 * @property {string} [description] - Secondary text (Discord shows below label)
 * @property {string} [emoji] - Emoji prefix
 * @property {boolean} [default] - Pre-selected
 */

/**
 * A single field in a modal form. Discord supports up to 5 fields
 * per modal. Telegram adapter simulates modals as sequential
 * message prompts.
 *
 * @typedef {Object} ModalField
 * @property {string} id - Field identifier (key in the returned modalValues)
 * @property {string} label - Field label shown to the user
 * @property {'short' | 'paragraph'} style - Single line vs multi-line
 * @property {string} [placeholder] - Hint text inside the empty field
 * @property {boolean} [required] - Defaults to true
 * @property {number} [maxLength]
 * @property {number} [minLength]
 * @property {string} [defaultValue] - Pre-filled value
 */

/**
 * Returned by every method that posts or edits a message.
 * Gives callers enough to reference the message later (e.g.
 * for deleteMessage or startLiveDisplay targeting).
 *
 * @typedef {Object} SendResult
 * @property {string} messageId - Platform-specific message identifier
 * @property {string} channelId - Where the message was posted
 * @property {Platform} platform
 * @property {number} timestamp - Unix ms when the message was sent/edited
 */

/**
 * Opaque handle returned by startLiveDisplay. Pass to
 * updateLiveDisplay and endLiveDisplay without inspection.
 * The adapter's internal state lives inside — callers should
 * not read or mutate fields. Treat as a token.
 *
 * @typedef {Object} LiveDisplayHandle
 */

/**
 * Opaque handle for multi-step ephemeral flows (guided setup,
 * multi-page wizards). Pass to updateEphemeralFlow and
 * completeEphemeralFlow without inspection. The adapter's
 * internal state lives inside — callers should not read or
 * mutate fields. Treat as a token.
 *
 * @typedef {Object} EphemeralFlowHandle
 */

/**
 * Structured message content passed to most send/reply methods.
 * The adapter decides how to render this on each platform —
 * Telegram uses HTML/Markdown text; Discord uses rich embeds.
 *
 * @typedef {Object} MessageContent
 * @property {string} text - Primary text / description
 * @property {string} [title] - Title line (Discord: embed title; Telegram: bold first line)
 * @property {MediaAttachment} [image] - Hero image
 * @property {Array<{name: string, value: string, inline?: boolean}>} [fields] - Structured key-value fields
 * @property {ActionRow[]} [actions] - Button rows
 * @property {string} [footer] - Footer text
 * @property {string} [color] - Hex color for embed sidebar (Discord) or ignored (Telegram)
 * @property {string} [thumbnailUrl] - Small image (Discord: embed thumbnail; Telegram: ignored)
 */

/**
 * Result of a modal submission. Returned by showModal when the
 * user completes and submits the form.
 *
 * @typedef {Object} ModalSubmission
 * @property {Interaction} interaction - The submit interaction (can be replied to)
 * @property {Object<string, string>} values - Map of field id -> submitted text
 */

/**
 * Bot permission check result. Used by setup flows to determine
 * what features can be enabled automatically.
 *
 * @typedef {Object} BotPermissions
 * @property {boolean} canSend - Can send messages in the guild
 * @property {boolean} canManageRoles - Can assign/remove roles
 * @property {boolean} canManageChannels - Can create channels/threads
 * @property {boolean} canManageEmojis - Can upload custom emoji
 * @property {boolean} canPinMessages - Can pin messages in channels
 * @property {boolean} canAttachFiles - Can upload files/images
 * @property {string[]} missing - Human-readable list of missing permissions
 */


// ============================================================
// Section 3 — Core Message Primitives
// ============================================================

class AdapterInterface {

  // ----------------------------------------------------------
  // Core Message Primitives
  // ----------------------------------------------------------
  //
  // Bot-initiated messages sent to a channel — not in response
  // to a user interaction. Used by cron jobs, webhook handlers,
  // and event-driven services (buy alerts, daily brief, etc.).
  // ----------------------------------------------------------

  /**
   * One-shot broadcast to a channel with no expected user reply.
   * Used for daily briefs, graduation notices, achievement
   * announcements, and any "the bot has something to say" moment.
   * The adapter picks the right format: HTML message on Telegram,
   * rich embed on Discord.
   *
   * @param {Channel} channel - Target channel
   * @param {MessageContent} content - What to announce
   * @returns {Promise<SendResult>}
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks send permission
   * @throws {AdapterError} code 'NOT_FOUND' if channel no longer exists
   */
  async sendAnnouncement(channel, content) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Attention-grabbing card with a caption, optional image, and
   * action buttons. The visual centrepiece of buy alerts, vote
   * cards, raid cards, milestone cards, and welcome pack cards.
   * Distinct from sendAnnouncement because it expects user
   * interaction via buttons.
   *
   * Image is optional to support degraded states — when art
   * generation fails, the alert still fires with caption + buttons
   * only (Telegram: text message with keyboard; Discord: embed
   * without image). This keeps the alert pipeline resilient.
   *
   * Max 5 actions per row, max 5 rows.
   *
   * @param {Channel} channel - Target channel
   * @param {Object} card
   * @param {MediaAttachment} [card.image] - Hero image. If omitted, card renders as text-only alert.
   * @param {string} card.caption - Text below / beside the image (required even when image omitted)
   * @param {ActionRow[]} [card.actions] - Button rows
   * @param {string} [card.color] - Embed accent color (hex)
   * @returns {Promise<SendResult>}
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks send permission
   * @throws {AdapterError} code 'NOT_FOUND' if channel no longer exists
   * @throws {AdapterError} code 'PAYLOAD_TOO_LARGE' if image exceeds platform limit
   */
  async sendAlertCard(channel, card) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Quieter than an announcement — for status updates, milestones,
   * graduation notices, and system-level FYIs that don't warrant a
   * hero image or rich formatting. Telegram: plain text. Discord:
   * simple embed without image.
   *
   * @param {Channel} channel - Target channel
   * @param {MessageContent} content - What to notify about
   * @returns {Promise<SendResult>}
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks send permission
   * @throws {AdapterError} code 'NOT_FOUND' if channel no longer exists
   */
  async sendNotification(channel, content) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Remove a message the bot previously sent. Both platforms
   * support deleting the bot's own messages. Used to clean up
   * progress bars, expired prompts, and superseded alerts.
   *
   * @param {Channel} channel - Where the message lives
   * @param {string} messageId - Message to delete
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'NOT_FOUND' if message already deleted or doesn't exist
   * @throws {AdapterError} code 'FORBIDDEN' if bot can't delete this message
   */
  async deleteMessage(channel, messageId) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Pin a message in a channel. Used by raid engine to pin the
   * active raid card and by art events to pin the event post.
   * The adapter handles platform-specific pin mechanics.
   *
   * @param {Channel} channel - Where the message lives
   * @param {string} messageId - Message to pin
   * @param {Object} [options]
   * @param {boolean} [options.silent] - If true, suppress the "pinned a message" notification (Telegram: disable_notification)
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks pin permission
   * @throws {AdapterError} code 'NOT_FOUND' if message doesn't exist
   */
  async pinMessage(channel, messageId, options) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Unpin a previously pinned message. Used when a raid ends and
   * the raid card should no longer be pinned.
   *
   * @param {Channel} channel - Where the message lives
   * @param {string} messageId - Message to unpin
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks pin permission
   * @throws {AdapterError} code 'NOT_FOUND' if message doesn't exist
   */
  async unpinMessage(channel, messageId) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Edit a specific message by reference. Low-level primitive
   * for the rare case where a caller holds a messageId from a
   * previous send and needs to update it — without the context
   * of an active interaction (use updateInteraction for that)
   * and without the forward-planning of a LiveDisplayHandle
   * (use startLiveDisplay / updateLiveDisplay for that).
   *
   * Used by the NFT dashboard refresh (edit a pinned dashboard
   * on heart actions), score.js progressive edits from external
   * callers, and any scenario where a message reference is
   * stored in the database and edited later.
   *
   * Respects platform rate limits. If called too frequently on
   * the same message, later calls will be throttled or dropped.
   * For anything with predictable edit cadence, prefer
   * startLiveDisplay which tracks rate-limit state per-handle.
   *
   * @param {Channel} channel - Where the message lives
   * @param {string} messageId - The message to edit
   * @param {MessageContent} newContent - Updated content
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'NOT_FOUND' if message no longer exists
   * @throws {AdapterError} code 'FORBIDDEN' if bot can't edit this message
   * @throws {AdapterError} code 'RATE_LIMITED' if recent edits exceeded the per-channel limit
   */
  async editMessage(channel, messageId, newContent) {
    throw new Error('Interface method: override in adapter');
  }


  // ----------------------------------------------------------
  // Section 4 — Interaction Primitives
  // ----------------------------------------------------------
  //
  // Called in response to user-initiated actions: slash commands,
  // button clicks, modal submissions. The Interaction object
  // carries the context needed to reply correctly on each
  // platform. On Discord these use the Interaction Response API;
  // on Telegram they wrap answerCallbackQuery / editMessageText.
  // ----------------------------------------------------------

  /**
   * Reply visible only to the user who triggered the interaction.
   * This is the workhorse for validation errors, cooldown notices,
   * "already voted" toasts, and any feedback that shouldn't
   * pollute the channel. Covers 45% of all existing API call sites.
   *
   * Discord: native ephemeral reply.
   * Telegram: answerCallbackQuery for button interactions (toast),
   *   or sendMessage + auto-delete for command responses.
   *
   * @param {Interaction} interaction - The triggering interaction
   * @param {MessageContent} content - What to show the user
   * @returns {Promise<SendResult>}
   * @throws {AdapterError} code 'INTERACTION_EXPIRED' if the interaction token has expired (Discord: 15min, Telegram: ~30s for callbacks)
   */
  async replyEphemeral(interaction, content) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Reply visible to the entire channel. Used when the user's
   * action should produce a public result — e.g. art card
   * generation, vote card posting, raffle announcement.
   *
   * Discord: normal interaction reply.
   * Telegram: sendMessage to the chat.
   *
   * @param {Interaction} interaction - The triggering interaction
   * @param {MessageContent} content - What to post publicly
   * @returns {Promise<SendResult>}
   * @throws {AdapterError} code 'INTERACTION_EXPIRED' if the interaction token has expired
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks send permission
   */
  async replyPublic(interaction, content) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Acknowledge the interaction and promise a follow-up later.
   * Use for any operation that takes more than 3 seconds (art
   * generation, health scoring, video rendering). Without this,
   * Discord shows "interaction failed" after 3s and Telegram's
   * callback query times out.
   *
   * Discord: native deferred reply (shows "thinking...").
   * Telegram: sends a "Working on it..." placeholder message
   *   that will be edited by followUp.
   *
   * @param {Interaction} interaction - The triggering interaction
   * @param {Object} [options]
   * @param {boolean} [options.ephemeral] - If true, the eventual follow-up will be ephemeral (Discord only)
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'INTERACTION_EXPIRED' if already expired
   */
  async deferReply(interaction, options) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Send the actual content after a deferReply. This edits the
   * "thinking" indicator into the real response. Can be called
   * multiple times for progressive updates (e.g. score loading
   * stages), but only the first call resolves the defer — later
   * calls append as follow-up messages.
   *
   * @param {Interaction} interaction - The deferred interaction
   * @param {MessageContent} content - The real response
   * @returns {Promise<SendResult>}
   * @throws {AdapterError} code 'INTERACTION_EXPIRED' if the follow-up window has closed
   */
  async followUp(interaction, content) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Edit the message the interaction originated from — the one
   * that had the button they clicked. Used for in-place state
   * transitions: gallery page turns, leaderboard period toggles,
   * wizard step advances, and heart count updates.
   *
   * Discord: interaction.update().
   * Telegram: editMessageText / editMessageCaption / editMessageMedia.
   *
   * @param {Interaction} interaction - The triggering interaction
   * @param {MessageContent} content - New content for the source message
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'INTERACTION_EXPIRED' if the interaction token has expired
   */
  async updateInteraction(interaction, content) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Acknowledge the interaction with no visible reply. For quiet
   * confirmations where the UI already communicates the result
   * (e.g. a heart count incrementing, a button going disabled).
   * Prevents "interaction failed" errors on Discord and the
   * spinning clock on Telegram.
   *
   * Discord: interaction.deferUpdate().
   * Telegram: answerCallbackQuery with no text.
   *
   * @param {Interaction} interaction - The triggering interaction
   * @returns {Promise<void>}
   */
  async dismissInteraction(interaction) {
    throw new Error('Interface method: override in adapter');
  }


  // ----------------------------------------------------------
  // Section 5 — Form Primitives
  // ----------------------------------------------------------
  //
  // Multi-input forms for wizards and configuration. On Discord,
  // modals provide native multi-field forms. On Telegram, the
  // adapter simulates modals as sequential message prompts with
  // session tracking. These are the second-hardest pattern to
  // port (13% of all call sites) and the biggest UX redesign
  // opportunity.
  // ----------------------------------------------------------

  /**
   * Present a multi-field form to the user. Used by the buybot
   * setup wizard (thresholds, text config), token submit flow
   * (contract, name, ticker, socials), gate configuration, and
   * raid setup. Max 5 fields per modal (Discord hard limit).
   *
   * Discord: native modal dialog.
   * Telegram: sequential text prompts with session state tracking.
   *
   * Returns a Promise that resolves when the user submits the form,
   * or rejects if the user dismisses / the modal times out.
   *
   * @param {Interaction} interaction - The interaction that triggered the form
   * @param {Object} modal
   * @param {string} modal.id - Unique modal identifier (matched by onModalSubmit)
   * @param {string} modal.title - Modal title text (max 45 chars on Discord)
   * @param {ModalField[]} modal.fields - Form fields (max 5)
   * @returns {Promise<ModalSubmission>}
   * @throws {AdapterError} code 'MODAL_DISMISSED' if user cancels
   * @throws {AdapterError} code 'MODAL_TIMEOUT' if form times out
   * @throws {AdapterError} code 'INTERACTION_EXPIRED' if interaction token expired before modal could be shown
   */
  async showModal(interaction, modal) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Wait for the user to attach a file of specified types.
   * Used for logo uploads, custom art uploads, raid art
   * submissions, and NFT image imports. The adapter listens
   * for the next message from this user in this channel that
   * contains a matching attachment.
   *
   * Both platforms use message listeners with session tracking.
   * The adapter enforces the timeout and type filter.
   *
   * @param {Channel} channel - Where to listen for the upload
   * @param {User} user - Which user we're waiting on
   * @param {Object} [options]
   * @param {number} [options.timeout] - Max wait time in ms (default: 120000)
   * @param {string[]} [options.types] - Accepted MIME type prefixes, e.g. ['image/', 'video/']
   * @returns {Promise<MediaAttachment>} The uploaded file
   * @throws {AdapterError} code 'UPLOAD_TIMEOUT' if the user doesn't upload in time
   * @throws {AdapterError} code 'INVALID_FILE_TYPE' if the file doesn't match types filter
   */
  async waitForMediaAttachment(channel, user, options) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Wait for a free-text reply from the user. Telegram-native
   * pattern used for custom thresholds, wallet addresses, tx
   * hashes, and other typed input that doesn't fit a button grid.
   *
   * Discord: shows a modal with a single text field (since
   *   Discord has no "wait for next message" pattern).
   * Telegram: listens for the next text message from this user.
   *
   * @param {Channel} channel - Where to listen
   * @param {User} user - Whose reply we want
   * @param {Object} [options]
   * @param {number} [options.timeout] - Max wait time in ms (default: 120000)
   * @param {Function} [options.validator] - (text: string) => boolean | string — returns true to accept, or an error message string to re-prompt
   * @param {string} [options.prompt] - Prompt text shown to the user (Discord: modal title/label)
   * @returns {Promise<string>} The user's text reply
   * @throws {AdapterError} code 'INPUT_TIMEOUT' if the user doesn't reply in time
   */
  async waitForTextReply(channel, user, options) {
    throw new Error('Interface method: override in adapter');
  }


  // ----------------------------------------------------------
  // Section 6 — Live Display Primitives
  // ----------------------------------------------------------
  //
  // For messages that edit in place over time: progress bars,
  // Buy Frenzy wave cards, NFT gen dashboards, raid status.
  // The adapter enforces platform-specific rate limits (Discord:
  // 5 edits per 5 seconds per channel). Callers don't need to
  // think about throttling — the adapter handles it, silently
  // dropping interstitial edits but never the final state.
  // ----------------------------------------------------------

  /**
   * Post a message and return a handle for subsequent edits.
   * The message starts with initialContent and can be updated
   * as many times as needed. The adapter queues and throttles
   * edits to stay within platform rate limits.
   *
   * @param {Channel} channel - Target channel
   * @param {MessageContent} initialContent - First version of the display
   * @param {Object} [options]
   * @param {number} [options.maxEditRate] - Advisory max edits per second (adapter enforces platform limits regardless)
   * @returns {Promise<LiveDisplayHandle>}
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks send permission
   */
  async startLiveDisplay(channel, initialContent, options) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Edit the live display message. If the caller edits faster
   * than the platform allows, the adapter silently drops
   * intermediate edits but guarantees the most recent content
   * is eventually applied. This means callers can fire updates
   * as often as they want without worrying about rate limits —
   * the display converges to the latest state.
   *
   * @param {LiveDisplayHandle} handle - From startLiveDisplay
   * @param {MessageContent} newContent - Updated content
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'DISPLAY_CLOSED' if endLiveDisplay was already called
   */
  async updateLiveDisplay(handle, newContent) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Finalize the live display. Posts the final state and marks
   * the handle as closed. Further updateLiveDisplay calls will
   * throw. Discord may also disable buttons on the final message
   * to signal that the display is no longer interactive.
   *
   * @param {LiveDisplayHandle} handle - From startLiveDisplay
   * @param {MessageContent} [finalContent] - Optional final state (if omitted, last update stands)
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'DISPLAY_CLOSED' if already ended
   */
  async endLiveDisplay(handle, finalContent) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Spawn a thread on a live display message for detailed updates.
   * Used by Buy Frenzy to isolate rapid wave updates from the main
   * channel — the hero card stays in the channel, rapid edits
   * happen in the thread where rate limits are per-thread.
   *
   * // DISCORD v1
   *
   * Telegram: returns null (live display continues in main channel).
   * Discord: creates a thread attached to parentMessageId.
   *
   * @param {Channel} channel - Where the parent message lives
   * @param {string} parentMessageId - Message to create the thread on
   * @param {string} threadName - Thread title
   * @returns {Promise<Channel | null>} The new thread channel, or null on Telegram
   */
  async createLiveThread(channel, parentMessageId, threadName) {
    throw new Error('Interface method: override in adapter');
  }


  // ----------------------------------------------------------
  // Section 7 — Gallery Primitives
  // ----------------------------------------------------------
  //
  // Paginated browsers for art pools, NFT collections, buybot
  // card pools. On Discord these are ephemeral so browsing is
  // private and doesn't spam the channel. Navigation happens
  // via prev/next/close buttons.
  // ----------------------------------------------------------

  /**
   * Show one page of a paginated gallery. Used by pool browse,
   * art manage, NFT gallery, and raid art browse. On Discord
   * this is ephemeral by default — only the browsing user sees it.
   * On Telegram it's sent to the DM or the group depending on
   * context.
   *
   * @param {Interaction} interaction - The browse/nav interaction
   * @param {Object} page
   * @param {MediaAttachment} page.image - The image for this page
   * @param {string} page.caption - Description / metadata
   * @param {number} page.pageIndex - Zero-based current page
   * @param {number} page.totalPages - Total page count
   * @param {ActionRow[]} [page.navigationActions] - Nav buttons (prev/next/close/download)
   * @returns {Promise<SendResult>}
   * @throws {AdapterError} code 'INTERACTION_EXPIRED' if interaction token expired
   */
  async sendGalleryItem(interaction, page) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Navigate to a different page of an active gallery. Edits the
   * existing gallery message in place with the new page content.
   *
   * @param {Interaction} interaction - The navigation button interaction
   * @param {Object} newPage - Same shape as sendGalleryItem's page param
   * @param {MediaAttachment} newPage.image
   * @param {string} newPage.caption
   * @param {number} newPage.pageIndex
   * @param {number} newPage.totalPages
   * @param {ActionRow[]} [newPage.navigationActions]
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'INTERACTION_EXPIRED' if interaction token expired
   */
  async updateGallery(interaction, newPage) {
    throw new Error('Interface method: override in adapter');
  }


  // ----------------------------------------------------------
  // Section 8 — File Delivery Primitives
  // ----------------------------------------------------------
  //
  // For high-res downloads, metadata exports, and any file the
  // user should be able to save locally. Respects platform file
  // size limits (Discord 25MB without Nitro, Telegram 50MB).
  // ----------------------------------------------------------

  /**
   * Deliver a downloadable file to the user. Used for high-res
   * art downloads, NFT metadata JSON exports, and art pool image
   * exports. On Discord: ephemeral attachment. On Telegram:
   * sendDocument to the chat or DM.
   *
   * @param {Interaction} interaction - The requesting interaction
   * @param {Object} file
   * @param {Buffer} [file.buffer] - Raw file bytes (mutually exclusive with url)
   * @param {string} [file.url] - Fetchable URL (mutually exclusive with buffer)
   * @param {string} file.filename - Download filename, e.g. 'art-highres.png'
   * @param {string} file.mimeType - MIME type, e.g. 'image/png'
   * @returns {Promise<SendResult>}
   * @throws {AdapterError} code 'PAYLOAD_TOO_LARGE' if file exceeds platform size limit
   * @throws {AdapterError} code 'INTERACTION_EXPIRED' if interaction token expired
   */
  async sendDownload(interaction, file) {
    throw new Error('Interface method: override in adapter');
  }


  // ----------------------------------------------------------
  // Section 9 — Direct Message Primitives
  // ----------------------------------------------------------
  //
  // Narrow use. Most former-DM flows now use ephemeral in-channel
  // messages. DMs are reserved for unsolicited notifications to
  // a specific user (subscription expiry warnings, admin alerts,
  // health cron reports) where there's no interaction to reply to.
  // ----------------------------------------------------------

  /**
   * Send an unsolicited DM to a user. May fail silently on
   * Discord if the user has DMs disabled from server members.
   * Returns a boolean indicating whether delivery succeeded —
   * callers must handle failure, typically by falling back to
   * an in-channel mention or logging the missed notification.
   *
   * @param {User} user - Recipient
   * @param {MessageContent} content - What to send
   * @returns {Promise<boolean>} true if delivered, false if DMs blocked
   */
  async sendDirectMessage(user, content) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Check whether a user can receive DMs from the bot. Discord-
   * specific concern — users can disable DMs from server members.
   * Telegram always returns true.
   *
   * Callers should check this before sendDirectMessage when DM
   * delivery is critical and a fallback needs to be prepared.
   *
   * @param {User} user - User to check
   * @returns {Promise<boolean>} true if DMs are open
   */
  async canReceiveDirectMessage(user) {
    throw new Error('Interface method: override in adapter');
  }


  // ----------------------------------------------------------
  // Section 10 — Event Subscription Primitives
  // ----------------------------------------------------------
  //
  // Unified event API. Each platform's native events are
  // translated into these intent-shaped subscriptions. The
  // adapter normalizes Telegram's bot.onText / bot.on patterns
  // and Discord's client.on('interactionCreate') into a single
  // vocabulary.
  // ----------------------------------------------------------

  /**
   * Register a handler for a top-level slash command. The handler
   * receives a platform-neutral Interaction object with the
   * command arguments parsed into a structured format. This is
   * how all user-facing commands (/vote, /art, /buybot, etc.)
   * are wired up.
   *
   * @param {string} commandName - Command name without slash (e.g. 'vote')
   * @param {Function} handler - (interaction: Interaction) => Promise<void>
   * @returns {void}
   */
  onCommand(commandName, handler) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Register a handler for a subcommand under a parent command.
   * E.g. /buybot setup, /nft collection, /raid start. The
   * handler receives the same Interaction as onCommand, with
   * the subcommand arguments available.
   *
   * @param {string} parentCommand - Parent command name (e.g. 'buybot')
   * @param {string} subcommandName - Subcommand name (e.g. 'setup')
   * @param {Function} handler - (interaction: Interaction) => Promise<void>
   * @returns {void}
   */
  onSubcommand(parentCommand, subcommandName, handler) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Register a handler for button clicks and select menu
   * selections matching a pattern. The action ID pattern can
   * be a string prefix or a RegExp. When a user clicks a button
   * whose ID matches, the handler fires with the Interaction
   * plus the parsed customData from the action ID.
   *
   * This replaces the monolithic callback_query router in
   * bot/index.js (~750 lines, 68 action patterns) with a
   * decentralized registration model.
   *
   * @param {string | RegExp} actionIdPattern - Prefix string or regex to match action IDs
   * @param {Function} handler - (interaction: Interaction) => Promise<void>
   * @returns {void}
   */
  onAction(actionIdPattern, handler) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Register a handler for modal form submissions. Fires when
   * a user submits a modal whose ID matches the pattern. The
   * Interaction's modalValues contain the submitted field data.
   *
   * @param {string | RegExp} modalIdPattern - Prefix string or regex to match modal IDs
   * @param {Function} handler - (interaction: Interaction) => Promise<void>
   * @returns {void}
   */
  onModalSubmit(modalIdPattern, handler) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Register a live autocomplete resolver for a slash command
   * parameter. As the user types, the resolver returns up to
   * 25 suggestions. Replaces multi-button picker prompts with
   * instant search — a genuine UX upgrade.
   *
   * // DISCORD v1
   *
   * Telegram: no-op (autocomplete is not available; the
   *   adapter falls back to onAction-based pickers).
   *
   * @param {string} commandName - Command this autocomplete belongs to
   * @param {string} parameterName - Which parameter to autocomplete
   * @param {Function} handler - (partialValue: string, interaction: Interaction) => Promise<Array<{name: string, value: string}>>
   * @returns {void}
   */
  onAutocomplete(commandName, parameterName, handler) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Register a right-click context menu action on a user or
   * message. Fires when the user right-clicks and selects the
   * menu item.
   *
   * // DISCORD v1
   *
   * Telegram: no-op (context menus don't exist).
   *
   * @param {string} menuName - Menu item name (e.g. 'View Voter Stats')
   * @param {'user' | 'message'} targetType - What the menu appears on
   * @param {Function} handler - (interaction: Interaction) => Promise<void>
   * @returns {void}
   */
  onContextMenu(menuName, targetType, handler) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Register a handler for when a new member joins the guild or
   * group. Used by token gating (gate.js) to verify new members
   * and by engagement tracking.
   *
   * Discord: guildMemberAdd event.
   * Telegram: new_chat_members event.
   *
   * @param {Function} handler - (guild: Guild, user: User) => Promise<void>
   * @returns {void}
   */
  onMemberJoin(handler) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Register a handler for when the bot is added to a new guild
   * or group. Fires exactly once per guild. Used to trigger the
   * welcome/setup flow.
   *
   * Discord: guildCreate event.
   * Telegram: my_chat_member with status change to 'member' or 'administrator'.
   *
   * @param {Function} handler - (guild: Guild) => Promise<void>
   * @returns {void}
   */
  onBotAddedToGuild(handler) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Register a handler for when the bot is removed from a guild
   * or group. Used to deactivate listings, log the departure, and
   * notify the admin/owner.
   *
   * Discord: guildDelete event.
   * Telegram: my_chat_member with status change to 'left' or 'kicked'.
   *
   * @param {Function} handler - (guild: Guild) => Promise<void>
   * @returns {void}
   */
  onBotRemovedFromGuild(handler) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Register a handler for when the bot's permissions change in
   * a guild. On Telegram this fires when the bot is promoted to
   * or demoted from admin. On Discord it fires on role changes
   * that affect the bot's permission set.
   *
   * // DISCORD v1
   *
   * Telegram: fires on my_chat_member admin promotion/demotion.
   *
   * @param {Function} handler - (guild: Guild, newPermissions: BotPermissions) => Promise<void>
   * @returns {void}
   */
  onPermissionsChanged(handler) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Scoped message listener for waitForMediaAttachment. Registers
   * a temporary listener for messages with attachments from a
   * specific user in a specific channel. Auto-removes after
   * timeout or first match.
   *
   * This is a low-level primitive — callers should prefer
   * waitForMediaAttachment which wraps this with type filtering
   * and timeout handling.
   *
   * @param {Channel} channel - Channel to listen in
   * @param {User} user - User to listen for
   * @param {Function} handler - (attachment: MediaAttachment) => Promise<void>
   * @param {Object} [options]
   * @param {number} [options.timeout] - Auto-remove after this many ms
   * @returns {Function} Unsubscribe function — call to stop listening early
   */
  onMessageWithAttachment(channel, user, handler, options) {
    throw new Error('Interface method: override in adapter');
  }


  // ----------------------------------------------------------
  // Section 11 — Platform Capability Primitives
  // ----------------------------------------------------------
  //
  // Admin checks, permission queries, channel/user/guild lookups,
  // and media uploads. These bridge the gap between the platform-
  // neutral business logic and the platform-specific permission
  // and identity systems.
  // ----------------------------------------------------------

  /**
   * Look up a channel by platform and ID. Returns null if the
   * channel doesn't exist or the bot can't see it. Used to
   * validate stored channel references (e.g. alert channel
   * configured during setup) before sending messages.
   *
   * @param {Platform} platform
   * @param {string} id - Channel identifier
   * @returns {Promise<Channel | null>}
   */
  async resolveChannel(platform, id) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Look up a user by platform and ID. Returns null if the user
   * doesn't exist or the bot can't see them. Used to validate
   * user references from the database before sending DMs.
   *
   * @param {Platform} platform
   * @param {string} id - User identifier
   * @returns {Promise<User | null>}
   */
  async resolveUser(platform, id) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Look up a guild by platform and ID. Returns null if the guild
   * doesn't exist or the bot isn't in it.
   *
   * @param {Platform} platform
   * @param {string} id - Guild identifier
   * @returns {Promise<Guild | null>}
   */
  async resolveGuild(platform, id) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * The unified admin check. Determines whether a user has admin
   * privileges in a guild. This replaces the scattered
   * getChatMember + getChatAdministrators pattern across 18+
   * call sites.
   *
   * Telegram: getChatMember → check for 'creator' or 'administrator'.
   * Discord: check for ADMINISTRATOR permission OR the admin role
   *   configured during setup.
   *
   * @param {Guild} guild - The guild to check in
   * @param {User} user - The user to check
   * @returns {Promise<boolean>} true if user is admin
   */
  async isAdmin(guild, user) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Check what permissions the bot has in a guild. Used by the
   * setup flow to decide which features can be auto-configured
   * and which require manual admin action.
   *
   * @param {Guild} guild - The guild to check
   * @returns {Promise<BotPermissions>}
   */
  async checkBotPermissions(guild) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Get the current member count for a guild. Used for health
   * scoring and tier limit calculations.
   *
   * @param {Guild} guild - The guild to count
   * @returns {Promise<number>}
   */
  async getGuildMemberCount(guild) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Upload a media file and return a reusable reference. On
   * Telegram this returns a file_id for caching (avoids
   * re-uploading the same image). On Discord this returns a
   * CDN URL. Callers should not assume the format — just store
   * and pass back.
   *
   * The channel param is optional. Telegram needs a chat context
   * for its upload API and will throw CONTEXT_REQUIRED if channel
   * is omitted. Discord ignores channel and uploads to its CDN.
   * Callers on Telegram should provide the channel where the
   * media will primarily be used; callers on Discord can omit it.
   *
   * @param {MediaAttachment} media - File to upload
   * @param {Channel} [channel] - Upload context. Required on Telegram, ignored on Discord.
   * @returns {Promise<string>} Platform-specific reusable reference (file_id or URL)
   * @throws {AdapterError} code 'PAYLOAD_TOO_LARGE' if file exceeds platform limit
   * @throws {AdapterError} code 'CONTEXT_REQUIRED' on Telegram if channel is omitted
   */
  async uploadMedia(media, channel) {
    throw new Error('Interface method: override in adapter');
  }


  // ----------------------------------------------------------
  // Section 12 — Discord v1 Primitives
  // ----------------------------------------------------------
  //
  // Discord-only methods. The Telegram adapter's implementation
  // of each method follows a documented convention — read the
  // per-method JSDoc "Telegram:" line to know which applies:
  //
  //   "Telegram: no-op" — adapter returns silently without
  //     doing anything. Safe to call on Telegram without
  //     guarding. Use for feature-detection-optional calls
  //     (assignRole, removeRole, deleteRole, uploadGuildEmoji).
  //
  //   "Telegram: no-op, returns null" — adapter returns null
  //     without doing anything. Callers should handle null
  //     gracefully (createRole, uploadGuildEmoji,
  //     createLiveThread).
  //
  //   "Telegram: falls back to X" — adapter provides a
  //     degraded-but-functional equivalent (showSelectMenu
  //     falls back to button grid for small option sets).
  //
  //   "Telegram: throws PlatformNotSupportedError" — calling
  //     this on Telegram is a logic bug. The caller should
  //     have checked getPlatform() first, or the code path
  //     should be guarded (createThread, runAutoSetup).
  //
  //   "Telegram: sends as normal bot message" — adapter
  //     degrades gracefully by ignoring the Discord-only
  //     feature (sendWithCustomIdentity ignores custom
  //     username/avatar).
  //
  // Callers who want to be explicit can use getPlatform()
  // to branch. Callers who want to be concise can call the
  // method directly and rely on the documented Telegram
  // behavior — this is the preferred style for no-op and
  // fallback methods.
  // ----------------------------------------------------------

  /**
   * Spawn a thread on an existing message. Used to contain
   * discussions (raid threads, Buy Frenzy wave threads) without
   * cluttering the main channel.
   *
   * // DISCORD v1
   *
   * Telegram: throws PlatformNotSupportedError.
   *
   * @param {SendResult} parentMessage - The message to create the thread on
   * @param {string} threadName - Thread title
   * @param {Object} [options]
   * @param {number} [options.autoArchive] - Auto-archive after this many minutes (60, 1440, 4320, 10080)
   * @returns {Promise<Channel>} The new thread channel (type: 'thread')
   * @throws {PlatformNotSupportedError} on Telegram
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks thread creation permission
   */
  async createThread(parentMessage, threadName, options) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Assign a bot-managed role to a user. Used for Top Voter,
   * Raid Champion, Diamond Hands, and Premium roles.
   *
   * // DISCORD v1
   *
   * Telegram: no-op (roles don't exist).
   *
   * @param {Guild} guild - The guild
   * @param {User} user - The user to assign the role to
   * @param {string} roleName - Name of the role to assign
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'NOT_FOUND' if role doesn't exist
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks role management permission
   */
  async assignRole(guild, user, roleName) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Remove a bot-managed role from a user.
   *
   * // DISCORD v1
   *
   * Telegram: no-op.
   *
   * @param {Guild} guild - The guild
   * @param {User} user - The user to remove the role from
   * @param {string} roleName - Name of the role to remove
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'NOT_FOUND' if role doesn't exist
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks role management permission
   */
  async removeRole(guild, user, roleName) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Create a new role in the guild. Returns the role ID. Used
   * during auto-setup to create engagement roles (Top Voter,
   * Raid Champion, etc.).
   *
   * // DISCORD v1
   *
   * Telegram: no-op, returns null.
   *
   * @param {Guild} guild - The guild
   * @param {Object} roleSpec
   * @param {string} roleSpec.name - Role name
   * @param {string} [roleSpec.color] - Hex color
   * @param {boolean} [roleSpec.hoist] - Show role members separately in sidebar
   * @param {boolean} [roleSpec.mentionable] - Allow @mentioning this role
   * @returns {Promise<string | null>} Role ID on Discord, null on Telegram
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks role management permission
   */
  async createRole(guild, roleSpec) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Delete a bot-managed role from the guild.
   *
   * // DISCORD v1
   *
   * Telegram: no-op.
   *
   * @param {Guild} guild - The guild
   * @param {string} roleName - Name of the role to delete
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'NOT_FOUND' if role doesn't exist
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks role management permission
   */
  async deleteRole(guild, roleName) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Show a native dropdown selector. Discord renders a real
   * dropdown with optional descriptions and emoji per option.
   * On Telegram, falls back to a button grid for up to 8
   * options or throws if there are too many for buttons.
   *
   * // DISCORD v1 (Telegram has fallback for small option sets)
   *
   * @param {Interaction} interaction - The triggering interaction
   * @param {Object} menu
   * @param {string} menu.id - Select menu identifier (matched by onAction)
   * @param {string} [menu.prompt] - Instruction text above the dropdown
   * @param {SelectOption[]} menu.options - Menu choices (max 25 on Discord)
   * @param {number} [menu.minValues] - Minimum selections required (default 1)
   * @param {number} [menu.maxValues] - Maximum selections allowed (default 1)
   * @param {string} [menu.placeholder] - Placeholder text when nothing selected
   * @returns {Promise<SendResult>}
   * @throws {AdapterError} code 'TOO_MANY_OPTIONS' on Telegram if options > 8
   * @throws {AdapterError} code 'INTERACTION_EXPIRED' if interaction token expired
   */
  async showSelectMenu(interaction, menu) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Upload a custom emoji to the guild. Returns a reference
   * string that can be used inline in messages. Respects
   * Discord's per-guild emoji limit (50 static + 50 animated).
   *
   * // DISCORD v1
   *
   * Telegram: no-op, returns null.
   *
   * @param {Guild} guild - The guild
   * @param {Object} emoji
   * @param {string} emoji.name - Emoji name (alphanumeric + underscores)
   * @param {Buffer} emoji.imageBuffer - Image data (PNG, max 256KB on Discord)
   * @returns {Promise<string | null>} Emoji reference string on Discord, null on Telegram
   * @throws {AdapterError} code 'EMOJI_LIMIT' if guild has reached emoji cap
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks emoji management permission
   */
  async uploadGuildEmoji(guild, emoji) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Post a message with a custom username and avatar, as if it
   * came from a different bot identity. Used for per-token
   * branding on buy alerts — each token's alerts appear under
   * the token's name and logo instead of "Katapult Bot".
   *
   * // DISCORD v1 (uses webhooks)
   *
   * Telegram: sends as the normal bot message (custom identity
   *   is not possible on Telegram).
   *
   * @param {Channel} channel - Target channel
   * @param {Object} message
   * @param {string} message.username - Display name for this message
   * @param {string} [message.avatarUrl] - Avatar image URL
   * @param {MessageContent} message.content - What to post
   * @returns {Promise<SendResult>}
   * @throws {AdapterError} code 'FORBIDDEN' if bot can't manage webhooks in this channel
   */
  async sendWithCustomIdentity(channel, message) {
    throw new Error('Interface method: override in adapter');
  }


  // ----------------------------------------------------------
  // Section 13 — Setup Flow Primitives
  // ----------------------------------------------------------
  //
  // The two-path setup (Auto + Guided) and the welcome embed.
  // When the bot joins a new guild, it posts a welcome card.
  // Admins choose auto-setup (Discord v1: bot creates channels,
  // roles, emoji) or guided setup (step-by-step ephemeral flow).
  // Telegram only supports guided setup.
  // ----------------------------------------------------------

  /**
   * Post the initial welcome embed when the bot is added to a
   * guild. This is the first thing an admin sees. It explains
   * what Katapult does and offers setup paths. The action IDs
   * are passed in so the caller can wire them to onAction handlers.
   *
   * Discord: rich embed with auto-setup + guided-setup + learn-more
   *   buttons. autoSetupAvailable depends on checkBotPermissions.
   * Telegram: simpler welcome message with a "Get Started" button
   *   that opens guided setup only (no auto-setup on Telegram).
   *
   * @param {Guild} guild - The guild/group the bot was added to
   * @param {Object} options
   * @param {boolean} options.autoSetupAvailable - Whether the bot has enough permissions for auto-setup
   * @param {string} options.onAutoSetup - Action ID for the auto-setup button
   * @param {string} options.onGuidedSetup - Action ID for the guided-setup button
   * @param {string} options.onLearnMore - Action ID for the learn-more button
   * @returns {Promise<SendResult>}
   */
  async postGuildWelcomeEmbed(guild, options) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Start a stateful ephemeral flow — a sequence of steps that
   * update a single ephemeral message in place. Used by guided
   * setup to walk the admin through channel selection, feature
   * toggles, and confirmation without creating multiple messages.
   *
   * Returns a handle that can be updated and completed.
   *
   * @param {Interaction} interaction - The interaction that started the flow
   * @param {MessageContent} initialContent - First step content
   * @returns {Promise<EphemeralFlowHandle>}
   * @throws {AdapterError} code 'INTERACTION_EXPIRED' if interaction token expired
   */
  async startEphemeralFlow(interaction, initialContent) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Update the current step of an ephemeral flow. Edits the
   * existing ephemeral message to show the new step content.
   *
   * @param {EphemeralFlowHandle} handle - From startEphemeralFlow
   * @param {MessageContent} newContent - Updated step content
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'FLOW_COMPLETED' if completeEphemeralFlow was already called
   */
  async updateEphemeralFlow(handle, newContent) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Finalize the ephemeral flow. Removes interactive elements,
   * shows a completion state. No further updates are possible.
   *
   * @param {EphemeralFlowHandle} handle - From startEphemeralFlow
   * @param {MessageContent} finalContent - Completion message
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'FLOW_COMPLETED' if already completed
   */
  async completeEphemeralFlow(handle, finalContent) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Execute the auto-setup script that creates channels, roles,
   * and emoji in one shot. Only available on Discord where the
   * bot has sufficient permissions.
   *
   * // DISCORD v1
   *
   * Telegram: throws PlatformNotSupportedError.
   *
   * @param {Guild} guild - The guild to set up
   * @param {Object} config
   * @param {Array<{name: string, type: string}>} [config.createChannels] - Channels to create (e.g. [{name: 'katapult-alerts', type: 'text'}])
   * @param {Array<{name: string, color: string}>} [config.createRoles] - Roles to create
   * @param {Array<{name: string, imageBuffer: Buffer}>} [config.uploadEmoji] - Emoji to upload
   * @returns {Promise<{channelsCreated: Channel[], rolesCreated: string[], emojisUploaded: string[]}>}
   * @throws {PlatformNotSupportedError} on Telegram
   * @throws {AdapterError} code 'FORBIDDEN' if bot lacks required permissions
   */
  async runAutoSetup(guild, config) {
    throw new Error('Interface method: override in adapter');
  }


  // ----------------------------------------------------------
  // Section 14 — Command Registration Primitives
  // ----------------------------------------------------------
  //
  // One source of truth for slash commands. Phase 0B builds the
  // command registry that feeds this. The adapter translates
  // command definitions into platform-specific registrations:
  // Telegram's setMyCommands (simple name list) or Discord's
  // REST API command registration (full schema with options,
  // subcommands, and permissions).
  // ----------------------------------------------------------

  /**
   * Register a global slash command definition. Called at startup
   * for each command the bot supports. Definitions are buffered
   * until syncCommands() flushes them to the platform.
   *
   * @param {Object} definition
   * @param {string} definition.name - Command name (lowercase, no spaces)
   * @param {string} definition.description - Short description (max 100 chars)
   * @param {Array<Object>} [definition.subcommands] - Subcommand definitions
   * @param {Array<Object>} [definition.options] - Command parameters/options
   * @param {string} [definition.permissions] - Required permission string (Discord: 'ADMINISTRATOR')
   * @param {boolean} [definition.guildOnly] - If true, not available in DMs (default true)
   * @returns {void}
   */
  registerCommand(definition) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Register a command that only appears in a specific guild.
   * Used for staging, testing, or guild-specific features.
   *
   * @param {Guild} guild - The guild to register in
   * @param {Object} definition - Same shape as registerCommand's definition
   * @returns {void}
   */
  registerGuildCommand(guild, definition) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Flush all registered command definitions to the platform.
   * Called once at startup after all registerCommand calls.
   *
   * Telegram: calls setMyCommands with the command name list.
   * Discord: PUT to the application commands REST endpoint with
   *   the full schema (options, subcommands, permissions).
   *
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'REGISTRATION_FAILED' if platform rejects the command schema
   */
  async syncCommands() {
    throw new Error('Interface method: override in adapter');
  }


  // ----------------------------------------------------------
  // Section 15 — Adapter Lifecycle Primitives
  // ----------------------------------------------------------
  //
  // Startup, shutdown, and health monitoring. The adapter is
  // initialized once at boot and shut down gracefully when the
  // process exits. Health checks support monitoring dashboards
  // and the internal health-cron service.
  // ----------------------------------------------------------

  /**
   * Initialize the adapter: connect to the platform, fetch the
   * bot's own identity, set up internal event listeners, and
   * prepare for message sending. Must be called before any
   * other method.
   *
   * @param {Object} config
   * @param {string} config.token - Bot token (Telegram or Discord)
   * @param {Object} [config.options] - Platform-specific configuration
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'AUTH_FAILED' if the token is invalid
   * @throws {AdapterError} code 'CONNECTION_FAILED' if the platform is unreachable
   */
  async init(config) {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Graceful shutdown. Flushes any pending live display edits,
   * closes the platform connection, and cleans up listeners.
   * After this call, no other methods should be invoked.
   *
   * @returns {Promise<void>}
   */
  async shutdown() {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Health check for monitoring. Returns the adapter's current
   * connection state, latency, rate limit status, and any
   * recent errors. Used by health-cron and admin dashboards.
   *
   * @returns {Promise<Object>}
   * @property {boolean} connected - Whether the platform connection is alive
   * @property {number} latencyMs - Round-trip latency to the platform API
   * @property {Object} rateLimitState - Current rate limit headroom
   * @property {any[]} errors - Recent errors (last N, adapter decides N)
   */
  async health() {
    throw new Error('Interface method: override in adapter');
  }

  /**
   * Returns which platform this adapter instance connects to.
   * Callers occasionally need to branch for platform-native
   * features (e.g. checking if threads are available before
   * calling createLiveThread). Prefer adapter methods over
   * platform checks — this is an escape hatch, not a pattern.
   *
   * @returns {Platform} 'telegram' or 'discord'
   */
  getPlatform() {
    throw new Error('Interface method: override in adapter');
  }
}


// ============================================================
// Exports
// ============================================================

module.exports = {
  AdapterInterface,
  AdapterError,
  PlatformNotSupportedError,
};
