# App icons

The app's favicon, home-screen and PWA icons all live in this folder and are
referenced from `index.html` and `manifest.webmanifest`.

## Want to use your own custom icon?

**Yes — totally possible, and easy.** You have two ways:

### Option A — give me the artwork, I'll wire it up
Send me **one square image** of your icon at the highest resolution you have
(ideally **1024×1024 PNG**, or an SVG). I'll regenerate every size below, match
the rounding/safe-zones, and commit them. This is the least hassle for you.

### Option B — drop in the files yourself
Replace the files below **keeping the exact same names and pixel sizes**, and
everything keeps working with no code changes:

| File | Size | Used for |
|------|------|----------|
| `favicon.ico` | 16/32/48/64 (multi) | Browser tab (legacy) |
| `favicon-16.png` | 16×16 | Browser tab |
| `favicon-32.png` | 32×32 | Browser tab |
| `apple-touch-icon.png` | 180×180 | iOS "Add to Home Screen" (no transparency) |
| `icon-192.png` | 192×192 | Android / PWA |
| `icon-512.png` | 512×512 | Android / PWA, splash |
| `icon-maskable-512.png` | 512×512 | Android adaptive icon — keep the logo inside the centre **80%** "safe zone" |

Tips:
- Use a **square** canvas. iOS rounds the corners for you, so the
  `apple-touch-icon.png` should be a full square with **no transparency**.
- For the **maskable** icon, leave padding around the logo (centre 80%) so
  Android's circular/squircle mask doesn't crop it.

## Regenerating from a master image

`generate.py` builds the whole set. It currently draws a ₹ coin mark, but you
can point `SOURCE` at your own square PNG to just resize that instead:

```bash
pip install pillow
python3 generate.py            # regenerates every file in this folder
```
