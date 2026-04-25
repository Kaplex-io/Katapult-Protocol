// bot/lib/safe-error.js — User-safe error messages (never expose internals)

function userSafeError(operation) {
  const messages = {
    art_generate: '⚠️ Art generation failed. Please try again.',
    video_generate: '⚠️ Video generation failed. Please try again.',
    payment: '⚠️ Payment processing error. Please try again or contact support.',
    webhook: '⚠️ Webhook setup failed. Please try again.',
    database: '⚠️ Something went wrong. Please try again.',
    upload: '⚠️ Upload failed. Please try a different image.',
    verification: '⚠️ Verification failed. Please try again.',
    timeout: '⚠️ Operation timed out. Please try again.',
    default: '⚠️ Something went wrong. Please try again.',
  };
  return messages[operation] || messages.default;
}

module.exports = { userSafeError };
