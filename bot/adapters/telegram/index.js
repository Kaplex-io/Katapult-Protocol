/**
 * Telegram Adapter — Katapult Protocol
 *
 * Implements AdapterInterface from bot/adapters/interface.js as thin
 * wrappers over node-telegram-bot-api.
 *   Task 1a: lifecycle + core messaging (11 methods)
 *   Task 1b: interactions, forms, live display, gallery, DM (18 methods)
 *   Task 1c: event subscriptions, capabilities, Discord v1 stubs
 *
 * Design:
 *   - HTML parse_mode as default (simpler escaping, matches existing code)
 *   - Stateless across calls — no session/wizard state in the adapter
 *   - Rich errors with AdapterError codes and preserved causes
 *   - Action IDs round-trip through Telegram's 64-byte callback_data
 *     limit via bot/lib/short-token.js for oversized payloads
 *
 * @see bot/adapters/interface.js for the full contract and JSDoc types
 */

'use strict';

const TelegramBot = require('node-telegram-bot-api');
const { AdapterInterface, AdapterError, PlatformNotSupportedError } = require('../interface');
const { mintToken } = require('../../lib/short-token');


// ─── Constants ───────────────────────────────────────────────────────

/** Telegram's hard limit on callback_data length in bytes */
const CALLBACK_DATA_MAX_BYTES = 64;

/** Max buttons per row — Telegram hard limit is 8, Discord is 5 */
const MAX_ACTIONS_PER_ROW = 8;

/** Max action rows per message — Telegram allows up to 100, Discord 5.
 *  Using 20 as a sensible ceiling that covers category/theme pickers
 *  (e.g. Core has 8 free + 8 locked theme rows) without risking UI abuse. */
const MAX_ACTION_ROWS = 20;

/** Telegram max text length for sendMessage/editMessageText (4096 chars).
 *  We truncate to 4090 to leave headroom for the ellipsis marker. */
const MAX_MESSAGE_TEXT_LENGTH = 4090;

/** Telegram max caption length for sendPhoto/sendVideo (1024 chars).
 *  We truncate to 1018 to leave headroom for the ellipsis marker. */
const MAX_CAPTION_LENGTH = 1018;

/** Max recent errors to keep for health reporting */
const MAX_RECENT_ERRORS = 10;

/** Auto-delete delay for simulated ephemeral messages (ms) */
const EPHEMERAL_AUTO_DELETE_MS = 10_000;

/** Default timeout for user-input waits (ms) */
const DEFAULT_WAIT_TIMEOUT_MS = 120_000;

/** Minimum interval between live display edits (ms) */
const LIVE_DISPLAY_THROTTLE_MS = 500;

/** Telegram file size limit for sendDocument (bytes) */
const TELEGRAM_FILE_LIMIT_BYTES = 50 * 1024 * 1024; // 50 MB


// ─── TelegramAdapter ─────────────────────────────────────────────────

class TelegramAdapter extends AdapterInterface {

  constructor() {
    super();
    /** @type {TelegramBot|null} */
    this._bot = null;
    /** @type {Object|null} Cached result of getMe() */
    this._botIdentity = null;
    /** @type {boolean} */
    this._initialized = false;
    /** @type {AdapterError[]} FIFO buffer of recent errors for health() */
    this._recentErrors = [];

    // ── Task 1b session tracking state ──────────────────────────────
    /** @type {Map<string, {messageId: string, channelId: string, ephemeral?: boolean}>} Deferred reply placeholders keyed by interaction.id */
    this._deferredReplies = new Map();
    /** @type {Map<string, Object>} Active modal sessions keyed by `${userId}:${modalId}` */
    this._modalSessions = new Map();
    /** @type {Map<string, Object>} Active media upload waits keyed by `${userId}:${channelId}` */
    this._mediaWaitSessions = new Map();
    /** @type {Map<string, Object>} Active text reply waits keyed by `${userId}:${channelId}` */
    this._textWaitSessions = new Map();
    /** @type {Map<string, Object>} Active live display handles keyed by generated handleId */
    this._liveDisplays = new Map();
    /** @type {number} Counter for generating unique handle IDs */
    this._handleCounter = 0;

    // ── Task 1c event handler + registration state ─────────────────
    /** @type {Map<string, Function>} Registered command handlers keyed by command name */
    this._commandHandlers = new Map();
    /** @type {Map<string, Map<string, Function>>} Subcommand handlers: parent -> Map(sub -> handler) */
    this._subcommandHandlers = new Map();
    /** @type {Array<{pattern: string|RegExp, handler: Function}>} Action ID pattern handlers */
    this._actionHandlers = [];
    /** @type {Array<{pattern: string|RegExp, handler: Function}>} Modal submit handlers */
    this._modalSubmitHandlers = [];
    /** @type {Function[]} Member join handlers */
    this._memberJoinHandlers = [];
    /** @type {Function[]} Bot added to guild handlers */
    this._botAddedHandlers = [];
    /** @type {Function[]} Bot removed from guild handlers */
    this._botRemovedHandlers = [];
    /** @type {Function[]} Permissions changed handlers */
    this._permissionsChangedHandlers = [];
    /** @type {Array<{channelId: string, userId: string, handler: Function, expiresAt: number}>} Scoped attachment listeners */
    this._messageAttachmentHandlers = [];
    /** @type {Object[]} Buffered command definitions for syncCommands */
    this._registeredCommands = [];
    /** @type {Map<string, Object[]>} Guild-scoped command definitions keyed by guild ID */
    this._guildRegisteredCommands = new Map();
    /** @type {Map<string, Object>} Active ephemeral flow handles */
    this._ephemeralFlows = new Map();
  }


  // ────────────────────────────────────────────────────────────────────
  // Section 15 — Lifecycle Methods
  // ────────────────────────────────────────────────────────────────────

  /**
   * Initialize the Telegram bot: create the TelegramBot instance,
   * start polling, fetch and cache the bot's identity via getMe().
   *
   * @param {Object} config
   * @param {string} config.token
   * @param {Object} [config.options]
   * @returns {Promise<void>}
   * @throws {AdapterError} code 'AUTH_FAILED' | 'CONNECTION_FAILED'
   */
  async init(config) {
    // Phase 1 bridge: accept an existing TelegramBot instance to avoid
    // double-polling the same token. Task 2f transitions to adapter-owned polling.
    if (config.existingBot) {
      return this._initWithExistingBot(config.existingBot);
    }

    // Standard path: create a new TelegramBot with polling enabled.
    const pollingOpts = {
      polling: true,
      ...(config.options || {}),
    };

    try {
      this._bot = new TelegramBot(config.token, pollingOpts);
    } catch (err) {
      throw new AdapterError('Failed to create TelegramBot instance', {
        platform: 'telegram',
        code: 'CONNECTION_FAILED',
        cause: err,
      });
    }

    // Set up a polling error listener so unhandled poll errors are logged
    this._bot.on('polling_error', (err) => {
      console.error('[TelegramAdapter] polling error:', err.message);
      this._pushError(this._translateError(err, 'CONNECTION_FAILED'));
    });

    // Verify the token by fetching the bot's identity
    try {
      this._botIdentity = await this._bot.getMe();
    } catch (err) {
      const code = err.response?.statusCode === 401 ? 'AUTH_FAILED' : 'CONNECTION_FAILED';
      throw new AdapterError(`Telegram auth failed: ${err.message}`, {
        platform: 'telegram',
        code,
        cause: err,
      });
    }

    // Attach event listeners (shared with _initWithExistingBot path)
    this._attachEventListeners();
    this._initialized = true;
  }

  /**
   * Initialize with an existing TelegramBot instance (Phase 1 bridge).
   * Borrows the legacy bot's instance to avoid double-polling the same
   * token. Event listeners are additive — legacy bot.on() handlers in
   * bot/index.js continue to fire alongside adapter handlers.
   *
   * @param {TelegramBot} existingBot - The legacy bot instance
   * @returns {Promise<void>}
   * @private
   */
  async _initWithExistingBot(existingBot) {
    this._bot = existingBot;

    try {
      this._botIdentity = await this._bot.getMe();
    } catch (err) {
      throw new AdapterError('Shared bot auth check failed', {
        platform: 'telegram',
        code: 'AUTH_FAILED',
        cause: err,
      });
    }

    this._attachEventListeners();
    this._initialized = true;
    console.log('[ADAPTER] Initialized with shared bot instance (Phase 1 bridge mode)');
  }

  /**
   * Attach adapter-level event listeners to the bot instance.
   * Called by both init paths (new bot and shared bot). Listeners
   * are additive — they don't replace existing listeners.
   *
   * @private
   */
  _attachEventListeners() {
    // Internal message router for session tracking (Task 1b) and
    // command dispatch (Task 1c).
    this._bot.on('message', (msg) => {
      this._routeIncomingMessage(msg).catch(e => {
        console.warn('[TG-ADAPTER] message routing error:', e.message);
      });
    });

    // Callback query router — dispatches button clicks to action handlers.
    this._bot.on('callback_query', (query) => {
      this._routeCallbackQuery(query).catch(e => {
        console.warn('[TG-ADAPTER] callback routing error:', e.message);
      });
    });

    // New member join — dispatches to onMemberJoin handlers.
    this._bot.on('new_chat_members', (msg) => {
      if (!msg.new_chat_members) return;
      for (const member of msg.new_chat_members) {
        if (this._botIdentity && member.id === this._botIdentity.id) continue;
        const user = this._buildUser(member);
        const guild = this._buildGuild(msg.chat);
        for (const handler of this._memberJoinHandlers) {
          handler(guild, user).catch(e =>
            console.warn('[TG-ADAPTER] member join handler error:', e.message));
        }
      }
    });

    // Bot status changes — added/removed/permission changes.
    this._bot.on('my_chat_member', (update) => {
      this._routeMyChatMember(update).catch(e => {
        console.warn('[TG-ADAPTER] my_chat_member routing error:', e.message);
      });
    });
  }

  /**
   * Stop polling and clean up. Safe to call if not initialized.
   * @returns {Promise<void>}
   */
  async shutdown() {
    // Graceful shutdown — stop polling if the bot is running
    if (this._bot) {
      try {
        await this._bot.stopPolling();
      } catch (_) {
        // Swallow errors during shutdown — best-effort cleanup
      }
    }
    this._initialized = false;
  }

  /**
   * Health check: connection state, latency via getMe(), and recent errors.
   * @returns {Promise<Object>}
   */
  async health() {
    // Measure round-trip latency with a getMe() call
    const connected = !!this._bot && this._initialized;
    let latencyMs = -1;

    if (connected) {
      const start = Date.now();
      try {
        await this._bot.getMe();
        latencyMs = Date.now() - start;
      } catch (_) {
        latencyMs = -1;
      }
    }

    return {
      connected,
      latencyMs,
      rateLimitState: {}, // Telegram doesn't expose rate limit headroom
      errors: [...this._recentErrors],
    };
  }

  /**
   * @returns {'telegram'}
   */
  getPlatform() {
    return 'telegram';
  }


  // ────────────────────────────────────────────────────────────────────
  // Section 3 — Core Message Primitives
  // ────────────────────────────────────────────────────────────────────

  /**
   * One-shot broadcast. Renders MessageContent as Telegram HTML and
   * sends via sendMessage. No user reply expected.
   *
   * @param {import('../interface').Channel} channel
   * @param {import('../interface').MessageContent} content
   * @returns {Promise<import('../interface').SendResult>}
   */
  async sendAnnouncement(channel, content) {
    // Render platform-neutral content to Telegram HTML + keyboard
    const { text, parse_mode, reply_markup } = this._renderContent(content);

    try {
      const msg = await this._bot.sendMessage(channel.id, text, {
        parse_mode,
        reply_markup,
      });
      return this._recordSendResult(msg);
    } catch (err) {
      throw this._translateError(err, 'UNKNOWN');
    }
  }

  /**
   * Attention-grabbing card with optional image/video and action buttons.
   * If image provided, sends as photo/video with caption. Otherwise falls
   * back to text-only message with keyboard. Caption is passed through
   * as raw HTML (no escaping) since callers typically pre-format it.
   *
   * Note: If content.raw is true on MessageContent-shaped inputs,
   * content.text is used as pre-rendered HTML without escaping.
   * Used for migrating existing platform-specific code.
   *
   * @param {import('../interface').Channel} channel
   * @param {Object} card
   * @param {import('../interface').MediaAttachment} [card.image] - Image or video attachment
   * @param {string} card.caption - Caption text (treated as raw HTML for Telegram)
   * @param {import('../interface').ActionRow[]} [card.actions]
   * @param {string} [card.color] - Ignored on Telegram
   * @param {Object} [card.extraOpts] - Pass-through Telegram-specific options (supports_streaming, etc.)
   * @returns {Promise<import('../interface').SendResult>}
   */
  async sendAlertCard(channel, card) {
    // Build keyboard from actions (if any)
    const reply_markup = card.actions
      ? this._actionsToKeyboard(card.actions)
      : undefined;

    try {
      let msg;

      if (card.image) {
        const mediaSource = card.image.buffer || card.image.url;
        const isVideo = card.image.mimeType?.startsWith('video/');
        const captionText = this._truncateText(card.caption, MAX_CAPTION_LENGTH);

        if (isVideo) {
          // Send as video with caption
          msg = await this._bot.sendVideo(channel.id, mediaSource, {
            caption: captionText,
            parse_mode: 'HTML',
            reply_markup,
            ...(card.extraOpts || {}),
          }, card.image.buffer ? { filename: card.image.filename, contentType: card.image.mimeType } : undefined);
        } else {
          // Send as photo with caption
          msg = await this._bot.sendPhoto(channel.id, mediaSource, {
            caption: captionText,
            parse_mode: 'HTML',
            reply_markup,
          }, card.image.buffer ? { filename: card.image.filename, contentType: card.image.mimeType } : undefined);
        }
      } else {
        // Degraded state: no image, send as text message with keyboard (uses 4096 char limit)
        msg = await this._bot.sendMessage(channel.id, this._truncateText(card.caption, MAX_MESSAGE_TEXT_LENGTH), {
          parse_mode: 'HTML',
          reply_markup,
        });
      }

      return this._recordSendResult(msg);
    } catch (err) {
      throw this._translateError(err, 'UNKNOWN');
    }
  }

  /**
   * Quiet notification. Sends as plain text with notifications silenced.
   * Rich content (fields, thumbnails) flattened to text since Telegram
   * has no embed equivalent.
   *
   * @param {import('../interface').Channel} channel
   * @param {import('../interface').MessageContent} content
   * @returns {Promise<import('../interface').SendResult>}
   */
  async sendNotification(channel, content) {
    // Render content and send quietly (disable_notification)
    const { text, parse_mode, reply_markup } = this._renderContent(content);

    try {
      const msg = await this._bot.sendMessage(channel.id, text, {
        parse_mode,
        reply_markup,
        disable_notification: true,
      });
      return this._recordSendResult(msg);
    } catch (err) {
      throw this._translateError(err, 'UNKNOWN');
    }
  }

  /**
   * Delete a message the bot previously sent.
   *
   * @param {import('../interface').Channel} channel
   * @param {string} messageId
   * @returns {Promise<void>}
   */
  async deleteMessage(channel, messageId) {
    // Telegram's deleteMessage takes chat_id and message_id
    try {
      await this._bot.deleteMessage(channel.id, messageId);
    } catch (err) {
      throw this._translateError(err, 'NOT_FOUND');
    }
  }

  /**
   * Edit a text message by reference. Text-only — for media type
   * changes (text -> photo or vice versa), callers should use
   * deleteMessage + sendAlertCard.
   *
   * @param {import('../interface').Channel} channel
   * @param {string} messageId
   * @param {import('../interface').MessageContent} newContent
   * @returns {Promise<void>}
   */
  async editMessage(channel, messageId, newContent) {
    // Telegram can only edit text into text, not text into photo.
    // If the new content has an image, this is a type mismatch.
    if (newContent.image) {
      throw new AdapterError(
        'Cannot edit a text message to include an image. Use deleteMessage + sendAlertCard instead.',
        { platform: 'telegram', code: 'EDIT_TYPE_MISMATCH' }
      );
    }

    const { text, parse_mode, reply_markup } = this._renderContent(newContent);

    try {
      await this._bot.editMessageText(text, {
        chat_id: channel.id,
        message_id: messageId,
        parse_mode,
        reply_markup,
      });
    } catch (err) {
      throw this._translateError(err, 'NOT_FOUND');
    }
  }

  /**
   * Pin a message in the channel. Used by raid engine and art events.
   *
   * @param {import('../interface').Channel} channel
   * @param {string} messageId
   * @param {Object} [options]
   * @param {boolean} [options.silent]
   * @returns {Promise<void>}
   */
  async pinMessage(channel, messageId, options) {
    // Telegram's pinChatMessage with optional notification suppression
    try {
      await this._bot.pinChatMessage(channel.id, messageId, {
        disable_notification: options?.silent ?? false,
      });
    } catch (err) {
      throw this._translateError(err, 'FORBIDDEN');
    }
  }

  /**
   * Unpin a previously pinned message.
   *
   * @param {import('../interface').Channel} channel
   * @param {string} messageId
   * @returns {Promise<void>}
   */
  async unpinMessage(channel, messageId) {
    // Telegram's unpinChatMessage by specific message_id
    try {
      await this._bot.unpinChatMessage(channel.id, {
        message_id: messageId,
      });
    } catch (err) {
      throw this._translateError(err, 'FORBIDDEN');
    }
  }


  // ────────────────────────────────────────────────────────────────────
  // Section 4 — Interaction Primitives (Task 1b)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Reply visible only to the triggering user. Telegram has no true
   * ephemerals. For callback queries with short text: answerCallbackQuery
   * toast. For rich content or commands: send normally + auto-delete.
   *
   * @param {import('../interface').Interaction} interaction
   * @param {import('../interface').MessageContent} content
   * @returns {Promise<import('../interface').SendResult>}
   */
  async replyEphemeral(interaction, content) {
    // Callback query with short text: use Telegram toast (closest to ephemeral)
    const isCallback = interaction.type === 'callback_query';
    const isShortText = !content.image && !content.actions && !content.fields
      && (content.text || '').length <= 200;

    if (isCallback && isShortText) {
      try {
        await this._bot.answerCallbackQuery(interaction.id, {
          text: content.text?.slice(0, 200) || '',
          show_alert: false,
        });
        // answerCallbackQuery doesn't return a message — synthesize a result
        return {
          messageId: '0',
          channelId: interaction.channel?.id || '0',
          platform: 'telegram',
          timestamp: Date.now(),
        };
      } catch (err) {
        const desc = err.response?.body?.description || '';
        if (desc.includes('query is too old') || desc.includes('expired')) {
          throw new AdapterError('Callback query expired', {
            platform: 'telegram', code: 'INTERACTION_EXPIRED', cause: err,
          });
        }
        throw this._translateError(err, 'UNKNOWN');
      }
    }

    // Rich content or command: send as normal message, auto-delete
    const { text, parse_mode, reply_markup } = this._renderContent(content);
    try {
      const msg = await this._bot.sendMessage(interaction.channel.id, text, {
        parse_mode, reply_markup,
      });
      this._scheduleAutoDelete(interaction.channel.id, msg.message_id, EPHEMERAL_AUTO_DELETE_MS);
      return this._recordSendResult(msg);
    } catch (err) {
      throw this._translateError(err, 'UNKNOWN');
    }
  }

  /**
   * Reply visible to the entire channel. On Telegram this is just a
   * regular sendMessage to the interaction's channel.
   *
   * @param {import('../interface').Interaction} interaction
   * @param {import('../interface').MessageContent} content
   * @returns {Promise<import('../interface').SendResult>}
   */
  async replyPublic(interaction, content) {
    // Public reply: send content to the channel the interaction came from
    return this.sendAnnouncement(interaction.channel, content);
  }

  /**
   * Acknowledge interaction and promise a follow-up. Telegram has no
   * native defer. Sends a "Working on it..." placeholder that followUp()
   * will edit with the real content.
   *
   * @param {import('../interface').Interaction} interaction
   * @param {Object} [options]
   * @param {boolean} [options.ephemeral]
   * @returns {Promise<void>}
   */
  async deferReply(interaction, options) {
    // Send a placeholder message that followUp will edit
    try {
      const msg = await this._bot.sendMessage(
        interaction.channel.id,
        '⏳ Working on it...',
        { parse_mode: 'HTML' }
      );
      this._deferredReplies.set(interaction.id, {
        messageId: String(msg.message_id),
        channelId: String(msg.chat.id),
        ephemeral: options?.ephemeral ?? false,
      });
    } catch (err) {
      throw this._translateError(err, 'UNKNOWN');
    }
  }

  /**
   * Send the real content after a deferReply. Edits the placeholder.
   * If no deferred placeholder found, falls back to a new message.
   *
   * @param {import('../interface').Interaction} interaction
   * @param {import('../interface').MessageContent} content
   * @returns {Promise<import('../interface').SendResult>}
   */
  async followUp(interaction, content) {
    // Look up the deferred placeholder and edit it with real content
    const deferred = this._deferredReplies.get(interaction.id);

    if (deferred) {
      this._deferredReplies.delete(interaction.id);
      const { text, parse_mode, reply_markup } = this._renderContent(content);
      try {
        await this._bot.editMessageText(text, {
          chat_id: deferred.channelId,
          message_id: deferred.messageId,
          parse_mode,
          reply_markup,
        });
        // Auto-delete if the deferred was ephemeral
        if (deferred.ephemeral) {
          this._scheduleAutoDelete(deferred.channelId, deferred.messageId, EPHEMERAL_AUTO_DELETE_MS);
        }
        return {
          messageId: deferred.messageId,
          channelId: deferred.channelId,
          platform: 'telegram',
          timestamp: Date.now(),
        };
      } catch (err) {
        throw this._translateError(err, 'NOT_FOUND');
      }
    }

    // No deferred placeholder — fall back to sending a new message
    return this.sendAnnouncement(interaction.channel, content);
  }

  /**
   * Edit the message the interaction originated from (the one with
   * the button the user clicked). Delegates to editMessage.
   *
   * @param {import('../interface').Interaction} interaction
   * @param {import('../interface').MessageContent} content
   * @returns {Promise<void>}
   */
  async updateInteraction(interaction, content) {
    // Edit the source message (the one containing the clicked button)
    if (!interaction.messageId) {
      throw new AdapterError('No message to update — interaction has no messageId', {
        platform: 'telegram', code: 'NOT_FOUND',
      });
    }
    return this.editMessage(interaction.channel, interaction.messageId, content);
  }

  /**
   * Acknowledge the interaction silently. For callback queries: answers
   * with no text (silences the loading spinner). For commands: no-op.
   *
   * @param {import('../interface').Interaction} interaction
   * @returns {Promise<void>}
   */
  async dismissInteraction(interaction) {
    // For callback queries, answer with no text to dismiss the spinner
    if (interaction.type === 'callback_query') {
      try {
        await this._bot.answerCallbackQuery(interaction.id);
      } catch (err) {
        // Don't throw on expired queries — dismissal is best-effort
        const desc = err.response?.body?.description || '';
        if (!desc.includes('query is too old')) {
          throw this._translateError(err, 'UNKNOWN');
        }
      }
    }
    // For command interactions: no-op (nothing to dismiss)
  }


  // ────────────────────────────────────────────────────────────────────
  // Section 5 — Form Primitives (Task 1b)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Simulate a Discord modal on Telegram via sequential text prompts.
   * Sends each field as a prompt, collects replies one at a time,
   * validates per-field rules, and resolves with all values.
   *
   * @param {import('../interface').Interaction} interaction
   * @param {Object} modal
   * @param {string} modal.id
   * @param {string} modal.title
   * @param {import('../interface').ModalField[]} modal.fields
   * @returns {Promise<import('../interface').ModalSubmission>}
   */
  async showModal(interaction, modal) {
    // Simulate a multi-field modal as sequential Telegram prompts.
    // Each field is sent as a message; user replies are collected and
    // validated one at a time. Session state tracks progress.
    const userId = interaction.user.id;
    const channelId = interaction.channel.id;
    const sessionKey = `${userId}:${modal.id}`;
    const timeout = DEFAULT_WAIT_TIMEOUT_MS;

    // Clean up any prior session for this user+modal
    this._modalSessions.delete(sessionKey);

    const collectedValues = {};
    const fields = modal.fields || [];

    // Send the modal title
    await this._bot.sendMessage(channelId,
      `<b>${this._escapeHtml(modal.title)}</b>\n\nType /cancel to abort.`,
      { parse_mode: 'HTML' }
    );

    // Collect each field sequentially
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      const promptText = field.placeholder
        ? `${this._escapeHtml(field.label)}\n<i>${this._escapeHtml(field.placeholder)}</i>`
        : this._escapeHtml(field.label);

      await this._bot.sendMessage(channelId,
        `<b>${i + 1}/${fields.length}:</b> ${promptText}`,
        { parse_mode: 'HTML' }
      );

      // Register session and wait for reply
      const value = await this._waitForModalField(sessionKey, userId, channelId, field, timeout);
      collectedValues[field.id] = value;
    }

    return {
      interaction: {
        ...interaction,
        id: `modal_submit_${modal.id}_${Date.now()}`,
        modalValues: collectedValues,
      },
      values: collectedValues,
    };
  }

  /**
   * Wait for user to upload a file matching the type filter.
   * Registers a wait session and resolves when a matching attachment
   * arrives, or rejects on timeout.
   *
   * @param {import('../interface').Channel} channel
   * @param {import('../interface').User} user
   * @param {Object} [options]
   * @param {number} [options.timeout]
   * @param {string[]} [options.types]
   * @returns {Promise<import('../interface').MediaAttachment>}
   */
  async waitForMediaAttachment(channel, user, options) {
    // Register a media wait session. The internal message router
    // (_routeIncomingMessage) checks this map and resolves the
    // promise when a matching attachment arrives.
    const sessionKey = `${user.id}:${channel.id}`;
    const timeout = options?.timeout || DEFAULT_WAIT_TIMEOUT_MS;
    const typeFilter = options?.types || [];

    // Clean up any prior session
    this._mediaWaitSessions.delete(sessionKey);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._mediaWaitSessions.delete(sessionKey);
        reject(new AdapterError('Upload timed out', {
          platform: 'telegram', code: 'UPLOAD_TIMEOUT',
        }));
      }, timeout);

      this._mediaWaitSessions.set(sessionKey, {
        typeFilter,
        resolve: (attachment) => {
          clearTimeout(timer);
          this._mediaWaitSessions.delete(sessionKey);
          resolve(attachment);
        },
        reject: (err) => {
          clearTimeout(timer);
          this._mediaWaitSessions.delete(sessionKey);
          reject(err);
        },
      });
    });
  }

  /**
   * Wait for a free-text reply from the user. Optionally sends a
   * prompt first. Validates replies if a validator is provided.
   *
   * @param {import('../interface').Channel} channel
   * @param {import('../interface').User} user
   * @param {Object} [options]
   * @param {number} [options.timeout]
   * @param {Function} [options.validator]
   * @param {string} [options.prompt]
   * @returns {Promise<string>}
   */
  async waitForTextReply(channel, user, options) {
    // Send the prompt if provided, then register a text wait session.
    // The internal message router resolves when the user replies.
    const sessionKey = `${user.id}:${channel.id}`;
    const timeout = options?.timeout || DEFAULT_WAIT_TIMEOUT_MS;

    if (options?.prompt) {
      await this._bot.sendMessage(channel.id, options.prompt, { parse_mode: 'HTML' });
    }

    // Clean up any prior session
    this._textWaitSessions.delete(sessionKey);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._textWaitSessions.delete(sessionKey);
        reject(new AdapterError('Text reply timed out', {
          platform: 'telegram', code: 'INPUT_TIMEOUT',
        }));
      }, timeout);

      this._textWaitSessions.set(sessionKey, {
        validator: options?.validator || null,
        channelId: channel.id,
        resolve: (text) => {
          clearTimeout(timer);
          this._textWaitSessions.delete(sessionKey);
          resolve(text);
        },
        reject: (err) => {
          clearTimeout(timer);
          this._textWaitSessions.delete(sessionKey);
          reject(err);
        },
      });
    });
  }


  // ────────────────────────────────────────────────────────────────────
  // Section 6 — Live Display Primitives (Task 1b)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Post a message and return a handle for rate-limited subsequent edits.
   * The handle tracks throttle state so callers can fire updates freely.
   *
   * @param {import('../interface').Channel} channel
   * @param {import('../interface').MessageContent} initialContent
   * @param {Object} [options]
   * @param {number} [options.maxEditRate]
   * @returns {Promise<import('../interface').LiveDisplayHandle>}
   */
  async startLiveDisplay(channel, initialContent, options) {
    // Send the initial message and create a rate-aware handle
    const result = await this.sendAnnouncement(channel, initialContent);
    const handleId = this._generateHandleId();

    const handle = {
      _id: handleId,
      _messageId: result.messageId,
      _channelId: result.channelId,
      _lastEditAt: 0,
      _pendingEdit: null,
      _pendingTimer: null,
      _closed: false,
    };

    this._liveDisplays.set(handleId, handle);
    return handle;
  }

  /**
   * Edit the live display. Throttles to one edit per 500ms — stores
   * the latest content and flushes at the throttle boundary. Intermediate
   * updates are silently dropped; the final state is guaranteed.
   *
   * @param {import('../interface').LiveDisplayHandle} handle
   * @param {import('../interface').MessageContent} newContent
   * @returns {Promise<void>}
   */
  async updateLiveDisplay(handle, newContent) {
    if (handle._closed) {
      throw new AdapterError('Live display is closed', {
        platform: 'telegram', code: 'DISPLAY_CLOSED',
      });
    }

    const now = Date.now();
    const elapsed = now - handle._lastEditAt;

    if (elapsed >= LIVE_DISPLAY_THROTTLE_MS) {
      // Enough time has passed — edit immediately
      await this._flushLiveDisplayEdit(handle, newContent);
    } else {
      // Too soon — store as pending and schedule a flush
      handle._pendingEdit = newContent;
      if (!handle._pendingTimer) {
        const delay = LIVE_DISPLAY_THROTTLE_MS - elapsed;
        handle._pendingTimer = setTimeout(async () => {
          handle._pendingTimer = null;
          if (handle._pendingEdit && !handle._closed) {
            try {
              await this._flushLiveDisplayEdit(handle, handle._pendingEdit);
              handle._pendingEdit = null;
            } catch (e) {
              console.warn('[TG-ADAPTER] live display flush error:', e.message);
            }
          }
        }, delay);
      }
    }
  }

  /**
   * Finalize the live display. Flushes any pending edit, optionally
   * applies finalContent, strips the keyboard, and marks as closed.
   *
   * @param {import('../interface').LiveDisplayHandle} handle
   * @param {import('../interface').MessageContent} [finalContent]
   * @returns {Promise<void>}
   */
  async endLiveDisplay(handle, finalContent) {
    if (handle._closed) {
      throw new AdapterError('Live display already closed', {
        platform: 'telegram', code: 'DISPLAY_CLOSED',
      });
    }

    // Clear any pending throttled edit
    if (handle._pendingTimer) {
      clearTimeout(handle._pendingTimer);
      handle._pendingTimer = null;
    }

    // Apply final content if provided, otherwise flush pending
    const content = finalContent || handle._pendingEdit;
    if (content) {
      await this._flushLiveDisplayEdit(handle, content);
    }

    // Strip inline keyboard from the final message (signals end of interactive state)
    try {
      await this._bot.editMessageReplyMarkup(
        { inline_keyboard: [] },
        { chat_id: handle._channelId, message_id: handle._messageId }
      );
    } catch (_) {
      // Best-effort — message may already have no keyboard
    }

    handle._closed = true;
    handle._pendingEdit = null;
    this._liveDisplays.delete(handle._id);
  }

  /**
   * Create a thread on a live display message. Telegram has no threads.
   * Returns null per interface contract.
   *
   * @param {import('../interface').Channel} channel
   * @param {string} parentMessageId
   * @param {string} threadName
   * @returns {Promise<null>}
   */
  async createLiveThread(channel, parentMessageId, threadName) {
    // Telegram has no thread support — return null per interface contract
    return null;
  }


  // ────────────────────────────────────────────────────────────────────
  // Section 7 — Gallery Primitives (Task 1b)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Show one page of a paginated gallery. Sends a photo with
   * caption including page indicator, plus navigation buttons.
   *
   * @param {import('../interface').Interaction} interaction
   * @param {Object} page
   * @param {import('../interface').MediaAttachment} page.image
   * @param {string} page.caption
   * @param {number} page.pageIndex
   * @param {number} page.totalPages
   * @param {import('../interface').ActionRow[]} [page.navigationActions]
   * @returns {Promise<import('../interface').SendResult>}
   */
  async sendGalleryItem(interaction, page) {
    // Send a photo with caption and nav buttons. Caption includes page indicator.
    const rawCaption = `📄 ${page.pageIndex + 1}/${page.totalPages}\n\n${page.caption || ''}`;
    const caption = this._truncateText(rawCaption, MAX_CAPTION_LENGTH);
    const reply_markup = page.navigationActions
      ? this._actionsToKeyboard(page.navigationActions)
      : undefined;

    try {
      const photoSource = page.image?.buffer || page.image?.url;
      if (photoSource) {
        const msg = await this._bot.sendPhoto(interaction.channel.id, photoSource, {
          caption,
          parse_mode: 'HTML',
          reply_markup,
        });
        return this._recordSendResult(msg);
      }
      // Fallback: no image, send text-only
      const msg = await this._bot.sendMessage(interaction.channel.id, caption, {
        parse_mode: 'HTML',
        reply_markup,
      });
      return this._recordSendResult(msg);
    } catch (err) {
      throw this._translateError(err, 'UNKNOWN');
    }
  }

  /**
   * Navigate to a different page of an active gallery. Edits the
   * existing gallery message with new image + caption.
   *
   * @param {import('../interface').Interaction} interaction
   * @param {Object} newPage
   * @param {import('../interface').MediaAttachment} newPage.image
   * @param {string} newPage.caption
   * @param {number} newPage.pageIndex
   * @param {number} newPage.totalPages
   * @param {import('../interface').ActionRow[]} [newPage.navigationActions]
   * @returns {Promise<void>}
   */
  async updateGallery(interaction, newPage) {
    // Edit the existing gallery message with new media + caption
    const rawCaption = `📄 ${newPage.pageIndex + 1}/${newPage.totalPages}\n\n${newPage.caption || ''}`;
    const caption = this._truncateText(rawCaption, MAX_CAPTION_LENGTH);
    const reply_markup = newPage.navigationActions
      ? this._actionsToKeyboard(newPage.navigationActions)
      : undefined;

    const photoSource = newPage.image?.buffer || newPage.image?.url;

    if (photoSource && interaction.messageId) {
      // Use editMessageMedia to replace photo + caption + keyboard in one call
      try {
        const media = {
          type: 'photo',
          media: photoSource instanceof Buffer ? 'attach://photo' : photoSource,
          caption,
          parse_mode: 'HTML',
        };
        const opts = {
          chat_id: interaction.channel.id,
          message_id: interaction.messageId,
          reply_markup,
        };
        // For buffers, pass as form data
        if (photoSource instanceof Buffer) {
          await this._bot.editMessageMedia(media, { ...opts, photo: photoSource });
        } else {
          await this._bot.editMessageMedia(media, opts);
        }
      } catch (err) {
        throw this._translateError(err, 'NOT_FOUND');
      }
    } else if (interaction.messageId) {
      // Text-only gallery page — use editMessageText
      try {
        await this._bot.editMessageText(caption, {
          chat_id: interaction.channel.id,
          message_id: interaction.messageId,
          parse_mode: 'HTML',
          reply_markup,
        });
      } catch (err) {
        throw this._translateError(err, 'NOT_FOUND');
      }
    }
  }


  // ────────────────────────────────────────────────────────────────────
  // Section 8 — File Delivery (Task 1b)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Deliver a downloadable file. Sends via sendDocument on Telegram.
   *
   * @param {import('../interface').Interaction} interaction
   * @param {Object} file
   * @param {Buffer} [file.buffer]
   * @param {string} [file.url]
   * @param {string} file.filename
   * @param {string} file.mimeType
   * @returns {Promise<import('../interface').SendResult>}
   */
  async sendDownload(interaction, file) {
    // Send file via sendDocument. Check size limit for buffers.
    if (file.buffer && file.buffer.length > TELEGRAM_FILE_LIMIT_BYTES) {
      throw new AdapterError(
        `File exceeds Telegram's 50MB limit (${Math.round(file.buffer.length / 1024 / 1024)}MB)`,
        { platform: 'telegram', code: 'PAYLOAD_TOO_LARGE' }
      );
    }

    const source = file.buffer || file.url;
    try {
      const msg = await this._bot.sendDocument(interaction.channel.id, source, {},
        file.buffer ? { filename: file.filename, contentType: file.mimeType } : undefined
      );
      return this._recordSendResult(msg);
    } catch (err) {
      throw this._translateError(err, 'UNKNOWN');
    }
  }


  // ────────────────────────────────────────────────────────────────────
  // Section 9 — DM Primitives (Task 1b)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Send an unsolicited DM. On Telegram, user.id doubles as chat_id
   * for private messages. Returns false if the user blocked the bot
   * or hasn't started it (403).
   *
   * @param {import('../interface').User} user
   * @param {import('../interface').MessageContent} content
   * @returns {Promise<boolean>}
   */
  async sendDirectMessage(user, content) {
    // Telegram allows sendMessage to a user ID directly for DMs.
    // Returns true on success, false on 403 (user blocked bot).
    const { text, parse_mode, reply_markup } = this._renderContent(content);
    try {
      await this._bot.sendMessage(user.id, text, { parse_mode, reply_markup });
      return true;
    } catch (err) {
      const statusCode = err.response?.body?.error_code || err.response?.statusCode;
      if (statusCode === 403) {
        return false; // User blocked bot or hasn't started it — not an error
      }
      throw this._translateError(err, 'UNKNOWN');
    }
  }

  /**
   * Check if a user can receive DMs. Telegram has no way to check
   * without sending. Always returns true per interface contract.
   *
   * @param {import('../interface').User} user
   * @returns {Promise<boolean>}
   */
  async canReceiveDirectMessage(user) {
    // Telegram always returns true — no way to pre-check DM availability
    return true;
  }


  // ────────────────────────────────────────────────────────────────────
  // Section 10 — Event Subscription Primitives (Task 1c)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Register a handler for a top-level slash command. Stores in the
   * internal command handler map; _routeIncomingMessage dispatches
   * matching /command messages to the handler.
   *
   * @param {string} commandName
   * @param {Function} handler
   * @returns {void}
   */
  onCommand(commandName, handler) {
    this._commandHandlers.set(commandName.toLowerCase(), handler);
  }

  /**
   * Register a handler for a subcommand under a parent command.
   * E.g. /buybot setup → parent='buybot', sub='setup'.
   *
   * @param {string} parentCommand
   * @param {string} subcommandName
   * @param {Function} handler
   * @returns {void}
   */
  onSubcommand(parentCommand, subcommandName, handler) {
    const parent = parentCommand.toLowerCase();
    if (!this._subcommandHandlers.has(parent)) {
      this._subcommandHandlers.set(parent, new Map());
    }
    this._subcommandHandlers.get(parent).set(subcommandName.toLowerCase(), handler);
  }

  /**
   * Register a handler for button clicks matching a pattern (string
   * prefix or RegExp). First match wins when a callback_query arrives.
   *
   * @param {string|RegExp} actionIdPattern
   * @param {Function} handler
   * @returns {void}
   */
  onAction(actionIdPattern, handler) {
    this._actionHandlers.push({ pattern: actionIdPattern, handler });
  }

  /**
   * Register a handler for modal submissions. Stored for parity with
   * Discord. On Telegram, showModal() returns submissions directly;
   * these handlers fire additionally for event-driven modal flows.
   *
   * @param {string|RegExp} modalIdPattern
   * @param {Function} handler
   * @returns {void}
   */
  onModalSubmit(modalIdPattern, handler) {
    // TODO: review with Claude — Phase 1 refactor will wire specific
    // button-triggered modals to fire these event handlers. Currently
    // showModal returns submissions via its promise; this map is stored
    // but not actively dispatched.
    this._modalSubmitHandlers.push({ pattern: modalIdPattern, handler });
  }

  /**
   * Register an autocomplete resolver. Discord v1 — Telegram has no
   * autocomplete. Stored but never invoked.
   *
   * @param {string} commandName
   * @param {string} parameterName
   * @param {Function} handler
   * @returns {void}
   */
  onAutocomplete(commandName, parameterName, handler) {
    // Telegram has no autocomplete support. Store for API parity but
    // never invoke. Callers use onAction-based pickers as fallback.
  }

  /**
   * Register a context menu action. Discord v1 — Telegram has no
   * context menus. No-op store.
   *
   * @param {string} menuName
   * @param {'user'|'message'} targetType
   * @param {Function} handler
   * @returns {void}
   */
  onContextMenu(menuName, targetType, handler) {
    // Telegram has no context menus. No-op per interface contract.
  }

  /**
   * Register a handler for new member joins. Dispatched by the
   * new_chat_members event listener set up in init().
   *
   * @param {Function} handler
   * @returns {void}
   */
  onMemberJoin(handler) {
    this._memberJoinHandlers.push(handler);
  }

  /**
   * Register a handler for when the bot is added to a group.
   * Dispatched by the my_chat_member listener in init().
   *
   * @param {Function} handler
   * @returns {void}
   */
  onBotAddedToGuild(handler) {
    this._botAddedHandlers.push(handler);
  }

  /**
   * Register a handler for when the bot is removed from a group.
   * Dispatched by the my_chat_member listener in init().
   *
   * @param {Function} handler
   * @returns {void}
   */
  onBotRemovedFromGuild(handler) {
    this._botRemovedHandlers.push(handler);
  }

  /**
   * Register a handler for bot permission changes (admin
   * promotion/demotion). Dispatched by my_chat_member listener.
   *
   * @param {Function} handler
   * @returns {void}
   */
  onPermissionsChanged(handler) {
    this._permissionsChangedHandlers.push(handler);
  }

  /**
   * Register a scoped temporary listener for messages with attachments
   * from a specific user in a specific channel. Auto-removes after
   * timeout or first match. Returns an unsubscribe function.
   *
   * @param {import('../interface').Channel} channel
   * @param {import('../interface').User} user
   * @param {Function} handler
   * @param {Object} [options]
   * @param {number} [options.timeout]
   * @returns {Function} Unsubscribe function
   */
  onMessageWithAttachment(channel, user, handler, options) {
    const timeout = options?.timeout || DEFAULT_WAIT_TIMEOUT_MS;
    const entry = {
      channelId: channel.id,
      userId: user.id,
      handler,
      expiresAt: Date.now() + timeout,
    };
    this._messageAttachmentHandlers.push(entry);

    // Return unsubscribe function
    return () => {
      const idx = this._messageAttachmentHandlers.indexOf(entry);
      if (idx !== -1) this._messageAttachmentHandlers.splice(idx, 1);
    };
  }


  /**
   * Subscribe to every incoming message. Fires AFTER session routing
   * (wait sessions, modal sessions) and command dispatch. Used for
   * catch-all legacy logic (tx verification, wizard uploads, etc.).
   *
   * @param {Function} handler - (msg: Object) => Promise<void>
   * @returns {void}
   */
  onAnyMessage(handler) {
    if (!this._anyMessageHandlers) this._anyMessageHandlers = [];
    this._anyMessageHandlers.push(handler);
  }


  // ────────────────────────────────────────────────────────────────────
  // Section 11 — Platform Capability Primitives (Task 1c)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Look up a channel by platform and ID. Returns null if not found
   * or if the platform doesn't match.
   *
   * @param {import('../interface').Platform} platform
   * @param {string} id
   * @returns {Promise<import('../interface').Channel|null>}
   */
  async resolveChannel(platform, id) {
    if (platform !== 'telegram') return null;
    try {
      const chat = await this._bot.getChat(id);
      return this._buildChannel(chat);
    } catch (_) {
      return null;
    }
  }

  /**
   * Look up a user by platform and ID. Uses getChat on the user's
   * private chat (works for users who've started the bot).
   *
   * @param {import('../interface').Platform} platform
   * @param {string} id
   * @returns {Promise<import('../interface').User|null>}
   */
  async resolveUser(platform, id) {
    if (platform !== 'telegram') return null;
    try {
      const chat = await this._bot.getChat(id);
      if (chat.type !== 'private') return null;
      return this._buildUser(chat);
    } catch (_) {
      return null;
    }
  }

  /**
   * Look up a guild (group/supergroup) by platform and ID.
   *
   * @param {import('../interface').Platform} platform
   * @param {string} id
   * @returns {Promise<import('../interface').Guild|null>}
   */
  async resolveGuild(platform, id) {
    if (platform !== 'telegram') return null;
    try {
      const chat = await this._bot.getChat(id);
      if (chat.type !== 'group' && chat.type !== 'supergroup') return null;
      return this._buildGuild(chat);
    } catch (_) {
      return null;
    }
  }

  /**
   * Check if a user is admin in a guild. Telegram: getChatMember
   * and check for 'creator' or 'administrator' status.
   *
   * @param {import('../interface').Guild} guild
   * @param {import('../interface').User} user
   * @returns {Promise<boolean>}
   */
  async isAdmin(guild, user) {
    try {
      const member = await this._bot.getChatMember(guild.id, user.id);
      return member.status === 'creator' || member.status === 'administrator';
    } catch (_) {
      return false;
    }
  }

  /**
   * Check what permissions the bot has in a guild. Queries the bot's
   * own membership status and privilege flags.
   *
   * @param {import('../interface').Guild} guild
   * @returns {Promise<import('../interface').BotPermissions>}
   */
  async checkBotPermissions(guild) {
    // Query the bot's membership in the group
    const missing = [];
    try {
      const member = await this._bot.getChatMember(guild.id, this._botIdentity.id);
      const isAdmin = member.status === 'administrator' || member.status === 'creator';
      const canPin = isAdmin && (member.can_pin_messages !== false);

      if (!isAdmin) missing.push('administrator status');
      if (!canPin) missing.push('pin messages');

      return {
        canSend: true, // Bot can always send if it's in the group
        canManageRoles: false, // Telegram has no role system
        canManageChannels: false, // Telegram has no sub-channels
        canManageEmojis: false, // Telegram has no guild emoji
        canPinMessages: canPin,
        canAttachFiles: isAdmin || member.status === 'member',
        missing,
      };
    } catch (err) {
      return {
        canSend: false, canManageRoles: false, canManageChannels: false,
        canManageEmojis: false, canPinMessages: false, canAttachFiles: false,
        missing: ['bot not in group'],
      };
    }
  }

  /**
   * Get the current member count for a guild.
   *
   * @param {import('../interface').Guild} guild
   * @returns {Promise<number>}
   */
  async getGuildMemberCount(guild) {
    try {
      return await this._bot.getChatMemberCount(guild.id);
    } catch (err) {
      throw this._translateError(err, 'NOT_FOUND');
    }
  }

  /**
   * Upload media and return a reusable Telegram file_id. Requires a
   * channel context (Telegram needs a chat to upload to). Sends the
   * file to the channel and extracts the file_id from the result.
   *
   * @param {import('../interface').MediaAttachment} media
   * @param {import('../interface').Channel} [channel]
   * @returns {Promise<string>}
   */
  async uploadMedia(media, channel) {
    // Telegram requires a chat context for uploads — no anonymous upload API
    if (!channel) {
      throw new AdapterError('Telegram requires a channel context for media uploads', {
        platform: 'telegram', code: 'CONTEXT_REQUIRED',
      });
    }

    const source = media.buffer || media.url;
    const caption = this._truncateText(media.caption || '', MAX_CAPTION_LENGTH);
    try {
      let msg;
      if (media.mimeType?.startsWith('image/')) {
        msg = await this._bot.sendPhoto(channel.id, source, { caption });
        return msg.photo[msg.photo.length - 1].file_id;
      } else if (media.mimeType?.startsWith('video/')) {
        msg = await this._bot.sendVideo(channel.id, source, { caption });
        return msg.video.file_id;
      } else {
        msg = await this._bot.sendDocument(channel.id, source, { caption });
        return msg.document.file_id;
      }
    } catch (err) {
      throw this._translateError(err, 'UNKNOWN');
    }
  }


  // ────────────────────────────────────────────────────────────────────
  // Section 12 — Discord v1 Primitives (Task 1c)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Create a thread on a message. Telegram has no threads.
   * Throws PlatformNotSupportedError per interface contract.
   *
   * @param {import('../interface').SendResult} parentMessage
   * @param {string} threadName
   * @param {Object} [options]
   * @returns {Promise<import('../interface').Channel>}
   */
  async createThread(parentMessage, threadName, options) {
    throw new PlatformNotSupportedError('createThread', 'telegram');
  }

  /**
   * Assign a role to a user. Telegram has no role system.
   * No-op per interface contract.
   *
   * @param {import('../interface').Guild} guild
   * @param {import('../interface').User} user
   * @param {string} roleName
   * @returns {Promise<void>}
   */
  async assignRole(guild, user, roleName) {
    // Telegram has no role system. No-op per interface contract.
    return;
  }

  /**
   * Remove a role from a user. Telegram has no role system. No-op.
   *
   * @param {import('../interface').Guild} guild
   * @param {import('../interface').User} user
   * @param {string} roleName
   * @returns {Promise<void>}
   */
  async removeRole(guild, user, roleName) {
    // Telegram has no role system. No-op per interface contract.
    return;
  }

  /**
   * Create a role in the guild. Telegram has no roles. Returns null.
   *
   * @param {import('../interface').Guild} guild
   * @param {Object} roleSpec
   * @returns {Promise<string|null>}
   */
  async createRole(guild, roleSpec) {
    // Telegram has no role system. Returns null per interface contract.
    return null;
  }

  /**
   * Delete a role from the guild. Telegram has no roles. No-op.
   *
   * @param {import('../interface').Guild} guild
   * @param {string} roleName
   * @returns {Promise<void>}
   */
  async deleteRole(guild, roleName) {
    // Telegram has no role system. No-op per interface contract.
    return;
  }

  /**
   * Show a select menu. Telegram falls back to a button grid sized
   * to match Discord's native select menu cap (25 options). Throws
   * TOO_MANY_OPTIONS only when the cap is exceeded on both platforms.
   *
   * @param {import('../interface').Interaction} interaction
   * @param {Object} menu
   * @param {string} menu.id
   * @param {string} [menu.prompt]
   * @param {import('../interface').SelectOption[]} menu.options
   * @param {number} [menu.minValues]
   * @param {number} [menu.maxValues]
   * @param {string} [menu.placeholder]
   * @returns {Promise<import('../interface').SendResult>}
   */
  async showSelectMenu(interaction, menu) {
    // Telegram fallback: render as button grid. Cap matches Discord's
    // native select menu limit (25 options) so cross-platform UIs stay
    // consistent. At 2 buttons per row that's 13 rows — well under the
    // 20-row adapter ceiling.
    if (menu.options.length > 25) {
      throw new AdapterError(
        `Select menu has ${menu.options.length} options (max 25)`,
        { platform: 'telegram', code: 'TOO_MANY_OPTIONS' }
      );
    }

    // Build one button per option, 2 per row
    const rows = [];
    for (let i = 0; i < menu.options.length; i += 2) {
      const row = menu.options.slice(i, i + 2).map(opt => ({
        id: `${menu.id}:${opt.value}`,
        label: opt.emoji ? `${opt.emoji} ${opt.label}` : opt.label,
        style: 'secondary',
      }));
      rows.push(row);
    }

    const content = {
      text: menu.prompt || menu.placeholder || 'Select an option:',
      actions: rows,
    };

    return this.replyPublic(interaction, content);
  }

  /**
   * Upload a custom emoji to the guild. Telegram has no guild emoji.
   * Returns null per interface contract.
   *
   * @param {import('../interface').Guild} guild
   * @param {Object} emoji
   * @returns {Promise<string|null>}
   */
  async uploadGuildEmoji(guild, emoji) {
    // Telegram has no per-guild custom emoji. Returns null.
    return null;
  }

  /**
   * Post with a custom identity (username + avatar). Telegram doesn't
   * support custom sender identity. Falls back to sending as the
   * normal bot message.
   *
   * @param {import('../interface').Channel} channel
   * @param {Object} message
   * @param {string} message.username
   * @param {string} [message.avatarUrl]
   * @param {import('../interface').MessageContent} message.content
   * @returns {Promise<import('../interface').SendResult>}
   */
  async sendWithCustomIdentity(channel, message) {
    // Telegram cannot change sender identity. Send as normal bot message.
    // Custom username and avatar are Discord-only (webhook feature).
    return this.sendAnnouncement(channel, message.content);
  }


  // ────────────────────────────────────────────────────────────────────
  // Section 13 — Setup Flow Primitives (Task 1c)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Post the welcome embed when the bot is added to a group.
   * Telegram version: simple message with "Get Started" button
   * (no auto-setup — Telegram can't create channels/roles).
   *
   * @param {import('../interface').Guild} guild
   * @param {Object} options
   * @param {boolean} options.autoSetupAvailable
   * @param {string} options.onAutoSetup
   * @param {string} options.onGuidedSetup
   * @param {string} options.onLearnMore
   * @returns {Promise<import('../interface').SendResult>}
   */
  async postGuildWelcomeEmbed(guild, options) {
    // Telegram: simple welcome message with guided setup button only.
    // Auto-setup is ignored (Telegram can't create structure).
    const content = {
      title: 'Welcome to Katapult!',
      text: 'Katapult powers your token community with buy alerts, art, voting, raids, and more.\n\nTap below to get started.',
      actions: [
        [
          { id: options.onGuidedSetup, label: '🚀 Get Started', style: 'primary' },
          { id: options.onLearnMore, label: '📖 Learn More', style: 'secondary' },
        ],
      ],
    };

    const channel = { id: guild.id, platform: 'telegram', type: 'group' };
    return this.sendAnnouncement(channel, content);
  }

  /**
   * Start a stateful ephemeral flow. On Telegram this is a normal
   * message (not truly ephemeral) that gets edited in place for
   * subsequent steps.
   *
   * @param {import('../interface').Interaction} interaction
   * @param {import('../interface').MessageContent} initialContent
   * @returns {Promise<import('../interface').EphemeralFlowHandle>}
   */
  async startEphemeralFlow(interaction, initialContent) {
    // On Telegram, ephemeral flows are normal messages edited in place.
    // The "ephemeral" semantics only apply on Discord.
    const result = await this.sendAnnouncement(interaction.channel, initialContent);
    const handleId = this._generateHandleId();

    const handle = {
      _id: handleId,
      _messageId: result.messageId,
      _channelId: result.channelId,
      _completed: false,
    };

    this._ephemeralFlows.set(handleId, handle);
    return handle;
  }

  /**
   * Update the current step of an ephemeral flow. Edits the flow's
   * message in place with new content.
   *
   * @param {import('../interface').EphemeralFlowHandle} handle
   * @param {import('../interface').MessageContent} newContent
   * @returns {Promise<void>}
   */
  async updateEphemeralFlow(handle, newContent) {
    if (handle._completed) {
      throw new AdapterError('Ephemeral flow already completed', {
        platform: 'telegram', code: 'FLOW_COMPLETED',
      });
    }
    const channel = { id: handle._channelId, platform: 'telegram', type: 'group' };
    await this.editMessage(channel, handle._messageId, newContent);
  }

  /**
   * Finalize the ephemeral flow. Edits to final content, strips
   * keyboard, marks as completed.
   *
   * @param {import('../interface').EphemeralFlowHandle} handle
   * @param {import('../interface').MessageContent} finalContent
   * @returns {Promise<void>}
   */
  async completeEphemeralFlow(handle, finalContent) {
    if (handle._completed) {
      throw new AdapterError('Ephemeral flow already completed', {
        platform: 'telegram', code: 'FLOW_COMPLETED',
      });
    }

    // Edit to final content
    const channel = { id: handle._channelId, platform: 'telegram', type: 'group' };
    await this.editMessage(channel, handle._messageId, finalContent);

    // Strip inline keyboard
    try {
      await this._bot.editMessageReplyMarkup(
        { inline_keyboard: [] },
        { chat_id: handle._channelId, message_id: handle._messageId }
      );
    } catch (_) {
      // Best-effort keyboard removal
    }

    handle._completed = true;
    this._ephemeralFlows.delete(handle._id);
  }

  /**
   * Execute auto-setup. Telegram doesn't support auto-setup (can't
   * create channels, roles, or emoji). Throws PlatformNotSupportedError.
   *
   * @param {import('../interface').Guild} guild
   * @param {Object} config
   * @returns {Promise<Object>}
   */
  async runAutoSetup(guild, config) {
    throw new PlatformNotSupportedError('runAutoSetup', 'telegram');
  }


  // ────────────────────────────────────────────────────────────────────
  // Section 14 — Command Registration Primitives (Task 1c)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Buffer a command definition for later sync. The definition is
   * stored and flushed to Telegram via setMyCommands in syncCommands().
   *
   * @param {Object} definition
   * @param {string} definition.name
   * @param {string} definition.description
   * @param {Object[]} [definition.subcommands]
   * @param {Object[]} [definition.options]
   * @param {string} [definition.permissions]
   * @param {boolean} [definition.guildOnly]
   * @returns {void}
   */
  registerCommand(definition) {
    // Buffer the definition for syncCommands to flush to Telegram
    this._registeredCommands.push(definition);
  }

  /**
   * Buffer a guild-scoped command. Flushed separately in syncCommands
   * with a per-chat scope parameter.
   *
   * @param {import('../interface').Guild} guild
   * @param {Object} definition
   * @returns {void}
   */
  registerGuildCommand(guild, definition) {
    if (!this._guildRegisteredCommands.has(guild.id)) {
      this._guildRegisteredCommands.set(guild.id, []);
    }
    this._guildRegisteredCommands.get(guild.id).push(definition);
  }

  /**
   * Flush all buffered command definitions to Telegram via setMyCommands.
   * Builds a simple name+description list (Telegram's command registration
   * is minimal compared to Discord's full schema).
   *
   * @returns {Promise<void>}
   */
  async syncCommands() {
    // Build the global command list from buffered definitions
    const globalCmds = this._registeredCommands
      .filter(d => !d.guildOnly || d.guildOnly === undefined)
      .map(d => ({ command: d.name, description: d.description?.slice(0, 256) || d.name }));

    try {
      if (globalCmds.length > 0) {
        await this._bot.setMyCommands(globalCmds, {
          scope: { type: 'default' },
        });
      }

      // Flush guild-scoped commands
      for (const [guildId, defs] of this._guildRegisteredCommands) {
        const guildCmds = defs.map(d => ({
          command: d.name,
          description: d.description?.slice(0, 256) || d.name,
        }));
        await this._bot.setMyCommands(guildCmds, {
          scope: { type: 'chat', chat_id: guildId },
        });
      }
    } catch (err) {
      throw new AdapterError('Failed to sync commands with Telegram', {
        platform: 'telegram', code: 'REGISTRATION_FAILED', cause: err,
      });
    }
  }


  // ────────────────────────────────────────────────────────────────────
  // Private Helpers (Task 1a + Task 1b + Task 1c)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Render platform-neutral MessageContent into Telegram's HTML format.
   * Converts title/text/fields/footer/actions into a single HTML string
   * plus reply_markup for inline keyboard buttons.
   *
   * @param {import('../interface').MessageContent} content
   * @returns {{ text: string, parse_mode: string, reply_markup?: Object }}
   * @private
   */
  _renderContent(content) {
    if (!content) return { text: ' ', parse_mode: 'HTML' };

    // Raw mode: caller has pre-rendered HTML (or Telegram-specific markup).
    // Skip all escaping and structural rendering. Still apply actions/keyboard.
    // Used for migrating existing platform-specific code. For new code, prefer
    // structured content (text + title + fields + actions) which renders on all platforms.
    if (content.raw === true) {
      const result = {
        text: this._truncateText(content.text || ' ', MAX_MESSAGE_TEXT_LENGTH),
        parse_mode: 'HTML',
      };
      if (content.actions && content.actions.length > 0) {
        result.reply_markup = this._actionsToKeyboard(content.actions);
      }
      return result;
    }

    const parts = [];

    // Title renders as bold first line
    if (content.title) {
      parts.push(`<b>${this._escapeHtml(content.title)}</b>`);
    }

    // Body text
    if (content.text) {
      parts.push(this._escapeHtml(content.text));
    }

    // Fields render as a labeled list (inline flag ignored on Telegram)
    if (content.fields && content.fields.length > 0) {
      const fieldLines = content.fields.map(
        f => `<b>${this._escapeHtml(f.name)}:</b> ${this._escapeHtml(f.value)}`
      );
      parts.push(fieldLines.join('\n'));
    }

    // Footer renders as italic
    if (content.footer) {
      parts.push(`\n<i>${this._escapeHtml(content.footer)}</i>`);
    }

    // color and thumbnailUrl are ignored on Telegram
    // image is not rendered in text — caller uses sendAlertCard for images

    const result = {
      text: this._truncateText(parts.join('\n') || ' ', MAX_MESSAGE_TEXT_LENGTH),
      parse_mode: 'HTML',
    };

    // Convert actions to inline keyboard
    if (content.actions && content.actions.length > 0) {
      result.reply_markup = this._actionsToKeyboard(content.actions);
    }

    return result;
  }

  /**
   * Truncate text to stay within Telegram's length limits.
   * Appends "…" to indicate truncation so the user knows content was cut.
   * @param {string} text
   * @param {number} maxLength
   * @returns {string}
   * @private
   */
  _truncateText(text, maxLength) {
    if (!text || typeof text !== 'string') return text;
    if (text.length <= maxLength) return text;
    console.warn(`[TG-ADAPTER] Truncating text from ${text.length} to ${maxLength} chars`);

    // Leave headroom for the ellipsis + any closing tags we need to append.
    const target = Math.max(0, maxLength - 64);
    let sliced = text.slice(0, target);

    // If the slice ends inside a tag ("<" opened after the last ">"), trim back
    // so we don't leave a half-written tag that Telegram will reject.
    const lastOpen = sliced.lastIndexOf('<');
    const lastClose = sliced.lastIndexOf('>');
    if (lastOpen > lastClose) sliced = sliced.slice(0, lastOpen);

    // Track which tags are still open at the cut point, then close them.
    const openStack = [];
    const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*?(\/?)>/g;
    let m;
    while ((m = tagRe.exec(sliced)) !== null) {
      const name = m[2].toLowerCase();
      const isClose = m[1] === '/';
      const isSelfClose = m[3] === '/';
      if (isSelfClose) continue;
      if (isClose) {
        for (let i = openStack.length - 1; i >= 0; i--) {
          if (openStack[i] === name) { openStack.splice(i, 1); break; }
        }
      } else {
        openStack.push(name);
      }
    }

    let result = sliced + '…';
    for (let i = openStack.length - 1; i >= 0; i--) {
      result += `</${openStack[i]}>`;
    }
    return result;
  }

  /**
   * Convert ActionRow[] to Telegram's inline_keyboard format.
   * Each Action becomes a Telegram inline keyboard button.
   * Link-style actions use { text, url }; callback actions use
   * { text, callback_data }. Oversized callback_data strings are
   * shortened via bot/lib/short-token.js to stay within Telegram's
   * 64-byte limit.
   *
   * @param {import('../interface').ActionRow[]} actions
   * @returns {{ inline_keyboard: Object[][] }}
   * @throws {AdapterError} code 'INVALID_ACTIONS' if rows/buttons exceed limits
   * @private
   */
  _actionsToKeyboard(actions) {
    if (actions.length > MAX_ACTION_ROWS) {
      throw new AdapterError(
        `Too many action rows: ${actions.length} (max ${MAX_ACTION_ROWS})`,
        { platform: 'telegram', code: 'INVALID_ACTIONS' }
      );
    }

    const keyboard = actions.map((row, rowIdx) => {
      if (row.length > MAX_ACTIONS_PER_ROW) {
        throw new AdapterError(
          `Too many actions in row ${rowIdx}: ${row.length} (max ${MAX_ACTIONS_PER_ROW})`,
          { platform: 'telegram', code: 'INVALID_ACTIONS' }
        );
      }

      return row.map(action => {
        // Disabled buttons: Telegram has no native disabled state.
        // Prefix label with ⛔ and still include callback_data —
        // handler must check disabled state via the registry.
        const label = action.disabled ? `⛔ ${action.label}` : action.label;

        // Link-style buttons open a URL in the browser
        if (action.style === 'link' && action.url) {
          return { text: label, url: action.url };
        }

        // Callback buttons carry the action ID as callback_data.
        // If the ID exceeds 64 bytes, mint a short token.
        let callbackData = action.id;
        if (Buffer.byteLength(callbackData, 'utf8') > CALLBACK_DATA_MAX_BYTES) {
          callbackData = mintToken(callbackData);
        }

        return { text: label, callback_data: callbackData };
      });
    });

    return { inline_keyboard: keyboard };
  }

  /**
   * Escape HTML-sensitive characters for Telegram's HTML parse mode.
   * Escapes &, <, >, and " to their HTML entity equivalents.
   *
   * This is the adapter's own clean implementation — the codebase has
   * 9 duplicate copies of escapeHtml that Phase 1 will consolidate.
   *
   * @param {string} text
   * @returns {string}
   * @private
   */
  _escapeHtml(text) {
    if (!text) return '';
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /**
   * Translate a Telegram SDK error into an AdapterError with the
   * appropriate code. Maps HTTP status codes and error descriptions
   * to semantic error codes. Pushes the error onto _recentErrors.
   *
   * @param {Error} err - The original Telegram SDK error
   * @param {string} defaultCode - Fallback error code if no specific match
   * @returns {AdapterError}
   * @private
   */
  _translateError(err, defaultCode) {
    let code = defaultCode || 'UNKNOWN';

    // Telegram SDK wraps API errors in err.response.body
    const statusCode = err.response?.body?.error_code || err.response?.statusCode;
    const description = err.response?.body?.description || err.message || '';

    if (statusCode === 403) {
      code = 'FORBIDDEN';
    } else if (statusCode === 429) {
      code = 'RATE_LIMITED';
    } else if (description.includes('not found') || description.includes('chat not found')
            || description.includes('message to delete not found')) {
      code = 'NOT_FOUND';
    } else if (err.message?.includes('ETIMEDOUT') || err.message?.includes('ECONNREFUSED')) {
      code = 'CONNECTION_FAILED';
    }

    const adapterErr = new AdapterError(
      `Telegram API error: ${description || err.message}`,
      { platform: 'telegram', code, cause: err }
    );

    this._pushError(adapterErr);
    return adapterErr;
  }

  /**
   * Normalize a Telegram send result into a platform-neutral SendResult.
   *
   * @param {Object} msg - Telegram's send result ({ chat, message_id, date, ... })
   * @returns {import('../interface').SendResult}
   * @private
   */
  _recordSendResult(msg) {
    return {
      messageId: String(msg.message_id),
      channelId: String(msg.chat.id),
      platform: 'telegram',
      timestamp: msg.date * 1000, // Telegram uses unix seconds, we use ms
    };
  }

  /**
   * Push an error onto the recent errors buffer, capped at MAX_RECENT_ERRORS.
   * FIFO — oldest errors drop off when the buffer is full.
   *
   * @param {AdapterError} err
   * @private
   */
  _pushError(err) {
    this._recentErrors.push(err);
    if (this._recentErrors.length > MAX_RECENT_ERRORS) {
      this._recentErrors.shift();
    }
  }


  // ── Task 1b Private Helpers ───────────────────────────────────────

  /**
   * Schedule an auto-delete for simulated ephemeral messages.
   * Best-effort — swallows delete failures (message may already be gone).
   *
   * @param {string} channelId
   * @param {string|number} messageId
   * @param {number} delayMs
   * @private
   */
  _scheduleAutoDelete(channelId, messageId, delayMs) {
    setTimeout(async () => {
      try {
        await this._bot.deleteMessage(channelId, messageId);
      } catch (_) {
        // Best-effort — message may have been manually deleted
      }
    }, delayMs);
  }

  /**
   * Internal message router for adapter session tracking. Checks
   * incoming messages against active modal, text-wait, and media-wait
   * sessions and dispatches to the appropriate session handler.
   *
   * Returns true if the message was consumed by a session, false if
   * it should continue through to other listeners (Task 1c event subs).
   *
   * @param {Object} msg - Raw Telegram message object
   * @returns {Promise<boolean>}
   * @private
   */
  async _routeIncomingMessage(msg) {
    if (!msg.from) return false;
    const userId = String(msg.from.id);
    const channelId = String(msg.chat.id);
    const sessionKey = `${userId}:${channelId}`;

    // 1. Check active modal sessions (keyed by userId:modalId, but
    //    we iterate since channel isn't part of the modal key)
    for (const [key, session] of this._modalSessions.entries()) {
      if (key.startsWith(`${userId}:`)) {
        if (msg.text === '/cancel') {
          session.reject(new AdapterError('Modal cancelled by user', {
            platform: 'telegram', code: 'MODAL_DISMISSED',
          }));
          this._modalSessions.delete(key);
          return true;
        }
        if (msg.text && session.onReply) {
          session.onReply(msg.text);
          return true;
        }
      }
    }

    // 2. Check active text-wait sessions
    const textSession = this._textWaitSessions.get(sessionKey);
    if (textSession && msg.text) {
      if (textSession.validator) {
        const result = textSession.validator(msg.text);
        if (result === true) {
          textSession.resolve(msg.text);
        } else {
          // Validator returned error string — re-prompt
          const errorMsg = typeof result === 'string' ? result : 'Invalid input, please try again.';
          await this._bot.sendMessage(channelId, errorMsg, { parse_mode: 'HTML' });
          // Session stays active — user can retry
        }
      } else {
        textSession.resolve(msg.text);
      }
      return true;
    }

    // 3. Check active media-wait sessions
    const mediaSession = this._mediaWaitSessions.get(sessionKey);
    if (mediaSession && (msg.photo || msg.video || msg.document)) {
      try {
        const attachment = await this._extractAttachment(msg);
        if (!attachment) return false;

        // Check type filter
        if (mediaSession.typeFilter.length > 0) {
          const matches = mediaSession.typeFilter.some(
            prefix => attachment.mimeType.startsWith(prefix)
          );
          if (!matches) return false; // Keep waiting for a matching attachment
        }

        mediaSession.resolve(attachment);
      } catch (err) {
        mediaSession.reject(new AdapterError('Failed to process attachment', {
          platform: 'telegram', code: 'UNKNOWN', cause: err,
        }));
      }
      return true;
    }

    // 4. Check scoped attachment handlers (onMessageWithAttachment)
    if (msg.photo || msg.video || msg.document) {
      const now = Date.now();
      // Clean up expired handlers
      this._messageAttachmentHandlers = this._messageAttachmentHandlers.filter(h => h.expiresAt > now);
      for (let i = 0; i < this._messageAttachmentHandlers.length; i++) {
        const h = this._messageAttachmentHandlers[i];
        if (h.userId === userId && h.channelId === channelId) {
          try {
            const attachment = await this._extractAttachment(msg);
            if (attachment) {
              this._messageAttachmentHandlers.splice(i, 1);
              await h.handler(attachment);
              return true;
            }
          } catch (e) {
            console.warn('[TG-ADAPTER] attachment handler error:', e.message);
          }
        }
      }
    }

    // 5. Check if this is a command message and dispatch to registered handlers
    if (msg.text && msg.text.startsWith('/')) {
      const handled = await this._dispatchCommand(msg, userId, channelId);
      if (handled) return true;
    }

    // 6. Fire catch-all onAnyMessage handlers (for legacy session routing:
    //    tx verification, wizard uploads, custom threshold input, etc.)
    if (this._anyMessageHandlers) {
      for (const handler of this._anyMessageHandlers) {
        try {
          await handler(msg);
        } catch (e) {
          console.warn('[TG-ADAPTER] onAnyMessage handler error:', e.message);
        }
      }
    }

    return false;
  }

  /**
   * Wait for a single modal field reply. Registers a temporary session
   * handler and resolves when the user replies with valid input.
   *
   * @param {string} sessionKey - Modal session key (userId:modalId)
   * @param {string} userId
   * @param {string} channelId
   * @param {import('../interface').ModalField} field
   * @param {number} timeout
   * @returns {Promise<string>}
   * @private
   */
  _waitForModalField(sessionKey, userId, channelId, field, timeout) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._modalSessions.delete(sessionKey);
        reject(new AdapterError('Modal timed out', {
          platform: 'telegram', code: 'MODAL_TIMEOUT',
        }));
      }, timeout);

      const onReply = async (text) => {
        // Validate field rules
        if (field.required !== false && (!text || text.trim().length === 0)) {
          await this._bot.sendMessage(channelId, 'This field is required. Please enter a value.');
          return; // Keep waiting
        }
        if (field.minLength && text.length < field.minLength) {
          await this._bot.sendMessage(channelId,
            `Too short — minimum ${field.minLength} characters.`);
          return;
        }
        if (field.maxLength && text.length > field.maxLength) {
          await this._bot.sendMessage(channelId,
            `Too long — maximum ${field.maxLength} characters.`);
          return;
        }

        // Valid — resolve and clean up
        clearTimeout(timer);
        this._modalSessions.delete(sessionKey);
        resolve(text.trim());
      };

      this._modalSessions.set(sessionKey, {
        onReply,
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
  }

  /**
   * Extract a MediaAttachment from a Telegram message with file content.
   * Handles photo (picks largest), video, and document message types.
   * Downloads the file via getFileLink.
   *
   * @param {Object} msg - Telegram message with attachment
   * @returns {Promise<import('../interface').MediaAttachment|null>}
   * @private
   */
  async _extractAttachment(msg) {
    let fileId, mimeType, filename;

    if (msg.photo && msg.photo.length > 0) {
      // Pick the largest photo size (last in the array)
      const largest = msg.photo[msg.photo.length - 1];
      fileId = largest.file_id;
      mimeType = 'image/jpeg'; // Telegram photos are always JPEG
      filename = `photo_${fileId}.jpg`;
    } else if (msg.video) {
      fileId = msg.video.file_id;
      mimeType = msg.video.mime_type || 'video/mp4';
      filename = msg.video.file_name || `video_${fileId}.mp4`;
    } else if (msg.document) {
      fileId = msg.document.file_id;
      mimeType = msg.document.mime_type || 'application/octet-stream';
      filename = msg.document.file_name || `file_${fileId}`;
    } else {
      return null;
    }

    // Download file via Telegram's getFileLink
    const fileUrl = await this._bot.getFileLink(fileId);
    const response = await fetch(fileUrl);
    const buffer = Buffer.from(await response.arrayBuffer());

    return {
      buffer,
      filename,
      mimeType,
      caption: msg.caption || undefined,
    };
  }

  /**
   * Flush a live display edit immediately. Updates the message text
   * and records the edit timestamp for throttle tracking.
   *
   * @param {Object} handle - LiveDisplayHandle internal
   * @param {import('../interface').MessageContent} content
   * @returns {Promise<void>}
   * @private
   */
  async _flushLiveDisplayEdit(handle, content) {
    const { text, parse_mode, reply_markup } = this._renderContent(content);
    await this._bot.editMessageText(text, {
      chat_id: handle._channelId,
      message_id: handle._messageId,
      parse_mode,
      reply_markup,
    });
    handle._lastEditAt = Date.now();
  }

  /**
   * Generate a unique handle ID for live display tracking.
   * Simple counter — no persistence needed since handles are
   * ephemeral within a single bot process lifecycle.
   *
   * @returns {string}
   * @private
   */
  _generateHandleId() {
    this._handleCounter += 1;
    return `ld_${this._handleCounter}`;
  }


  // ── Task 1c Private Helpers ───────────────────────────────────────

  /**
   * Route an incoming callback_query to the matching action handler.
   * Builds an Interaction from the query and dispatches to the first
   * matching pattern in _actionHandlers.
   *
   * @param {Object} query - Raw Telegram callback_query object
   * @returns {Promise<void>}
   * @private
   */
  async _routeCallbackQuery(query) {
    if (!query.data) return;

    const actionId = query.data;
    const interaction = this._buildActionInteraction(query);

    // Find the first matching action handler
    for (const { pattern, handler } of this._actionHandlers) {
      const matches = (typeof pattern === 'string')
        ? actionId.startsWith(pattern)
        : pattern.test(actionId);

      if (matches) {
        // Parse customData: everything after the prefix
        if (typeof pattern === 'string') {
          interaction.customData = actionId.slice(pattern.length);
        } else {
          const m = actionId.match(pattern);
          interaction.customData = m ? m[0] : actionId;
        }

        try {
          await handler(interaction);
        } catch (e) {
          console.error(`[CB-ROUTE] handler threw for data="${actionId}":`, e.message, e.stack);
        }
        return;
      }
    }

    // No handler matched — silently acknowledge to prevent spinner
    try {
      await this._bot.answerCallbackQuery(query.id);
    } catch (_) {
      // Best-effort
    }
  }

  /**
   * Route my_chat_member updates to bot-added, bot-removed, or
   * permissions-changed handlers based on the status transition.
   *
   * @param {Object} update - Raw Telegram ChatMemberUpdated object
   * @returns {Promise<void>}
   * @private
   */
  async _routeMyChatMember(update) {
    const oldStatus = update.old_chat_member?.status;
    const newStatus = update.new_chat_member?.status;
    const chat = update.chat;

    if (!chat || !newStatus) return;
    const guild = this._buildGuild(chat);

    // Bot added to group: was left/kicked, now member/admin
    if ((oldStatus === 'left' || oldStatus === 'kicked' || !oldStatus)
        && (newStatus === 'member' || newStatus === 'administrator')) {
      for (const handler of this._botAddedHandlers) {
        await handler(guild).catch(e =>
          console.warn('[TG-ADAPTER] bot-added handler error:', e.message));
      }
      return;
    }

    // Bot removed from group: now left or kicked
    if (newStatus === 'left' || newStatus === 'kicked') {
      for (const handler of this._botRemovedHandlers) {
        await handler(guild).catch(e =>
          console.warn('[TG-ADAPTER] bot-removed handler error:', e.message));
      }
      return;
    }

    // Admin promotion/demotion: status changed between member and administrator
    if ((oldStatus === 'member' && newStatus === 'administrator')
        || (oldStatus === 'administrator' && newStatus === 'member')) {
      const perms = await this.checkBotPermissions(guild);
      for (const handler of this._permissionsChangedHandlers) {
        await handler(guild, perms).catch(e =>
          console.warn('[TG-ADAPTER] permissions-changed handler error:', e.message));
      }
    }
  }

  /**
   * Dispatch a /command message to the appropriate command or
   * subcommand handler. Parses the command name, strips @BotUsername
   * suffix, and extracts arguments.
   *
   * @param {Object} msg - Raw Telegram message
   * @param {string} userId
   * @param {string} channelId
   * @returns {Promise<boolean>} true if dispatched
   * @private
   */
  async _dispatchCommand(msg, userId, channelId) {
    // Parse command: /command@BotName arg1 arg2 → command, [arg1, arg2]
    const match = msg.text.match(/^\/([a-zA-Z0-9_]+)(?:@\S+)?\s*(.*)?$/);
    if (!match) return false;

    const commandName = match[1].toLowerCase();
    const argsString = (match[2] || '').trim();
    const args = argsString ? argsString.split(/\s+/) : [];

    // Check for subcommand handler first: /parent sub args...
    const subHandlers = this._subcommandHandlers.get(commandName);
    if (subHandlers && args.length > 0) {
      const subName = args[0].toLowerCase();
      const subHandler = subHandlers.get(subName);
      if (subHandler) {
        const interaction = this._buildCommandInteraction(msg, commandName, args.slice(1));
        interaction.subcommand = subName;
        await subHandler(interaction);
        return true;
      }
    }

    // Check for top-level command handler
    const handler = this._commandHandlers.get(commandName);
    if (handler) {
      const interaction = this._buildCommandInteraction(msg, commandName, args);
      await handler(interaction);
      return true;
    }

    return false;
  }

  /**
   * Build a platform-neutral Interaction from a Telegram command message.
   *
   * @param {Object} msg - Raw Telegram message
   * @param {string} commandName - Parsed command name
   * @param {string[]} args - Remaining arguments after command
   * @returns {import('../interface').Interaction}
   * @private
   */
  _buildCommandInteraction(msg, commandName, args) {
    return {
      platform: 'telegram',
      id: `cmd_${msg.message_id}_${Date.now()}`,
      type: 'command',
      user: this._buildUser(msg.from),
      channel: this._buildChannel(msg.chat),
      guild: (msg.chat.type === 'group' || msg.chat.type === 'supergroup')
        ? this._buildGuild(msg.chat) : undefined,
      customData: args.join(' ') || undefined,
      commandName,
      args,
      _rawMessage: msg,
    };
  }

  /**
   * Build a platform-neutral Interaction from a Telegram callback_query.
   * Captures the source message for updateInteraction.
   *
   * @param {Object} query - Raw Telegram callback_query
   * @returns {import('../interface').Interaction}
   * @private
   */
  _buildActionInteraction(query) {
    const chat = query.message?.chat || {};
    return {
      platform: 'telegram',
      id: query.id,
      type: 'callback_query',
      user: this._buildUser(query.from),
      channel: this._buildChannel(chat),
      guild: (chat.type === 'group' || chat.type === 'supergroup')
        ? this._buildGuild(chat) : undefined,
      customData: query.data || '',
      messageId: query.message ? String(query.message.message_id) : undefined,
      _rawQuery: query,
    };
  }

  /**
   * Build a platform-neutral User object from a Telegram user.
   *
   * @param {Object} tgUser - Telegram user object
   * @returns {import('../interface').User}
   * @private
   */
  _buildUser(tgUser) {
    return {
      platform: 'telegram',
      id: String(tgUser.id),
      username: tgUser.username || undefined,
      displayName: tgUser.first_name || tgUser.username || 'Unknown',
      isBot: tgUser.is_bot || false,
    };
  }

  /**
   * Build a platform-neutral Channel object from a Telegram chat.
   *
   * @param {Object} chat - Telegram chat object
   * @returns {import('../interface').Channel}
   * @private
   */
  _buildChannel(chat) {
    const typeMap = {
      private: 'dm',
      group: 'group',
      supergroup: 'group',
      channel: 'channel',
    };
    return {
      platform: 'telegram',
      id: String(chat.id),
      type: typeMap[chat.type] || 'group',
      name: chat.title || chat.username || undefined,
    };
  }

  /**
   * Build a platform-neutral Guild object from a Telegram group chat.
   *
   * @param {Object} chat - Telegram chat object (group or supergroup)
   * @returns {import('../interface').Guild}
   * @private
   */
  _buildGuild(chat) {
    return {
      platform: 'telegram',
      id: String(chat.id),
      name: chat.title || 'Unknown Group',
    };
  }
}


// ─── Exports ─────────────────────────────────────────────────────────

module.exports = { TelegramAdapter };
