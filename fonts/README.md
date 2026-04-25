# fonts/

The renderer (`bot/services/buy-card.js` and the watermark layer) registers a TrueType font at boot via `node-canvas` so card text renders consistently across platforms.

## What to drop here

Place a TrueType font at `fonts/dejavu-sans.ttf` to satisfy the registration call. Any TTF will work — DejaVu Sans is the production default because it's free, redistributable, and has wide Unicode coverage including the symbols used in score cards.

## Where to get it

- DejaVu Sans: https://dejavu-fonts.github.io/ (Public Domain / Bitstream Vera license)
- On Linux: usually pre-installed at `/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf`
- On macOS: install via Homebrew `brew install --cask font-dejavu`
- On Windows: download from the DejaVu site and place the `.ttf` here

The bot boots cleanly without this file — you'll see one soft-warn at startup and any text rendered by the card pipeline will fall back to the system default.
