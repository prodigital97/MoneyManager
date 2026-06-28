#!/usr/bin/env python3
"""
Generate the full MoneyManager icon set.

Usage:
    pip install pillow
    python3 generate.py                  # draw the built-in ₹ coin mark
    python3 generate.py mylogo.png       # use your own square image instead

Outputs (into this folder): favicon.ico, favicon-16.png, favicon-32.png,
apple-touch-icon.png (180), icon-192.png, icon-512.png, icon-maskable-512.png
"""
import os, sys, glob
from PIL import Image, ImageDraw, ImageFont, ImageFilter

OUT = os.path.dirname(os.path.abspath(__file__))
SOURCE = sys.argv[1] if len(sys.argv) > 1 else None   # optional square image

# Brand gradient (indigo -> cyan)
C1 = (99, 102, 241)
C2 = (34, 211, 238)
BG = (11, 18, 32)

def lerp(a, b, t): return tuple(int(a[i] + (b[i]-a[i])*t) for i in range(3))

def find_font():
    # Prefer a bold sans that actually contains the ₹ glyph (U+20B9).
    prefs = ["WorkSans-Bold", "DejaVuSans-Bold", "FreeSansBold", "DejaVuSans"]
    cand = glob.glob("/usr/share/fonts/**/*.ttf", recursive=True) + \
           glob.glob("/mnt/skills/**/*.ttf", recursive=True) + \
           glob.glob("/Library/Fonts/*.ttf") + glob.glob("C:/Windows/Fonts/*.ttf")
    for p in prefs:
        for f in cand:
            if p.lower() in os.path.basename(f).lower():
                return f
    return cand[0] if cand else None

def coin(size, rounded=True, supersample=4):
    """Draw the ₹ coin mark at `size`px."""
    S = size * supersample
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    grad = Image.new("RGB", (S, S))
    gp = grad.load()
    for y in range(S):
        for x in range(S):
            gp[x, y] = lerp(C1, C2, (x + y) / (2*S - 2))
    mask = Image.new("L", (S, S), 0)
    md = ImageDraw.Draw(mask)
    r = int(S * 0.22) if rounded else 0
    md.rounded_rectangle([0, 0, S-1, S-1], radius=r, fill=255)
    img.paste(grad, (0, 0), mask)

    d = ImageDraw.Draw(img)
    ring = int(S * 0.085)
    d.ellipse([ring, ring, S-ring, S-ring], outline=(255, 255, 255, 55), width=max(2, int(S*0.012)))

    font_path = find_font()
    glyph = "₹"  # ₹
    if font_path:
        font = ImageFont.truetype(font_path, int(S*0.62))
        bbox = d.textbbox((0, 0), glyph, font=font)
        gw, gh = bbox[2]-bbox[0], bbox[3]-bbox[1]
        gx, gy = (S-gw)//2 - bbox[0], (S-gh)//2 - bbox[1]
        sh = Image.new("RGBA", (S, S), (0, 0, 0, 0))
        ImageDraw.Draw(sh).text((gx, gy+int(S*0.012)), glyph, font=font, fill=(13, 20, 40, 120))
        img.alpha_composite(sh.filter(ImageFilter.GaussianBlur(int(S*0.01))))
        d.text((gx, gy), glyph, font=font, fill=(255, 255, 255, 255))
    return img.resize((size, size), Image.LANCZOS)

def from_source(size, rounded=True):
    im = Image.open(SOURCE).convert("RGBA").resize((size, size), Image.LANCZOS)
    if rounded:
        mask = Image.new("L", (size, size), 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, size-1, size-1], radius=int(size*0.22), fill=255)
        out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        out.paste(im, (0, 0), mask)
        return out
    return im

def make(size, rounded=True):
    return from_source(size, rounded) if SOURCE else coin(size, rounded)

def solid(size):
    bg = Image.new("RGBA", (size, size), BG + (255,))
    bg.alpha_composite(make(size, rounded=False))
    return bg.convert("RGB")

if __name__ == "__main__":
    make(512).save(f"{OUT}/icon.png")
    make(192).save(f"{OUT}/icon-192.png")
    make(512).save(f"{OUT}/icon-512.png")
    solid(512).save(f"{OUT}/icon-maskable-512.png")
    solid(180).save(f"{OUT}/apple-touch-icon.png")
    make(32).save(f"{OUT}/favicon-32.png")
    make(16).save(f"{OUT}/favicon-16.png")
    make(64).save(f"{OUT}/favicon.ico", sizes=[(16, 16), (32, 32), (48, 48), (64, 64)])
    print("Icons written to", OUT)
