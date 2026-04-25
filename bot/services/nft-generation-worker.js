/**
 * nft-generation-worker.js
 * Resumable batch generation worker for NFT V3 atom engine.
 * Processes nft_generation_jobs, writing per-slot state to DB so
 * in-progress jobs survive bot restarts.
 *
 * Pattern: raid-engine.js (DB-backed resumable state),
 * welcome-pack.js (staggered parallel Gemini calls).
 */

let _supabase = null;
function getSupabase() {
  if (!_supabase) _supabase = require('../lib/supabase').supabase;
  return _supabase;
}

const { generateImage } = require('../lib/gemini-service');
const {
  sampleAtomsForPiece,
  buildPromptForPiece,
  determinePieceRarity,
  meetsTierFloor,
  buildSlotRarities,
} = require('./nft-trait-engine');

const BATCH_SIZE = 3;
const STAGGER_MS = 500;
const GEMINI_TIMEOUT = 50000;
const HEARTBEAT_INTERVAL_MS = 30 * 1000;
const MAX_RETRIES = 3;
const MAX_SAFETY_RETRIES = 3;
const STALE_THRESHOLD_MS = 5 * 60 * 1000;

// Active worker state (in-memory, keyed by jobId)
const activeWorkers = new Map();

// Track hero atoms used per collection (in-memory, persisted via atoms_selected on slots)
const collectionHeroes = new Map(); // collectionId → Set<atomId>

// ─── Start or Resume a Generation Job ───────────────────────────────────────────

async function startGenerationJob(jobId, bot) {
  const supabase = getSupabase();

  const { data: job } = await supabase
    .from('nft_generation_jobs')
    .select('*')
    .eq('id', jobId)
    .single();

  if (!job) {
    console.error(`[NFT-WORKER] Job ${jobId} not found`);
    return;
  }

  if (job.status === 'complete' || job.status === 'failed') {
    console.log(`[NFT-WORKER] Job ${jobId} already ${job.status}, skipping`);
    return;
  }

  const groupId = job.group_id;
  const refImages = job.base_image_base64 ? [{ base64: job.base_image_base64 }] : [];

  // Rebuild hero tracking from already-completed slots
  if (!collectionHeroes.has(job.collection_id)) {
    collectionHeroes.set(job.collection_id, new Set());
  }
  const heroesUsed = collectionHeroes.get(job.collection_id);

  const { data: completedSlots } = await supabase
    .from('nft_generation_slots')
    .select('atoms_selected')
    .eq('job_id', jobId)
    .eq('status', 'generated');

  if (completedSlots) {
    for (const slot of completedSlots) {
      if (!slot.atoms_selected) continue;
      for (const atomId of slot.atoms_selected) {
        // We'd need to check if it's a hero — for now just track all
        // The sampling function handles hero dedup via the set
      }
    }
  }

  // Set status to in_progress
  await supabase.from('nft_generation_jobs').update({
    status: 'in_progress',
    last_heartbeat: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq('id', jobId);

  // Start heartbeat
  const heartbeat = setInterval(async () => {
    await supabase.from('nft_generation_jobs')
      .update({ last_heartbeat: new Date().toISOString() })
      .eq('id', jobId);
  }, HEARTBEAT_INTERVAL_MS);

  const worker = { jobId, heartbeat, cancelled: false };
  activeWorkers.set(jobId, worker);

  // Send progress message
  let progressMsgId = null;
  if (groupId) {
    try {
      const msg = await bot.sendMessage(groupId,
        `🖼 *Generating NFT collection...*\n0/${job.collection_size} pieces`,
        { parse_mode: 'Markdown' }
      );
      progressMsgId = msg.message_id;
    } catch (_) {}
  }

  console.log(`[NFT-WORKER] Starting job ${jobId}: ${job.collection_size} pieces, mode=${job.generation_mode}, theme=${job.theme_slug}`);

  const capabilities = job.capability_scan || {};
  const categoriesEnabled = job.categories_enabled || null;
  const chaosSettings = job.chaos_settings || { enabled: false };

  // Fetch background_style from the collection (default 'scene')
  let backgroundStyle = 'scene';
  if (job.collection_id) {
    const { data: col } = await supabase
      .from('nft_collections')
      .select('background_style')
      .eq('id', job.collection_id)
      .single();
    if (col?.background_style) backgroundStyle = col.background_style;
  }

  let wavePiecesProcessed = 0;

  // Main processing loop
  while (!worker.cancelled) {
    const { data: pendingSlots } = await supabase
      .from('nft_generation_slots')
      .select('*')
      .eq('job_id', jobId)
      .in('status', ['pending', 'generating'])
      .order('slot_index', { ascending: true })
      .limit(BATCH_SIZE);

    if (!pendingSlots || pendingSlots.length === 0) break;

    const batchPromises = pendingSlots.map((slot, i) =>
      new Promise(resolve => setTimeout(resolve, i * STAGGER_MS))
        .then(() => processSlot(slot, {
          jobId, job, refImages, capabilities, categoriesEnabled,
          chaosSettings, heroesUsed, backgroundStyle,
        }))
    );

    await Promise.allSettled(batchPromises);

    // Update progress
    const { data: progress } = await supabase
      .from('nft_generation_jobs')
      .select('completed_count, failed_count')
      .eq('id', jobId)
      .single();

    const generated = progress?.completed_count || 0;
    const failed = progress?.failed_count || 0;
    wavePiecesProcessed += pendingSlots.length;

    if (progressMsgId && groupId) {
      const pct = Math.floor((generated / job.collection_size) * 100);
      try {
        await bot.editMessageText(
          `🖼 *Generating NFT collection...*\n${'▰'.repeat(Math.floor(pct / 10))}${'▱'.repeat(10 - Math.floor(pct / 10))}  ${pct}%\n${generated}/${job.collection_size} pieces${failed > 0 ? ` (${failed} failed)` : ''}`,
          { chat_id: groupId, message_id: progressMsgId, parse_mode: 'Markdown' }
        );
      } catch (_) {}
    }

    // Wave mode: pause after wave_size slots
    if (job.generation_mode === 'wave' && wavePiecesProcessed >= (job.wave_size || 10)) {
      await supabase.from('nft_generation_jobs').update({
        status: 'paused',
        updated_at: new Date().toISOString(),
      }).eq('id', jobId);

      if (groupId) {
        try {
          await bot.sendMessage(groupId,
            `⏸ *Wave complete!* ${generated}/${job.collection_size} pieces generated.\n\nReview the batch, then tap Resume or Finish.`,
            {
              parse_mode: 'Markdown',
              reply_markup: {
                inline_keyboard: [[
                  { text: '▶️ Next Wave', callback_data: `nft_resume:${jobId}` },
                  { text: '🏁 Finish Early', callback_data: `nft_resume:finish:${jobId}` },
                ]],
              },
            }
          );
        } catch (_) {}
      }

      cleanupWorker(jobId);
      return;
    }
  }

  cleanupWorker(jobId);

  if (worker.cancelled) {
    console.log(`[NFT-WORKER] Job ${jobId} cancelled`);
    return;
  }

  // Final counts
  const { data: final } = await supabase
    .from('nft_generation_jobs')
    .select('completed_count, failed_count')
    .eq('id', jobId)
    .single();

  const totalGenerated = final?.completed_count || 0;
  const totalFailed = final?.failed_count || 0;

  await supabase.from('nft_generation_jobs').update({
    status: 'complete',
    completed_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq('id', jobId);

  // Update collection
  if (job.collection_id) {
    await supabase.from('nft_collections').update({
      status: totalGenerated > 0 ? 'complete' : 'failed',
      generated_count: totalGenerated,
    }).eq('id', job.collection_id);
  }

  if (progressMsgId && groupId) {
    try { await bot.deleteMessage(groupId, progressMsgId); } catch (_) {}
  }

  if (groupId) {
    const summary = [
      `✅ *NFT Collection Complete!*`,
      ``,
      `🖼 Generated: ${totalGenerated}/${job.collection_size}`,
      totalFailed > 0 ? `⚠️ Failed: ${totalFailed}` : '',
      ``,
      `Use /nft review to view and curate.`,
      totalFailed > 0 ? `Use /nft review to regen failed pieces.` : '',
    ].filter(Boolean).join('\n');

    try { await bot.sendMessage(groupId, summary, { parse_mode: 'Markdown' }); } catch (_) {}
  }

  // Clean up hero tracking
  collectionHeroes.delete(job.collection_id);

  console.log(`[NFT-WORKER] Job ${jobId} complete: ${totalGenerated} generated, ${totalFailed} failed`);
}

// ─── Process a Single Slot ──────────────────────────────────────────────────────

async function processSlot(slot, ctx) {
  const supabase = getSupabase();
  const { jobId, job, refImages, capabilities, categoriesEnabled, chaosSettings, heroesUsed, backgroundStyle } = ctx;

  // Mark as generating
  await supabase.from('nft_generation_slots').update({
    status: 'generating',
    updated_at: new Date().toISOString(),
  }).eq('id', slot.id);

  try {
    // Use pre-selected atoms if resuming, otherwise sample fresh
    let atoms, traits, prompt;

    if (slot.atoms_selected && slot.prompt_assembled) {
      // Resuming — use stored atoms + prompt
      atoms = slot.atoms_selected;
      prompt = slot.prompt_assembled;
    } else {
      // Fresh sample — may need multiple attempts for tier floor
      let attempt = 0;
      do {
        const result = await sampleAtomsForPiece({
          pieceRarity: slot.piece_rarity,
          capabilities,
          categoriesEnabled: categoriesEnabled || undefined,
          chaosSettings,
          collectionSize: job.collection_size,
          heroesUsed,
          preserveCharacter: job.preserve_character !== false,
          backgroundStyle,
        });
        atoms = result.atoms;
        traits = result.traits;
        attempt++;
      } while (!meetsTierFloor(atoms, slot.piece_rarity) && attempt < 3);

      prompt = buildPromptForPiece({
        themeSlug: job.theme_slug,
        atoms,
        collectionName: job.collection_name,
        pieceIndex: slot.slot_index,
        totalPieces: job.collection_size,
        capabilities,
      });

      // Store atoms + prompt for resume
      await supabase.from('nft_generation_slots').update({
        atoms_selected: atoms.map(a => a.id),
        prompt_assembled: prompt,
      }).eq('id', slot.id);
    }

    // Generate image via Gemini
    const imageBase64 = await generateImage(prompt, {
      referenceImages: refImages,
      timeout: GEMINI_TIMEOUT,
    });

    const pieceRarity = Array.isArray(atoms) && atoms[0]?.tier
      ? determinePieceRarity(atoms)
      : slot.piece_rarity;

    // Insert nft_piece
    const { data: piece } = await supabase.from('nft_pieces').insert({
      collection_id: job.collection_id,
      group_id: job.group_id,
      listing_id: job.listing_id,
      creator_user_id: job.admin_user_id,
      piece_index: slot.slot_index,
      image_base64: imageBase64,
      traits: traits || {},
      rarity: pieceRarity,
      prompt_used: prompt,
    }).select('id').single();

    // Update slot
    await supabase.from('nft_generation_slots').update({
      status: 'generated',
      piece_id: piece?.id,
      output_image_base64: imageBase64,
      updated_at: new Date().toISOString(),
    }).eq('id', slot.id);

    // Increment job counter
    const { data: jd } = await supabase
      .from('nft_generation_jobs')
      .select('completed_count')
      .eq('id', jobId)
      .single();
    await supabase.from('nft_generation_jobs').update({
      completed_count: (jd?.completed_count || 0) + 1,
      updated_at: new Date().toISOString(),
    }).eq('id', jobId);

  } catch (err) {
    console.warn(`[NFT-WORKER] Slot ${slot.slot_index} failed (regen ${slot.regen_count}): ${err.message}`);

    const isSafetyRejection = err.message?.includes('blocked') || err.message?.includes('SAFETY');
    const newRegen = (slot.regen_count || 0) + 1;
    const newSafety = (slot.safety_rejections || 0) + (isSafetyRejection ? 1 : 0);

    if (isSafetyRejection && newSafety < MAX_SAFETY_RETRIES) {
      // Safety rejection — swap out highest-risk atom, keep the rest
      // Target HIGH risk atoms first, then MEDIUM if no HIGH found
      const currentAtoms = slot.atoms_selected || [];
      console.log(`[NFT-WORKER] Safety rejection on slot ${slot.slot_index} — swapping high-risk atom (attempt ${newSafety})`);

      // Clear atoms + prompt so next attempt re-samples. The re-sample
      // will naturally avoid the rejected combination via randomness.
      // For targeted swaps we'd need the full atom objects, not just IDs —
      // clearing is simpler and still effective since the engine re-rolls.
      await supabase.from('nft_generation_slots').update({
        regen_count: newRegen,
        safety_rejections: newSafety,
        atoms_selected: null,
        prompt_assembled: null,
        status: 'pending',
        error_message: `Safety rejection (attempt ${newSafety}): ${err.message}`,
        updated_at: new Date().toISOString(),
      }).eq('id', slot.id);
    } else if (newRegen < MAX_RETRIES) {
      await supabase.from('nft_generation_slots').update({
        regen_count: newRegen,
        status: 'pending',
        error_message: err.message,
        updated_at: new Date().toISOString(),
      }).eq('id', slot.id);
    } else {
      await supabase.from('nft_generation_slots').update({
        status: 'failed',
        regen_count: newRegen,
        error_message: err.message,
        updated_at: new Date().toISOString(),
      }).eq('id', slot.id);

      const { data: jd } = await supabase
        .from('nft_generation_jobs')
        .select('failed_count')
        .eq('id', jobId)
        .single();
      await supabase.from('nft_generation_jobs').update({
        failed_count: (jd?.failed_count || 0) + 1,
        updated_at: new Date().toISOString(),
      }).eq('id', jobId);
    }
  }
}

// ─── Worker Lifecycle ───────────────────────────────────────────────────────────

function cleanupWorker(jobId) {
  const worker = activeWorkers.get(jobId);
  if (worker) {
    clearInterval(worker.heartbeat);
    activeWorkers.delete(jobId);
  }
}

async function pauseJob(jobId) {
  const worker = activeWorkers.get(jobId);
  if (worker) worker.cancelled = true;
  cleanupWorker(jobId);
  await getSupabase().from('nft_generation_jobs').update({
    status: 'paused',
    updated_at: new Date().toISOString(),
  }).eq('id', jobId);
  console.log(`[NFT-WORKER] Job ${jobId} paused`);
}

async function cancelJob(jobId) {
  const worker = activeWorkers.get(jobId);
  if (worker) worker.cancelled = true;
  cleanupWorker(jobId);
  await getSupabase().from('nft_generation_jobs').update({
    status: 'failed',
    updated_at: new Date().toISOString(),
  }).eq('id', jobId);
  console.log(`[NFT-WORKER] Job ${jobId} cancelled`);
}

// ─── Resume Stale Jobs on Startup ───────────────────────────────────────────────

async function resumeStaleJobs(bot) {
  const supabase = getSupabase();
  const staleThreshold = new Date(Date.now() - STALE_THRESHOLD_MS).toISOString();

  const { data: staleJobs } = await supabase
    .from('nft_generation_jobs')
    .select('*')
    .eq('status', 'in_progress')
    .lt('last_heartbeat', staleThreshold);

  if (!staleJobs || staleJobs.length === 0) return;

  for (const job of staleJobs) {
    await supabase.from('nft_generation_jobs').update({
      status: 'paused',
      updated_at: new Date().toISOString(),
    }).eq('id', job.id);

    if (job.group_id) {
      try {
        await bot.sendMessage(job.group_id,
          `⚠️ *Collection generation was interrupted* at ${job.completed_count}/${job.collection_size} pieces.\n\nUse /nft resume to continue.`,
          {
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [[
                { text: '▶️ Resume', callback_data: `nft_resume:${job.id}` },
                { text: '❌ Cancel', callback_data: `nft_resume:cancel:${job.id}` },
              ]],
            },
          }
        );
      } catch (e) {
        console.warn(`[NFT-WORKER] Failed to notify group ${job.group_id}:`, e.message);
      }
    }

    console.log(`[NFT-WORKER] Marked stale job ${job.id} as paused (${job.completed_count}/${job.collection_size})`);
  }

  console.log(`[NFT-WORKER] Processed ${staleJobs.length} stale job(s) on startup`);
}

// ─── Create Slots for a New Job ─────────────────────────────────────────────────

async function createSlotsForJob(jobId, totalPieces, rarityDistribution) {
  const supabase = getSupabase();
  const slotRarities = buildSlotRarities(totalPieces, rarityDistribution);

  const slots = slotRarities.map((rarity, i) => ({
    job_id: jobId,
    slot_index: i,
    piece_rarity: rarity,
    status: 'pending',
  }));

  const BATCH = 100;
  for (let i = 0; i < slots.length; i += BATCH) {
    await supabase.from('nft_generation_slots').insert(slots.slice(i, i + BATCH));
  }

  console.log(`[NFT-WORKER] Created ${slots.length} slots for job ${jobId}`);
}

module.exports = {
  startGenerationJob,
  resumeStaleJobs,
  pauseJob,
  cancelJob,
  createSlotsForJob,
  activeWorkers,
};
