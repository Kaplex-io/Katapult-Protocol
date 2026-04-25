/**
 * Telegram Adapter Singleton
 *
 * Provides a shared TelegramAdapter instance across the codebase.
 * bot/index.js calls setAdapter() once during boot; command/service
 * files call getAdapter() to access the shared instance.
 *
 * This avoids passing the adapter through every function signature
 * during the Phase 1 refactor. Phase 2 may introduce dependency
 * injection or a context object instead.
 */

'use strict';

let _adapter = null;

function setAdapter(adapter) {
  _adapter = adapter;
}

function getAdapter() {
  if (!_adapter) throw new Error('TelegramAdapter not initialized — call setAdapter() first');
  return _adapter;
}

module.exports = { setAdapter, getAdapter };
