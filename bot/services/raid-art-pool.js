// bot/services/raid-art-pool.js
// Simple raid art pool DB lookup — extracted to avoid circular dependencies.

const { supabase } = require('../lib/supabase');

// Track last used art index per group+tier for round-robin
const lastUsedIndex = new Map(); // key: `${groupId}:${tier}` → index

/**
 * Get art from the raid_art_pool — round-robin if multiple exist.
 * @param {string} groupId
 * @param {string} theme
 * @param {number} tier
 * @returns {Promise<Object|null>} { image_base64, file_id, media_type } or null
 */
async function getRaidArt(groupId, theme, tier) {
  const { data } = await supabase
    .from('raid_art_pool')
    .select('image_base64, file_id, media_type')
    .eq('group_id', String(groupId))
    .eq('theme', theme)
    .eq('tier', tier)
    .eq('active', true)
    .order('created_at', { ascending: true });

  if (!data?.length) return null;
  if (data.length === 1) return data[0];

  // Round-robin through available art
  const key = `${groupId}:${tier}`;
  const lastIdx = lastUsedIndex.get(key) ?? -1;
  const nextIdx = (lastIdx + 1) % data.length;
  lastUsedIndex.set(key, nextIdx);

  return data[nextIdx];
}

module.exports = { getRaidArt };
