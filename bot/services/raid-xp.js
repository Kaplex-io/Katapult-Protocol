// bot/services/raid-xp.js
// Raid XP + badge + streak system.
// Awards XP on join and at raid end, tracks streaks, assigns titles and badges.

const { supabase } = require('../lib/supabase');

// ── XP Values ──────────────────────────────────────────────────────────────
const XP = {
  JOIN: 5,
  LIKE: 10,
  REPOST: 25,
  COMMENT: 30,
  FULL_SEND_BONUS: 20, // all 3 actions
  TIER_BONUS: { 1: 0, 2: 10, 3: 20, 4: 30, 5: 50 }, // peak tier bonus for all raiders
};

// ── Title thresholds ───────────────────────────────────────────────────────
const TITLES = [
  { min: 0,     title: 'Recruit' },
  { min: 100,   title: 'Soldier' },
  { min: 500,   title: 'Raider' },
  { min: 2000,  title: 'Captain' },
  { min: 5000,  title: 'General' },
  { min: 15000, title: 'Warlord' },
];

function getTitleForXP(totalXP) {
  let result = TITLES[0].title;
  for (const t of TITLES) {
    if (totalXP >= t.min) result = t.title;
  }
  return result;
}

// ── Badge definitions ──────────────────────────────────────────────────────
const BADGES = {
  // Milestone
  FIRST_BLOOD:    { id: 'first_blood',    emoji: '🩸', name: 'First Blood',    desc: 'Joined your first raid' },
  VETERAN:        { id: 'veteran',         emoji: '🎖️', name: 'Raid Veteran',   desc: '10 raids' },
  WAR_MACHINE:    { id: 'war_machine',     emoji: '⚙️', name: 'War Machine',    desc: '50 raids' },
  LEGEND:         { id: 'legend',          emoji: '🏆', name: 'Legend',          desc: '100 raids' },
  // Streak
  ON_FIRE:        { id: 'on_fire',         emoji: '🔥', name: 'On Fire',        desc: '3-day streak' },
  DEDICATED:      { id: 'dedicated',       emoji: '💪', name: 'Dedicated',      desc: '7-day streak' },
  UNSTOPPABLE:    { id: 'unstoppable',     emoji: '🛡️', name: 'Unstoppable',    desc: '14-day streak' },
  IRON_WILL:      { id: 'iron_will',       emoji: '⚔️', name: 'Iron Will',      desc: '30-day streak' },
  // Action
  FULL_SEND:      { id: 'full_send',       emoji: '💥', name: 'Full Send',      desc: 'Like + Repost + Comment in one raid' },
  SMASH_KING:     { id: 'smash_king',      emoji: '👑', name: 'Smash King',     desc: 'Full Send on 10 raids' },
  EARLY_BIRD:     { id: 'early_bird',      emoji: '🐦', name: 'Early Bird',     desc: 'Joined within 60s of raid start' },
};

// ── Award join XP (called immediately on JOIN) ─────────────────────────────
async function awardJoinXP(userId, groupId, username, raidStartedAt = null) {
  const today = new Date().toISOString().split('T')[0];

  // Upsert raid_xp row
  const { data: existing } = await supabase
    .from('raid_xp')
    .select('*')
    .eq('user_id', String(userId))
    .eq('group_id', String(groupId))
    .single();

  const newBadges = [];

  if (existing) {
    // Update streak
    const lastDate = existing.last_raid_date;
    const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];
    let newStreak = existing.streak_days;

    if (lastDate === today) {
      // Already raided today — no streak change
    } else if (lastDate === yesterday) {
      newStreak++;
    } else {
      newStreak = 1; // streak broken
    }

    const newTotal = existing.total_xp + XP.JOIN;
    const newWeekly = existing.weekly_xp + XP.JOIN;
    const newCount = existing.raid_count + 1;
    const newTitle = getTitleForXP(newTotal);

    // Check milestone badges
    const currentBadges = existing.badges || [];
    if (newCount === 1 && !currentBadges.includes('first_blood'))  newBadges.push(BADGES.FIRST_BLOOD);
    if (newCount >= 10 && !currentBadges.includes('veteran'))       newBadges.push(BADGES.VETERAN);
    if (newCount >= 50 && !currentBadges.includes('war_machine'))   newBadges.push(BADGES.WAR_MACHINE);
    if (newCount >= 100 && !currentBadges.includes('legend'))       newBadges.push(BADGES.LEGEND);

    // Check streak badges
    if (newStreak >= 3 && !currentBadges.includes('on_fire'))       newBadges.push(BADGES.ON_FIRE);
    if (newStreak >= 7 && !currentBadges.includes('dedicated'))     newBadges.push(BADGES.DEDICATED);
    if (newStreak >= 14 && !currentBadges.includes('unstoppable'))  newBadges.push(BADGES.UNSTOPPABLE);
    if (newStreak >= 30 && !currentBadges.includes('iron_will'))    newBadges.push(BADGES.IRON_WILL);

    // Early bird — joined within 60s of raid start
    if (raidStartedAt && !currentBadges.includes('early_bird')) {
      const elapsed = Date.now() - raidStartedAt;
      if (elapsed <= 60000) newBadges.push(BADGES.EARLY_BIRD);
    }

    const allBadges = [...currentBadges, ...newBadges.map(b => b.id)];

    await supabase
      .from('raid_xp')
      .update({
        total_xp: newTotal,
        weekly_xp: newWeekly,
        raid_count: newCount,
        streak_days: newStreak,
        last_raid_date: today,
        title: newTitle,
        username: username || existing.username,
        badges: allBadges,
      })
      .eq('id', existing.id);

    return { xp: XP.JOIN, totalXP: newTotal, title: newTitle, streak: newStreak, newBadges, isFirstRaid: false };
  } else {
    // First time raider in this group
    newBadges.push(BADGES.FIRST_BLOOD);

    // Early bird for first-timers too
    if (raidStartedAt && (Date.now() - raidStartedAt) <= 60000) {
      newBadges.push(BADGES.EARLY_BIRD);
    }

    await supabase
      .from('raid_xp')
      .insert({
        user_id: String(userId),
        group_id: String(groupId),
        username,
        total_xp: XP.JOIN,
        weekly_xp: XP.JOIN,
        raid_count: 1,
        streak_days: 1,
        last_raid_date: today,
        title: 'Recruit',
        badges: ['first_blood'],
      });

    return { xp: XP.JOIN, totalXP: XP.JOIN, title: 'Recruit', streak: 1, newBadges, isFirstRaid: true };
  }
}

// ── Award action XP at raid end ────────────────────────────────────────────
async function awardRaidEndXP(raidId, groupId, peakTier) {
  // Get all participants with their self-reported actions
  const { data: participants } = await supabase
    .from('raid_participants')
    .select('user_id, username, actions')
    .eq('raid_id', raidId);

  if (!participants?.length) return [];

  const tierBonus = XP.TIER_BONUS[peakTier] || 0;
  const results = [];

  for (const p of participants) {
    const actions = p.actions || {};
    let actionXP = 0;
    if (actions.like) actionXP += XP.LIKE;
    if (actions.rt) actionXP += XP.REPOST;
    if (actions.reply) actionXP += XP.COMMENT;

    // Full send bonus
    const isFullSend = actions.like && actions.rt && actions.reply;
    if (isFullSend) actionXP += XP.FULL_SEND_BONUS;

    const totalEarned = actionXP + tierBonus;

    // Update raid_xp
    const { data: xpRow } = await supabase
      .from('raid_xp')
      .select('*')
      .eq('user_id', String(p.user_id))
      .eq('group_id', String(groupId))
      .single();

    const newBadges = [];

    if (xpRow) {
      const currentBadges = xpRow.badges || [];

      // Full send badge
      if (isFullSend && !currentBadges.includes('full_send')) {
        newBadges.push(BADGES.FULL_SEND);
      }

      // Count full sends for smash king
      if (isFullSend) {
        const { count } = await supabase
          .from('raid_participants')
          .select('id', { count: 'exact', head: true })
          .eq('user_id', String(p.user_id))
          .not('actions', 'is', null);
        // Rough check — count all raids where actions exist
        if (count >= 10 && !currentBadges.includes('smash_king')) {
          newBadges.push(BADGES.SMASH_KING);
        }
      }

      const allBadges = [...currentBadges, ...newBadges.map(b => b.id)];
      const newTotal = xpRow.total_xp + totalEarned;

      await supabase
        .from('raid_xp')
        .update({
          total_xp: newTotal,
          weekly_xp: xpRow.weekly_xp + totalEarned,
          title: getTitleForXP(newTotal),
          badges: allBadges,
        })
        .eq('id', xpRow.id);
    }

    // Update participant row with XP earned
    await supabase
      .from('raid_participants')
      .update({ xp_earned: totalEarned })
      .eq('raid_id', raidId)
      .eq('user_id', String(p.user_id));

    results.push({
      userId: p.user_id,
      username: p.username,
      xpEarned: totalEarned,
      isFullSend,
      newBadges,
    });
  }

  return results;
}

module.exports = {
  awardJoinXP,
  awardRaidEndXP,
  getTitleForXP,
  XP,
  BADGES,
  TITLES,
};
