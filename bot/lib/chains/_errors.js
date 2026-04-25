// bot/lib/chains/_errors.js
// Shared error types for chain adapters. Separate file to avoid circular imports
// when adapter files require the registry.

class ChainNotImplementedError extends Error {
  constructor(chain, method) {
    super(`Chain "${chain}" does not implement ${method}()`);
    this.code = 'CHAIN_NOT_IMPLEMENTED';
    this.chain = chain;
    this.method = method;
  }
}

module.exports = { ChainNotImplementedError };
