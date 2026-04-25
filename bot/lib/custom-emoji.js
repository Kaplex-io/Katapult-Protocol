// bot/lib/custom-emoji.js
// Animated custom emoji for buy alert captions
// Sources: @EmojiNewz (Proxy_PJ2), NeonEmoji, Finance Emoji, Telegram defaults

const EMOJI = {
  // @EmojiNewz pack
  bolt:     '5902172654055460877',  // ⚡ lightning (primary brand mark)
  fire:     '5899988023235317942',  // 🔥 fire (T3/T4 header — unused now, bolt header instead)
  money:    '5908958028073275934',  // 💰 money bag (Spent line)
  check:    '5900157489759916320',  // ✅ checkmark (DEXPAID badge)
  rocket:   '5911457793528828014',  // 🚀 rocket (velocity label + Pump link)
  tick:     '5897862946431701391',  // ✔️ tick (CA line)
  green:    '5915932466551459672',  // 🟢 green dot (24h up)
  red:      '5915991999093149658',  // 🔴 red dot (24h down)
  // Finance Emoji pack
  bill:     '5197434882321567830',  // 💵 dollar bill (Got line)
  chartUp:  '5197503331215361533',  // 📈 chart up (Price line)
  barChart: '5190806721286657692',  // 📊 bar chart (Chart link)
  // NeonEmoji pack
  diamond:  '5465283645788937267',  // 💎 diamond (MC line)
  // Telegram defaults
  whale:    '5222292529533167322',  // 🐋 whale (WHALE badge)
  person:   '5373012449597335010',  // 👤 person (buyer wallet)
};

/**
 * Wrap a custom emoji ID in the Telegram HTML tag.
 * @param {string} id - custom_emoji_id
 * @param {string} fallback - Unicode emoji fallback for non-supporting clients
 */
function ce(id, fallback) {
  return `<tg-emoji emoji-id="${id}">${fallback}</tg-emoji>`;
}

/**
 * Build a scaled bolt row based on SOL amount (3x multiplier).
 * More SOL = more bolts = more visual impact.
 */
function boltRow(solAmount) {
  const sol = Number(solAmount) || 0;
  const base =
    sol >= 250 ? 20 :
    sol >= 100 ? 18 :
    sol >= 50  ? 15 :
    sol >= 25  ? 12 :
    sol >= 10  ? 9 :
    sol >= 5   ? 7 :
    sol >= 3   ? 5 :
    sol >= 1   ? 3 :
    sol >= 0.5 ? 2 : 1;
  const count = base * 3;
  return Array(count).fill(ce(EMOJI.bolt, '⚡')).join('');
}

module.exports = { EMOJI, ce, boltRow };
