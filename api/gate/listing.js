// api/gate/listing.js
// Lightweight lookup endpoint for the verify page. Returns just enough info
// for the frontend to pick the right wallet (chain) and display the token.
//
// Called as GET /api/gate/listing?id=<listing_id>

const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const id = req.query?.id;
  if (!id) return res.status(400).json({ error: 'Missing id parameter' });

  try {
    const { data, error } = await supabase
      .from('token_listings')
      .select('id, token_ticker, token_name, chain, contract_address')
      .eq('id', id)
      .single();

    if (error || !data) return res.status(404).json({ error: 'Listing not found' });

    return res.status(200).json({
      id: data.id,
      ticker: data.token_ticker,
      name: data.token_name,
      chain: (data.chain || 'solana').toLowerCase(),
      contractAddress: data.contract_address,
    });
  } catch (err) {
    console.error('[GATE-API:listing] Error:', err.message);
    return res.status(500).json({ error: 'Lookup failed' });
  }
};
