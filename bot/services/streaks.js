// bot/services/streaks.js
// Vote streak system
//
// Tracks consecutive days of voting per user
// Shows streak count on vote confirmation
// Awards streak badges via achievements system
//
// Streak resets if you miss a day

const { supabase } = require('../lib/supabase');

/**
 * Get or update user's vote streak
 * Call after every successful vote
 * Returns { currentStreak, isNewDay, message }
 */
async function updateVoteStreak(telegramUserId) {
  const userId = String(telegramUserId);
  const today = new Date().toISOString().split('T')[0];

  // Get user's streak data
  const { data: user } = await supabase
    .from('users')
    .select('vote_streak, last_vote_date')
    .eq('telegram_user_id', userId)
    .single();

  if (!user) return { currentStreak: 0, isNewDay: false, message: null };

  const lastVoteDate = user.last_vote_date;
  const currentStreak = user.vote_streak || 0;

  // Same day — no streak change
  if (lastVoteDate === today) {
    return { currentStreak, isNewDay: false, message: null };
  }

  const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];

  let newStreak;
  let message = null;

  if (lastVoteDate === yesterday) {
    // Consecutive day — extend streak
    newStreak = currentStreak + 1;

    // Milestone messages
    if (newStreak === 3) message = '🔥 *3-day vote streak!* Keep it going!';
    else if (newStreak === 7) message = '🔥🔥 *7-day streak!* You\'re on fire!';
    else if (newStreak === 14) message = '🔥🔥🔥 *14-day streak!* Unstoppable!';
    else if (newStreak === 30) message = '👑 *30-DAY STREAK!* Absolute legend!';
    else if (newStreak % 10 === 0) message = `🔥 *${newStreak}-day streak!*`;
  } else {
    // Streak broken — reset to 1
    newStreak = 1;
    if (currentStreak >= 3) {
      message = `💔 Streak reset! Previous: ${currentStreak} days. Let's build it back!`;
    }
  }

  // Update user record
  await supabase
    .from('users')
    .update({
      vote_streak: newStreak,
      last_vote_date: today,
    })
    .eq('telegram_user_id', userId);

  return { currentStreak: newStreak, isNewDay: true, message };
}

/**
 * Get streak display emoji
 */
function getStreakEmoji(streak) {
  if (streak >= 30) return '👑';
  if (streak >= 14) return '🔥🔥🔥';
  if (streak >= 7) return '🔥🔥';
  if (streak >= 3) return '🔥';
  return '';
}

/**
 * Format streak for /my dashboard
 */
function formatStreakDisplay(streak) {
  if (!streak || streak < 2) return '';
  const emoji = getStreakEmoji(streak);
  return `${emoji} *Vote streak:* ${streak} days\n`;
}

module.exports = {
  updateVoteStreak,
  getStreakEmoji,
  formatStreakDisplay,
};