// bot/lib/image-validate.js — Image upload validation and sanitization

const sharp = require('sharp');

const IMAGE_LIMITS = {
  maxFileSizeBytes: 10 * 1024 * 1024,
  maxDimension: 4096,
  minDimension: 100,
  allowedFormats: ['jpeg', 'png', 'webp', 'gif'],
  maxBase64Length: 14 * 1024 * 1024,
};

async function validateImage(buffer) {
  if (buffer.length > IMAGE_LIMITS.maxFileSizeBytes) {
    return { valid: false, reason: `File too large (${(buffer.length / 1024 / 1024).toFixed(1)}MB, max ${IMAGE_LIMITS.maxFileSizeBytes / 1024 / 1024}MB)` };
  }
  try {
    const metadata = await sharp(buffer).metadata();
    if (!IMAGE_LIMITS.allowedFormats.includes(metadata.format)) {
      return { valid: false, reason: `Unsupported format: ${metadata.format}` };
    }
    if (metadata.width > IMAGE_LIMITS.maxDimension || metadata.height > IMAGE_LIMITS.maxDimension) {
      return { valid: false, reason: `Image too large (${metadata.width}x${metadata.height}, max ${IMAGE_LIMITS.maxDimension}px)` };
    }
    if (metadata.width < IMAGE_LIMITS.minDimension || metadata.height < IMAGE_LIMITS.minDimension) {
      return { valid: false, reason: `Image too small (${metadata.width}x${metadata.height}, min ${IMAGE_LIMITS.minDimension}px)` };
    }
    return { valid: true, format: metadata.format, width: metadata.width, height: metadata.height };
  } catch (err) {
    return { valid: false, reason: 'Invalid or corrupted image file' };
  }
}

async function sanitizeImage(buffer) {
  const validation = await validateImage(buffer);
  if (!validation.valid) return { error: validation.reason };
  try {
    let pipeline = sharp(buffer).rotate();
    const meta = await sharp(buffer).metadata();
    if (meta.width > 2048 || meta.height > 2048) {
      pipeline = pipeline.resize(2048, 2048, { fit: 'inside', withoutEnlargement: true });
    }
    const sanitized = await pipeline.png({ quality: 90 }).toBuffer();
    return { buffer: sanitized };
  } catch (err) {
    return { error: 'Failed to process image: ' + err.message };
  }
}

module.exports = { validateImage, sanitizeImage, IMAGE_LIMITS };
