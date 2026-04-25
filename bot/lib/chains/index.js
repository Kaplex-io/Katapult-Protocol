// bot/lib/chains/index.js
// Chain adapter registry. Every chain implements the same interface so the
// rest of the bot can treat Solana, Base, Ethereum etc. identically.
//
// Adapter interface (every chain must export these):
//   verifySignature(message, signature, walletAddress) -> boolean
//   getTokenBalance(walletAddress, tokenAddress) -> number (float, UI amount)
//   findPayment({ expectedAmount, afterTimestamp, beforeTimestamp, receivingWallet })
//     -> { txHash, amount, sender } | null
//   fetchTokenMetadata(contractAddress) -> { ticker, name, decimals, ... } | null
//   fetchSecurityData(contractAddress) -> GoPlus-shaped object | null
//   fetchHolderData(contractAddress) -> { holderCount, top10Pct } | null
//
// A chain that hasn't been implemented yet should throw ChainNotImplementedError
// from each method so callers fail loudly instead of silently pretending to work.

const { ChainNotImplementedError } = require('./_errors');

const ADAPTERS = {
  solana: require('./solana'),
  base: require('./base'),
  ethereum: require('./ethereum'),
  bsc: require('./bsc'),
  polygon: require('./polygon'),
  arbitrum: require('./arbitrum'),
  sui: require('./sui'),
};

const SUPPORTED_CHAINS = Object.keys(ADAPTERS);
const DEFAULT_CHAIN = 'solana';

function getAdapter(chain) {
  const key = (chain || DEFAULT_CHAIN).toLowerCase();
  const adapter = ADAPTERS[key];
  if (!adapter) {
    throw new Error(`Unknown chain "${chain}". Supported: ${SUPPORTED_CHAINS.join(', ')}`);
  }
  return adapter;
}

function isSupported(chain) {
  return SUPPORTED_CHAINS.includes((chain || '').toLowerCase());
}

// Required env vars per chain. If missing, the chain's RPC and webhook methods
// will fall back to public endpoints or fail gracefully — the bot won't crash.
const REQUIRED_ENV = {
  solana: ['HELIUS_API_KEY'],
  base: ['ALCHEMY_API_KEY_BASE'],
  ethereum: ['ALCHEMY_API_KEY_ETH'],
  bsc: ['ALCHEMY_API_KEY_BSC'],
  polygon: ['ALCHEMY_API_KEY_POLYGON'],
  arbitrum: ['ALCHEMY_API_KEY_ARB'],
  sui: [], // Public RPC, no key required
};

// Log warnings at startup for missing keys
for (const [chain, vars] of Object.entries(REQUIRED_ENV)) {
  for (const v of vars) {
    if (!process.env[v]) {
      console.warn(`[multichain] ${v} not set — ${chain} adapter will use public RPC fallback (rate-limited)`);
    }
  }
}

/**
 * Returns the list of chains that have all required env vars configured.
 * Useful for diagnostics and startup health checks.
 */
function listConfiguredChains() {
  return SUPPORTED_CHAINS.filter(chain => {
    const vars = REQUIRED_ENV[chain] || [];
    return vars.every(v => !!process.env[v]);
  });
}

const DISPLAY_NAMES = {
  solana: 'Solana',
  base: 'Base',
  ethereum: 'Ethereum',
  bsc: 'BSC',
  polygon: 'Polygon',
  arbitrum: 'Arbitrum',
  sui: 'Sui',
};

function chainDisplayName(chain) {
  return DISPLAY_NAMES[(chain || '').toLowerCase()] || chain;
}

module.exports = {
  getAdapter,
  isSupported,
  listConfiguredChains,
  chainDisplayName,
  SUPPORTED_CHAINS,
  DEFAULT_CHAIN,
  ChainNotImplementedError,
};
