// bot/demos/runner.js
// Async demo runner. Consumes scene async generators, honors per-step
// delays, caches Telegram file_ids across runs, and cancels cleanly on
// /demo stop or a new /demo invocation.
//
// Step shape (arrays, yielded by async generators):
//   [delay, 'send_text',    text]
//   [delay, 'send_photo',   assetPath, caption?, ref?]
//   [delay, 'pause',        seconds]
//   [delay, 'send_card',    cardType, cardData]        // Commit 2+
//   [delay, 'edit_text',    ref, newText]              // Commit 2+
//   [delay, 'edit_caption', ref, newCaption]           // Commit 2+

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const ASSETS_DIR = path.join(__dirname, 'assets');
const CACHE_PATH = path.join(__dirname, 'file_id_cache.json');

class NotImplementedError extends Error {
  constructor(action) {
    super(`demo action '${action}' not implemented in Commit 1`);
    this.name = 'NotImplementedError';
  }
}

class DemoRunner {
  constructor(bot) {
    this.bot = bot;
    this.activeSessions = new Map();  // chatId -> session object
    this.messageRefs = new Map();     // chatId -> { [ref]: msg }
    this.fileIdCache = this._loadCacheSync();
  }

  // ---------- file_id cache ----------

  _loadCacheSync() {
    try {
      if (!fs.existsSync(CACHE_PATH)) return {};
      return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) || {};
    } catch (e) {
      console.warn('[DEMO] file_id cache load failed; starting fresh:', e.message);
      return {};
    }
  }

  _saveCache() {
    // fire-and-forget — cache is advisory, not critical state
    fsp.writeFile(CACHE_PATH, JSON.stringify(this.fileIdCache, null, 2), 'utf8')
      .catch(e => console.warn('[DEMO] file_id cache save failed:', e.message));
  }

  // ---------- public API ----------

  isRunning(chatId) {
    const s = this.activeSessions.get(chatId);
    return !!s && !s.done;
  }

  async run(chatId, sceneGenerator, context) {
    await this.cancel(chatId, { notify: false });
    const session = {
      cancelled: false,
      done: false,
      abortSleeps: [],
      promise: null,
    };
    this.activeSessions.set(chatId, session);
    this.messageRefs.set(chatId, {});
    session.promise = this._runInner(chatId, sceneGenerator, context, session);
    return session.promise;
  }

  async cancel(chatId, { notify = true } = {}) {
    const session = this.activeSessions.get(chatId);
    if (!session || session.done) return false;
    session.cancelled = true;
    for (const abort of session.abortSleeps.splice(0)) abort();
    try { await session.promise; } catch (_) { /* swallow */ }
    if (notify) {
      try { await this.bot.sendMessage(chatId, 'demo cancelled.'); }
      catch (e) { console.warn('[DEMO] cancelled notify failed:', e.message); }
    }
    return true;
  }

  // ---------- core loop ----------

  async _runInner(chatId, sceneGenerator, context, session) {
    try {
      for await (const step of sceneGenerator) {
        if (session.cancelled) break;
        if (!Array.isArray(step) || step.length < 2) {
          console.warn('[DEMO] malformed step (expected [delay, action, ...]):', step);
          continue;
        }
        const [delay, action, ...args] = step;
        const delaySec = Number(delay) || 0;
        if (delaySec > 0) {
          await this._sleep(delaySec * 1000, session);
          if (session.cancelled) break;
        }
        try {
          await this.dispatch(chatId, action, args);
        } catch (e) {
          if (e instanceof NotImplementedError) {
            console.warn('[DEMO]', e.message);
            continue;
          }
          throw e;
        }
      }
    } catch (e) {
      console.error('[DEMO] scene crashed:', e.message);
      try { await this.bot.sendMessage(chatId, '⚠️ demo error: ' + e.message); }
      catch (_) { /* swallow */ }
    } finally {
      session.done = true;
      this.activeSessions.delete(chatId);
      this.messageRefs.delete(chatId);
    }
  }

  _sleep(ms, session) {
    return new Promise(resolve => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      const id = setTimeout(done, ms);
      const abort = () => { clearTimeout(id); done(); };
      session.abortSleeps.push(abort);
    });
  }

  // ---------- action dispatch ----------

  async dispatch(chatId, action, args) {
    switch (action) {
      case 'send_text':    return this._actSendText(chatId, args);
      case 'send_photo':   return this._actSendPhoto(chatId, args);
      case 'pause':        return this._actPause(chatId, args);
      case 'send_card':    throw new NotImplementedError('send_card');
      case 'edit_text':    throw new NotImplementedError('edit_text');
      case 'edit_caption': throw new NotImplementedError('edit_caption');
      default:
        console.warn('[DEMO] unknown action:', action);
    }
  }

  async _actSendText(chatId, [text]) {
    await this.bot.sendMessage(chatId, text);
  }

  async _actSendPhoto(chatId, [assetPath, caption, ref]) {
    const fullPath = path.join(ASSETS_DIR, assetPath);
    if (!fs.existsSync(fullPath)) {
      console.warn('[DEMO] asset missing on disk:', fullPath);
      await this.bot.sendMessage(chatId, '⚠️ missing asset: ' + assetPath);
      return null;
    }

    const opts = caption ? { caption } : undefined;
    const cachedId = this.fileIdCache[assetPath];
    let sent = null;

    if (cachedId) {
      try {
        sent = await this.bot.sendPhoto(chatId, cachedId, opts);
      } catch (e) {
        console.warn('[DEMO] cached file_id for', assetPath, 'failed; re-uploading:', e.message);
        delete this.fileIdCache[assetPath];
        this._saveCache();
      }
    }

    if (!sent) {
      sent = await this.bot.sendPhoto(chatId, fullPath, opts);
      const photos = sent && sent.photo;
      const newId = photos && photos.length ? photos[photos.length - 1].file_id : null;
      if (newId) {
        this.fileIdCache[assetPath] = newId;
        this._saveCache();
      }
    }

    if (ref && sent) {
      const refs = this.messageRefs.get(chatId) || {};
      refs[ref] = sent;
      this.messageRefs.set(chatId, refs);
    }
    return sent;
  }

  async _actPause(chatId, [seconds]) {
    const s = Number(seconds) || 0;
    if (s <= 0) return;
    const session = this.activeSessions.get(chatId);
    if (!session) return;
    await this._sleep(s * 1000, session);
  }
}

module.exports = { DemoRunner, NotImplementedError, ASSETS_DIR };
