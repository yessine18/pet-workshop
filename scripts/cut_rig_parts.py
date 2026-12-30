#!/usr/bin/env python3
"""Cut the heart and Chrono into puppet parts: python scripts/cut_rig_parts.py

Reads raw/ and rigs/source/, writes rigs/parts/. Only needed again if that artwork changes.
Coordinates are pixels in the named source image.
"""

import math
from functools import cache
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter

from process_pets import flood

ROOT = Path(__file__).resolve().parent.parent
PARTS = ROOT / "rigs" / "parts"


def raw(name: str) -> Image.Image:
    """Artwork of a pet, or a picture kept only as a source of parts."""
    path = ROOT / "raw" / f"{name}.webp"
    if not path.exists():
        path = ROOT / "rigs" / "source" / path.name
    return Image.open(path).convert("RGBA")


def save(image: Image.Image, name: str) -> None:
    image.save(PARTS / f"{name}.png", optimize=True)
    print(f"  {name}.png  {image.width}x{image.height}")


def main_piece(mask: np.ndarray) -> np.ndarray:
    """The connected area around the densest spot, without stray specks."""
    density = np.asarray(Image.fromarray(mask.astype(np.uint8) * 255).filter(ImageFilter.GaussianBlur(8)))
    return flood(mask, (density == density.max()) & mask)


def cut(name: str, box: tuple[int, int, int, int], wanted) -> Image.Image:
    """Crop `box` and keep the largest area where wanted(r, g, b, a, y) holds."""
    image = raw(name).crop(box)
    r, g, b, a = np.moveaxis(np.asarray(image).astype(int), 2, 0)
    rows = np.arange(image.height)[:, None] + box[1]
    mask = main_piece(wanted(r, g, b, a, rows))
    # Close pinholes such as highlights, then soften the cut by half a pixel.
    solid = Image.fromarray(mask.astype(np.uint8) * 255)
    solid = solid.filter(ImageFilter.MaxFilter(5)).filter(ImageFilter.MinFilter(5))
    solid = solid.filter(ImageFilter.GaussianBlur(0.6))
    image.putalpha(ImageChops.multiply(image.getchannel("A"), solid))
    return image


def blue(r, g, b, a, y):
    return (a > 20) & (b > r + 35) & (b > g + 15)


def shoe(ankle):
    # Shoe and sock are opaque and the painted shadow is not. Above the ankle
    # only the white sock belongs to the part, not the leg.
    def wanted(r, g, b, a, y):
        white = np.minimum(np.minimum(r, g), b) > 165
        return (a > 235) & ((y > ankle) | white)
    return wanted


def cut_shoes() -> None:
    save(cut("heart-wave", (110, 484, 206, 576), shoe(494)), "heart-shoe-left")
    save(cut("heart-wave", (234, 484, 328, 576), shoe(494)), "heart-shoe-right")
    save(cut("chrono", (126, 568, 232, 664), shoe(579)), "chrono-shoe-left")
    save(cut("chrono", (280, 568, 384, 664), shoe(579)), "chrono-shoe-right")


# ---- Heart: one body, several faces ------------------------------------------

def locate(body: Image.Image, scene: Image.Image, scales) -> tuple[float, float, int, int]:
    """Width and height scale and offset at which `body` best covers itself inside `scene`."""
    target = np.asarray(scene.convert("RGBa").convert("RGBA")).astype(np.float32)[..., :3]

    @cache
    def resized(sx, sy):
        size = (round(body.width * sx), round(body.height * sy))
        small = np.asarray(body.resize(size, Image.Resampling.BILINEAR)).astype(np.float32)
        # The upper part only: the face differs little there and no legs cover it.
        return small[: int(size[1] * 0.75)]

    def error(sx, sy, dx, dy, step):
        small = resized(sx, sy)
        window = target[dy: dy + small.shape[0], dx: dx + small.shape[1]]
        if dx < 0 or dy < 0 or window.shape[:2] != small.shape[:2]:
            return math.inf
        solid = small[::step, ::step, 3] > 250
        return float(np.abs(small[::step, ::step, :3] - window[::step, ::step])[solid].mean())

    best = min((error(s, s, dx, dy, 9), s, s, dx, dy)
               for s in scales for dx in range(0, 150, 6) for dy in range(0, 30, 6))
    for spread, step, ds in ((4, 5, 0.01), (2, 3, 0.004), (1, 2, 0.002)):
        for _ in range(2):  # width with x, then height with y, twice
            _, sx, sy, x0, y0 = best
            best = min((error(sx + k * ds, sy, x0 + i, y0, step), sx + k * ds, sy, x0 + i, y0)
                       for k in range(-6, 7) for i in range(-spread, spread + 1))
            _, sx, sy, x0, y0 = best
            best = min((error(sx, sy + k * ds, x0, y0 + j, step), sx, sy + k * ds, x0, y0 + j)
                       for k in range(-6, 7) for j in range(-spread, spread + 1))
    print(f"  located body: scale {best[1]:.3f}x{best[2]:.3f} at {best[3]},{best[4]} (mean difference {best[0]:.1f})")
    return best[1:]


def cut_heart_faces() -> None:
    body = raw("heart")
    size = None
    for name, scene_name, scales in (
        ("neutral", "heart-wave", (1.22, 1.26, 1.3)),
        ("joy", "heart-joy", (1.13, 1.17, 1.21)),
        ("sad", "heart-oops", (1.08, 1.12, 1.16)),
    ):
        scene = raw(scene_name)
        sx, sy, dx, dy = locate(body, scene, scales)
        size = size or (round(body.width * sx), round(body.height * sy))
        box = (dx, dy, dx + body.width * sx, dy + body.height * sy)
        face = scene.transform(size, Image.Transform.EXTENT, box, Image.Resampling.BICUBIC)
        # The limbless body's outline removes arms and legs.
        outline = body.getchannel("A").resize(size, Image.Resampling.LANCZOS)
        clean = body.resize(size, Image.Resampling.LANCZOS)
        # Legs start on the lower tip and arms at the sides, so take those from
        # the limbless body, fading over so no seam shows.
        keep = Image.new("L", size, 0)
        w, h = size
        ImageDraw.Draw(keep).ellipse((w * 0.09, h * 0.16, w * 0.91, h * 0.86), fill=255)
        keep = keep.filter(ImageFilter.GaussianBlur(w * 0.02))
        face = Image.composite(Image.alpha_composite(clean, face), clean, keep)
        face.putalpha(outline)
        save(face, f"heart-body-{name}")
    save(raw("heart-sleep").resize(size, Image.Resampling.LANCZOS), "heart-body-closed")


# ---- Chrono: remove limbs, rebuild what a hand covered ------------------------

def cut_chrono_body() -> None:
    cx, cy, radius = 254.6, 306.0, 182.0
    image = raw("chrono")
    pixels = np.asarray(image).astype(np.float32).copy()
    height, width = pixels.shape[:2]
    ys, xs = np.mgrid[0:height, 0:width].astype(np.float32)
    distance = np.hypot(xs - cx, ys - cy)
    angle = np.degrees(np.arctan2(ys - cy, xs - cx))

    def sample(r, degrees):
        t = np.radians(degrees)
        x = np.clip(np.rint(cx + r * np.cos(t)), 0, width - 1).astype(int)
        y = np.clip(np.rint(cy + r * np.sin(t)), 0, height - 1).astype(int)
        return pixels[y, x]

    # Rings look alike all the way round, so blend from both sides of each gap.
    # Gaps: the fist, both shoulders, both legs, where limbs touched the rim.
    for start, end, inner in ((14, 62, 148), (-12, 12, 172), (182, 200, 172), (66, 82, 176), (100, 118, 176)):
        a = np.where(angle < 0, angle + 360, angle) if start >= 0 else angle
        gap = (a > start) & (a < end) & (distance > inner) & (distance < radius + 3)
        t = ((a[gap] - start) / (end - start))[:, None]
        before = np.mean([sample(distance[gap], start - k) for k in range(4)], axis=0)
        after = np.mean([sample(distance[gap], end + k) for k in range(4)], axis=0)
        pixels[gap] = before * (1 - t) + after * t

    # The other fist covered the button's left end: mirror the right end.
    left = (xs > 200) & (xs < 236) & (ys > 40) & (ys < 101)
    mirrored = np.clip(np.rint(2 * 255.0 - xs), 0, width - 1).astype(int)
    pixels[left] = pixels[ys.astype(int), mirrored][left]

    body = Image.fromarray(pixels.round().clip(0, 255).astype(np.uint8), "RGBA")
    mask = Image.new("L", (width * 4, height * 4), 0)
    draw = ImageDraw.Draw(mask)
    draw.ellipse([v * 4 for v in (cx - radius, cy - radius, cx + radius, cy + radius)], fill=255)
    draw.rectangle([v * 4 for v in (208, 48, 302, 140)], fill=255)
    mask = mask.resize((width, height), Image.Resampling.LANCZOS)
    body.putalpha(ImageChops.multiply(body.getchannel("A"), mask))

    box = (70, 50, 440, 490)
    save(body.crop(box), "chrono-body-neutral")
    closed = close_eyes(
        body, eyes=((199, 279, 36, 33), (306, 279, 36, 33)), lenses=((200, 280, 44), (307, 280, 44)),
        nose=(254, 312, 29, 26), light=(221, 239, 235), dark=(150, 188, 182), lash=(70, 100, 96),
    )
    save(closed.crop(box), "chrono-body-closed")


def close_eyes(body: Image.Image, eyes, lenses, nose, light, dark, lash) -> Image.Image:
    """Paint lids over the eyeballs, under the glasses and nose.

    eyes: (x, y, rx, ry) each; lenses: (x, y, inner radius) each; nose: like an eye.
    """
    scale = 4
    lids = Image.new("RGBA", (body.width * scale, body.height * scale), (0, 0, 0, 0))
    draw = ImageDraw.Draw(lids)
    for cx, cy, rx, ry in eyes:
        for i in range(60):  # a soft ball: light above, darker towards the rim
            k = 1 - i / 60
            shade = [round(d + (l - d) * (1 - k ** 2)) for d, l in zip(dark, light)]
            x, y = cx - rx * 0.11 * (1 - k), cy - ry * 0.27 * (1 - k)
            draw.ellipse([v * scale for v in (x - rx * k, y - ry * k, x + rx * k, y + ry * k)], fill=(*shade, 255))
        draw.arc([v * scale for v in (cx - rx * 0.83, cy - ry * 0.55, cx + rx * 0.83, cy + ry * 0.6)],
                 20, 160, fill=(*lash, 255), width=round(rx * scale / 12))
    lids = lids.resize(body.size, Image.Resampling.LANCZOS)

    ys, xs = np.mgrid[0:body.height, 0:body.width]
    lens = np.zeros(xs.shape, bool)
    for cx, cy, radius in lenses:
        lens |= np.hypot(xs - cx, ys - cy) < radius
    lens &= np.hypot((xs - nose[0]) / nose[2], (ys - nose[1]) / nose[3]) > 1
    free = Image.fromarray(lens.astype(np.uint8) * 255).filter(ImageFilter.GaussianBlur(0.7))
    lids.putalpha(ImageChops.multiply(lids.getchannel("A"), free))
    return Image.alpha_composite(body, lids)


if __name__ == "__main__":
    PARTS.mkdir(parents=True, exist_ok=True)
    cut_shoes()
    cut_heart_faces()
    cut_chrono_body()
