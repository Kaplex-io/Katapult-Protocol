// bot/demos/personas.js
// Hardcoded fake user roster for demo scenes. No real user data, no DB writes.

const PERSONAS = [
  { handle: 'cryptodegen42', displayName: 'Degen',   wallet: '7XYZ8aK4mBn9pLq2rTv5Abc', buyRange: [200, 2000] },
  { handle: 'apewifhat',     displayName: 'Ape',     wallet: '9ABC3mKp8dRt2bNw6vFzXyz', buyRange: [500, 5000] },
  { handle: 'moonboy_99',    displayName: 'Moonboy', wallet: '4DEF7bLq5tVm9cPs3rGwXyz', buyRange: [100, 800] },
  { handle: 'whale_anon',    displayName: 'Whale',   wallet: '2GHI6cMr9uNp4dBt8eHxXyz', buyRange: [10000, 50000] },
  { handle: 'solsniper',     displayName: 'Sniper',  wallet: '5JKL2dNs7xPq3eRu8fKyXyz', buyRange: [300, 1500] },
  { handle: 'hodl_lord',     displayName: 'Hodl',    wallet: '8MNO1eOt4wQv5gTw2hMzXyz', buyRange: [800, 6000] },
  { handle: 'pumpchaser',    displayName: 'Pump',    wallet: '3PQR9fPu6xRs7iUy4jNaXyz', buyRange: [150, 900] },
  { handle: 'ghost_trader',  displayName: 'Ghost',   wallet: '6STU5gQv8yStr8kVz6lPbXyz', buyRange: [2000, 12000] },
  { handle: 'bonklord',      displayName: 'Bonk',    wallet: '1VWX3hRw2zTvt9mWa7nQcXyz', buyRange: [250, 1800] },
  { handle: 'jitoqueen',     displayName: 'Jito',    wallet: '7YZA6iSx4aUwu0nXb8oRdXyz', buyRange: [1500, 9000] },
  { handle: 'memefarmer',    displayName: 'Farmer',  wallet: '4BCD8jTy5bVxv1oYc9pSeXyz', buyRange: [100, 600] },
  { handle: 'trenchrat',     displayName: 'Rat',     wallet: '9EFG2kUz7cWyw2pZd0qTfXyz', buyRange: [400, 2800] },
  { handle: 'alpha_anon',    displayName: 'Alpha',   wallet: '2HIJ4lVa8dXzx3qAe1rUgXyz', buyRange: [3000, 18000] },
  { handle: 'shillgod',      displayName: 'Shill',   wallet: '5KLM6mWb9eYay4rBf2sVhXyz', buyRange: [200, 1200] },
  { handle: 'rugrunner',     displayName: 'Runner',  wallet: '8NOP1nXc3fZbz5sCg4tWiXyz', buyRange: [50, 400] },
];

function byHandle(handle) {
  return PERSONAS.find(p => p.handle === handle) || null;
}

module.exports = { PERSONAS, byHandle };
