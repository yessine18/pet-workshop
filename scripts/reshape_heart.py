#!/usr/bin/env python3
"""Give the heart a clean point instead of the knob in the artwork: python scripts/reshape_heart.py

Reads the originals in rigs/source/, writes raw/heart*.webp, and updates the
heart's bodies in rigs/parts/. Running it again changes nothing more.
Then run split_faces.py and process_pets.py.
"""

from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
# In a picture 410 px tall: where the new shape starts, its lowest point and center.
START, TIP, CENTER, ROUND = 328, 392, 178, 16


def pointed(image: Image.Image) -> Image.Image:
    unit = image.height / 410
    pixels = np.asarray(image.convert("RGBA")).astype(np.float64)
    if not (pixels[int(np.ceil((TIP + 3) * unit)):, :, 3] > 40).any():
        return image  # has its point already
    alpha = pixels[..., 3]
    start = int(START * unit)

    def span(row):
        columns = np.flatnonzero(alpha[row] > 128)
        return columns[0], columns[-1] + 1

    left, right = span(start)
    half = (right - left) / 2
    depth = TIP * unit - start
    reach = lambda d: np.sqrt(np.maximum(d, 0) * (np.maximum(d, 0) + 2 * ROUND * unit))
    result = pixels.copy()
    result[start:] = 0
    x = np.arange(image.width) + 0.5
    for y in range(start, image.height):
        # Several heights per row keep the flat bottom of the curve smooth.
        cover = np.zeros(image.width)
        k = min((y - start) / depth, 1)
        center = (left + right) / 2 * (1 - k) + CENTER * unit * k
        for part in (np.arange(8) + 0.5) / 8:
            width = half * reach(TIP * unit - y - part) / reach(depth)
            cover += np.clip(width - abs(x - center) + 0.5, 0, 1) * (width > 0) / 8
        if not cover.any():
            break
        # Color comes from the smooth part above the knob, edge to edge.
        row = start + k * 24 * unit
        a, b = span(int(row))
        width = max(half * reach(TIP * unit - y - 0.5) / reach(depth), 1)
        where = np.clip((a + b) / 2 + (x - center) / width * (b - a) / 2, a + 2, b - 3)
        for channel in range(3):
            upper = np.interp(where, x, pixels[int(row), :, channel])
            lower = np.interp(where, x, pixels[int(row) + 1, :, channel])
            result[y, :, channel] = upper + (lower - upper) * (row % 1)
        result[y, :, 3] = cover * 255
    return Image.fromarray(result.round().clip(0, 255).astype(np.uint8), "RGBA")


if __name__ == "__main__":
    for name in ("heart", "heart-sleep"):
        with Image.open(ROOT / "rigs/source" / f"{name}.webp") as original:
            pointed(original).save(ROOT / "raw" / f"{name}.webp", lossless=True)
    for name in ("neutral", "closed"):
        path = ROOT / "rigs/parts" / f"heart-body-{name}.png"
        with Image.open(path) as body:
            body.load()
        pointed(body).save(path, optimize=True)
