const Anthropic = require('@anthropic-ai/sdk');
const { safeFetch } = require('./safeFetch');

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY
});

async function checkLogoSafety(base64, mimeType) {
  try {
    const result = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 10,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: mimeType,
                data: base64
              }
            },
            {
              type: 'text',
              text: 'You are checking if this image is appropriate for use as a crypto token logo on a public Telegram platform. Only flag as UNSAFE if the image contains: explicit nudity or sexual acts, graphic violence or gore, hate symbols or extremist imagery, or illegal content. Cartoon characters, stylized figures, abstract art, silhouettes, animals, and symbols are ALL acceptable even if they show body shapes or suggestive poses. Reply with ONLY the word SAFE or UNSAFE.'
            }
          ]
        }
      ]
    });

    const answer = result.content[0].text.trim().toUpperCase();
    const safe = answer === 'SAFE';
    console.log(`[DNA-SCAN] Safety check: ${answer}`);
    return safe;
  } catch (error) {
    console.error('[DNA-SCAN] Safety check error:', error.message);
    // Fail open — if safety check errors, allow through
    return true;
  }
}

async function scanTokenLogo(logoUrl, tokenTicker) {
  if (!process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_ENABLED !== 'true') {
    console.log('[DNA-SCAN] Anthropic API not configured, skipping scan');
    return { success: false, error: 'API not configured' };
  }

  try {
    // Fetch the logo image as base64
    const response = await safeFetch(logoUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch logo: ${response.status}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    const base64 = Buffer.from(arrayBuffer).toString('base64');
    const contentType = response.headers.get('content-type') || 'image/png';

    // Validate it's an image
    const validTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
    const mimeType = validTypes.includes(contentType) ? contentType : 'image/png';

    // Safety check BEFORE mascot analysis
    const isSafe = await checkLogoSafety(base64, mimeType);
    if (!isSafe) {
      console.log(`[DNA-SCAN] Logo rejected for ${tokenTicker} — inappropriate content`);
      return { success: false, error: 'Logo rejected — inappropriate content', rejected: true };
    }

    // Send to Claude Haiku for analysis
    const result = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 500,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: mimeType,
                data: base64
              }
            },
            {
              type: 'text',
              text: `You are analyzing a crypto token logo for $${tokenTicker}.

Return ONLY a JSON object, no markdown, no backticks:
{
  "mascot_type": "character" | "animal" | "object" | "abstract" | "text_only",
  "description": "Describe this crypto token mascot/logo in one sentence for an AI image generator. IMPORTANT: Start with the art style (cartoon, pixel art, flat illustration, 3D render, anime, meme, etc.), then describe what the character/object is, key visual features (colors, clothing, accessories, expression). Example: 'Flat cartoon style — a purple Wojak meme face with sad expression, bald head, simple line art.' Respond with ONLY the description, no preamble.",
  "primary_colors": ["#hex1", "#hex2"],
  "style": "cartoon" | "pixel_art" | "realistic" | "minimal" | "mascot" | "abstract",
  "reproducibility": 1-10
}

REPRODUCIBILITY — would another AI image generator, given ONLY your text description (no image), produce output that a fan of this token would recognize as their mascot? Not "vaguely similar" — would they say "that's our guy"?

Be HARSH. Most custom crypto mascots score 3-5. Only universally known characters score 7+.

- 9-10: Universally iconic. Pepe frog, Doge Shiba, Wojak. Zero ambiguity — any AI nails it from text.
- 7-8: Highly describable. "A cartoon red fox wearing a top hat and monocle." Clear enough that text alone gets it 90% right.
- 5-6: Describable but lossy. You can explain it, but key details (exact proportions, specific art style, unique features) will be wrong. A fan would say "close but not quite."
- 3-4: Text fails. Simple shapes with specific proportions, minimal line art, abstract characters, unique blobs. Your description sounds right but the output looks nothing like it.
- 1-2: Impossible. Pure abstract art, geometric patterns, or designs where the exact pixels ARE the identity.`
            }
          ]
        }
      ]
    });

    // Parse the response — extract JSON object, Haiku sometimes adds extra text
    const text = result.content[0].text;
    const cleaned = text.replace(/```json|```/g, '').trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('No JSON found in DNA scan response');
    const parsed = JSON.parse(jsonMatch[0]);

    console.log(`[DNA-SCAN] Success for ${tokenTicker}: ${parsed.mascot_type} — ${parsed.description.substring(0, 80)}...`);

    const reproducibility = parseInt(parsed.reproducibility, 10) || 5;
    console.log(`[DNA-SCAN] Reproducibility for ${tokenTicker}: ${reproducibility}/10`);

    return {
      success: true,
      mascot_description: parsed.description,
      mascot_type: parsed.mascot_type,
      mascot_confidence: reproducibility,
      primary_colors: parsed.primary_colors,
      style: parsed.style,
      raw: parsed
    };

  } catch (error) {
    console.error(`[DNA-SCAN] Error scanning ${tokenTicker}:`, error.message);
    return {
      success: false,
      error: error.message
    };
  }
}

/**
 * Same as scanTokenLogo but accepts base64 + mimeType directly.
 * Used when the logo was uploaded by the user (no URL to fetch from).
 */
async function scanTokenLogoBase64(base64, mimeType, tokenTicker) {
  if (!process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_ENABLED !== 'true') {
    console.log('[DNA-SCAN] Anthropic API not configured, skipping scan');
    return { success: false, error: 'API not configured' };
  }

  try {
    const validTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
    const safeMime = validTypes.includes(mimeType) ? mimeType : 'image/png';

    const isSafe = await checkLogoSafety(base64, safeMime);
    if (!isSafe) {
      console.log(`[DNA-SCAN] Logo rejected for ${tokenTicker} — inappropriate content`);
      return { success: false, error: 'Logo rejected — inappropriate content', rejected: true };
    }

    const result = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 500,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: safeMime,
                data: base64
              }
            },
            {
              type: 'text',
              text: `You are analyzing a crypto token logo for $${tokenTicker}.

Return ONLY a JSON object, no markdown, no backticks:
{
  "mascot_type": "character" | "animal" | "object" | "abstract" | "text_only",
  "description": "Describe this crypto token mascot/logo in one sentence for an AI image generator. IMPORTANT: Start with the art style (cartoon, pixel art, flat illustration, 3D render, anime, meme, etc.), then describe what the character/object is, key visual features (colors, clothing, accessories, expression). Example: 'Flat cartoon style — a purple Wojak meme face with sad expression, bald head, simple line art.' Respond with ONLY the description, no preamble.",
  "primary_colors": ["#hex1", "#hex2"],
  "style": "cartoon" | "pixel_art" | "realistic" | "minimal" | "mascot" | "abstract",
  "reproducibility": 1-10
}

REPRODUCIBILITY — would another AI image generator, given ONLY your text description (no image), produce output that a fan of this token would recognize as their mascot? Not "vaguely similar" — would they say "that's our guy"?

Be HARSH. Most custom crypto mascots score 3-5. Only universally known characters score 7+.

- 9-10: Universally iconic. Pepe frog, Doge Shiba, Wojak. Zero ambiguity — any AI nails it from text.
- 7-8: Highly describable. "A cartoon red fox wearing a top hat and monocle." Clear enough that text alone gets it 90% right.
- 5-6: Describable but lossy. You can explain it, but key details (exact proportions, specific art style, unique features) will be wrong. A fan would say "close but not quite."
- 3-4: Text fails. Simple shapes with specific proportions, minimal line art, abstract characters, unique blobs. Your description sounds right but the output looks nothing like it.
- 1-2: Impossible. Pure abstract art, geometric patterns, or designs where the exact pixels ARE the identity.`
            }
          ]
        }
      ]
    });

    const text = result.content[0].text;
    const cleaned = text.replace(/```json|```/g, '').trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('No JSON found in DNA scan response');
    const parsed = JSON.parse(jsonMatch[0]);

    console.log(`[DNA-SCAN] Success for ${tokenTicker}: ${parsed.mascot_type} — ${parsed.description.substring(0, 80)}...`);

    const reproducibility = parseInt(parsed.reproducibility, 10) || 5;
    console.log(`[DNA-SCAN] Reproducibility for ${tokenTicker}: ${reproducibility}/10`);

    return {
      success: true,
      mascot_description: parsed.description,
      mascot_type: parsed.mascot_type,
      mascot_confidence: reproducibility,
      primary_colors: parsed.primary_colors,
      style: parsed.style,
      raw: parsed
    };

  } catch (error) {
    console.error(`[DNA-SCAN] Error scanning ${tokenTicker} (base64):`, error.message);
    return { success: false, error: error.message };
  }
}

module.exports = { scanTokenLogo, scanTokenLogoBase64, checkLogoSafety };
