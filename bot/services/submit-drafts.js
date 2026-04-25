// bot/services/submit-drafts.js
// Persistence layer for /submit wizard state. Each step of the submit flow
// upserts a row so users can resume after timeouts, bot restarts, or redeploys.

const { supabase } = require('../lib/supabase');

const DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24h — older drafts are ignored

async function saveDraft(userId, session) {
  try {
    await supabase.from('submit_drafts').upsert({
      telegram_user_id: userId,
      step: session.step,
      data: session.data || {},
      started_at: new Date(session.startedAt).toISOString(),
      updated_at: new Date().toISOString(),
    });
  } catch (e) {
    console.warn('[SUBMIT-DRAFT] save failed:', e.message);
  }
}

async function loadDraft(userId) {
  try {
    const { data } = await supabase
      .from('submit_drafts')
      .select('*')
      .eq('telegram_user_id', userId)
      .maybeSingle();
    if (!data) return null;
    const startedAt = new Date(data.started_at).getTime();
    if (Date.now() - startedAt > DRAFT_MAX_AGE_MS) {
      await deleteDraft(userId);
      return null;
    }
    return { step: data.step, data: data.data || {}, startedAt };
  } catch (e) {
    console.warn('[SUBMIT-DRAFT] load failed:', e.message);
    return null;
  }
}

async function deleteDraft(userId) {
  try {
    await supabase.from('submit_drafts').delete().eq('telegram_user_id', userId);
  } catch (e) {
    console.warn('[SUBMIT-DRAFT] delete failed:', e.message);
  }
}

// Human label for the resume prompt so users know how far they got.
const STEP_LABELS = {
  group_id:       'choosing group',
  contract:       'entering contract address',
  confirm_meta:   'confirming token info',
  name:           'entering token name',
  ticker:         'entering ticker',
  socials:        'entering Telegram link',
  twitter:        'entering Twitter link',
  website:        'entering website',
  logo:           'uploading logo',
  logo_type:      'choosing logo type',
  logo_choice:    'choosing logo',
  edit_ticker:    'editing ticker',
  edit_socials:   'editing socials',
  edit_twitter:   'editing Twitter',
  edit_website:   'editing website',
};

function describeStep(step) {
  return STEP_LABELS[step] || step;
}

module.exports = { saveDraft, loadDraft, deleteDraft, describeStep };
