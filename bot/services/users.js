const { supabase } = require('../lib/supabase');
const { generateReferralCode } = require('../lib/helpers');

async function getOrCreateUser(telegramUser) {
  // check if user exists
  const { data: existing } = await supabase
    .from('users')
    .select('*')
        .eq('telegram_user_id', telegramUser.id.toString())
    .single();

  if (existing) {
    // Update profile info on every visit (usernames can change)
    await supabase
      .from('users')
      .update({
        telegram_username: telegramUser.username || null,
        first_name: telegramUser.first_name || null,
      })
      .eq('telegram_user_id', telegramUser.id.toString());

    return {
      ...existing,
      telegram_username: telegramUser.username || existing.telegram_username,
      first_name: telegramUser.first_name || existing.first_name,
    };
  }

  // create new user
  let code = generateReferralCode();
  // ensure unique (retry up to 3 times)
  for (let i = 0; i < 3; i++) {
    const { data: conflict } = await supabase
      .from('users')
      .select('id')
      .eq('referral_code', code)
      .single();
    if (!conflict) break;
    code = generateReferralCode();
  }

  const { data: newUser, error } = await supabase
    .from('users')
    .insert({
      telegram_user_id: telegramUser.id.toString(),
      telegram_username: telegramUser.username || null,
      first_name: telegramUser.first_name || null,
      referral_code: code,
    })
    .select()
    .single();

  if (error) {
    console.error('Error creating user:', JSON.stringify(error, null, 2));
    return null;
  }

  return newUser;
}

async function getUserStats(telegramUserId) {
  const { data } = await supabase
    .from('users')
    .select('*')
    .eq('telegram_user_id', telegramUserId)
    .single();
  return data;
}

module.exports = { getOrCreateUser, getUserStats };
