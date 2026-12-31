#!/usr/bin/env python3
"""Give the avatar a full body: python scripts/build_avatar.py, then split_faces.py and process_pets.py.

The portrait in raw/avatar.webp ends at the chest. Head, collar, tie and lapels
are kept as drawn. The rest of the jacket is painted on from the colors of the
portrait's last rows; hands and shoes are sculpted; sleeves and trousers are
drawn live by pet-rig.js. Coordinates are pixels of the portrait, continued
downwards to the ground at y = FLOOR.
"""

import json

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter

import sculpt
from build_rigs import LIDS
from cut_rig_parts import PARTS, ROOT, close_eyes, raw

FINE = 4       # painted pixels per portrait pixel
UNIT = 1.45    # rig units per portrait pixel
MIDDLE, FLOOR, TOP = 100, 388, 4
HEM, WAIST = 262, 224
NECK = (100, 133)
SKIN, SUIT, LEATHER = (246, 188, 154, 0.25), (46, 46, 49, 0.12), (30, 29, 33, 0.9)

# Outline of the jacket without sleeves, left half, from the collar down the
# armhole seam and the waist to the hem.
SIDE = [(80, 100), (80, 128), (66, 141), (53, 143.4), (46.8, 145.2), (45.6, 150), (47.8, 157), (50, 166), (51.5, 180),
        (55, 200), (57.5, 214), (58, 226), (56, 240), (53.5, 252), (52.5, 259), (55, 262)]
CUTAWAY = [(97, 263.5), (99.5, 254), (100.5, 246), (102, 254), (106, 263.5)]  # the front edges part below the buttons


def fine(points):
    return [(x * FINE, y * FINE) for x, y in points]


def smooth(points, steps=8):
    """A flowing line through the points."""
    p = np.array([points[0], *points, points[-1]], float)
    out = []
    for i in range(1, len(p) - 2):
        for t in np.arange(steps) / steps:
            a, b, c, d = p[i - 1:i + 3]
            out.append(tuple(0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t ** 3)))
    return [*out, tuple(p[-2])]


class Paint:
    """Soft-edged strokes and shapes on a large canvas."""

    def __init__(self, image: Image.Image):
        self.image = image

    def mask(self, draw_shape, blur=0.0):
        mask = Image.new("L", self.image.size, 0)
        draw_shape(ImageDraw.Draw(mask))
        return mask.filter(ImageFilter.GaussianBlur(blur * FINE)) if blur else mask.filter(ImageFilter.GaussianBlur(0.7))

    def fill(self, color, mask, opacity=1.0):
        rgba = self.image
        solid = Image.new("RGBA", rgba.size, (*color, 255))
        alpha = rgba.getchannel("A")
        blended = Image.composite(solid, rgba, mask.point(lambda v: round(v * opacity)))
        blended.putalpha(alpha)
        self.image = blended

    def line(self, points, color, width, opacity=1.0, blur=0.0):
        path = fine(smooth(points))
        self.fill(color, self.mask(lambda d: d.line(path, fill=255, width=max(1, round(width * FINE)), joint="curve"), blur), opacity)

    def shape(self, points, color, opacity=1.0, blur=0.0):
        self.fill(color, self.mask(lambda d: d.polygon(fine(points), fill=255), blur), opacity)

    def dot(self, x, y, r, color, opacity=1.0, blur=0.0):
        self.fill(color, self.mask(lambda d: d.ellipse(fine([(x - r, y - r), (x + r, y + r)])[0] + fine([(x + r, y + r)])[0], fill=255), blur), opacity)


def load(asleep: bool) -> Image.Image:
    portrait = raw("avatar")
    if asleep:
        portrait = close_eyes(portrait, **LIDS["avatar"])
    # Leftovers of the old background beside the glasses.
    rgba = np.asarray(portrait).copy()
    ys, xs = np.mgrid[:rgba.shape[0], :rgba.shape[1]]
    beside = (ys > 66) & (ys < 76) & ((xs < 62) | (xs > 139) & (xs < 144) & (ys < 72))
    rgb = rgba[..., :3].astype(int)
    grey = (rgb.min(axis=2) > 110) & (rgb.max(axis=2) - rgb.min(axis=2) < 45)
    rgba[beside & grey, :3] = (48, 38, 35)
    portrait = Image.fromarray(rgba, "RGBA")
    large = portrait.resize((portrait.width * FINE, portrait.height * FINE), Image.Resampling.LANCZOS)
    # Draw the edge in slightly, which removes the pale fringe.
    large.putalpha(large.getchannel("A").point(lambda a: max(0, min(255, round((a - 105) * 1.9)))))
    return large


def collar_line():
    """Where the head meets the shirt: the head is above it."""
    return smooth([(77, 124), (81, 127.6), (84, 131.2), (91, 135.2), (100, 137.4), (109, 135.2), (116, 131.2), (119, 127.6), (123, 124)])


def head(portrait: Image.Image) -> Image.Image:
    image = Image.new("RGBA", (200 * FINE, 152 * FINE), (0, 0, 0, 0))
    # The neck goes on below the collar, so no gap opens when the head turns.
    neck = Image.new("L", image.size, 0)
    ImageDraw.Draw(neck).polygon(fine([(85, 122), (115, 122), (114, 146), (86, 146)]), fill=255)
    image.paste(Image.new("RGBA", image.size, (176, 104, 76, 255)), (0, 0), neck.filter(ImageFilter.GaussianBlur(2)))
    keep = Image.new("L", portrait.size, 0)
    ImageDraw.Draw(keep).polygon([(0, 0), (portrait.width, 0), *reversed(fine([(0, 124), (82, 124), (84, 129), *collar_line()[20:-20], (116, 129), (118, 124), (200, 124)]))], fill=255)
    part = portrait.copy()
    part.putalpha(ImageChops.multiply(part.getchannel("A"), keep.filter(ImageFilter.GaussianBlur(1))))
    image.alpha_composite(part.crop((0, 0, *image.size)))
    return image


def torso(portrait: Image.Image) -> Image.Image:
    size = (200 * FINE, 280 * FINE)
    pixels = np.asarray(portrait).astype(float)

    # Cloth below the portrait: its last rows, carried on down. The tie and shirt
    # in the middle are bridged from the cloth on both sides.
    rows = pixels[188 * FINE:196 * FINE, :, :3].mean(axis=0)
    column = np.arange(size[0]) / FINE
    cloth = (column > 60) & (column < 84) | (column > 116) & (column < 140)
    row = np.stack([np.interp(column, column[cloth], rows[cloth, k]) for k in range(3)], axis=1)
    kernel = np.ones(9 * FINE) / (9 * FINE)
    row = np.stack([np.convolve(np.pad(row[:, k], len(kernel) // 2, mode="edge"), kernel, "same")[len(kernel) // 2:][:size[0]] for k in range(3)], axis=1)
    row = row * 0.4 + np.array((45, 45, 47)) * 0.6  # those rows lie in shadow
    y = np.arange(size[1])[:, None] / FINE
    x = column[None, :]
    around = np.clip((x - MIDDLE) / 46, -1, 1)
    form = 1.1 - 0.42 * np.abs(around) ** 2.4 - 0.1 * np.clip((y - 236) / 30, 0, 1) - 0.12 * around
    canvas = np.zeros((size[1], size[0], 4))
    canvas[..., :3] = row[None] * form[..., None]
    canvas[..., 3] = 255
    paint = Paint(Image.fromarray(np.clip(canvas, 0, 255).astype(np.uint8), "RGBA"))

    deep, lit = (17, 17, 20), (92, 92, 99)
    mirror = lambda points: [(2 * MIDDLE - px, py) for px, py in points]
    # Tie and lapels run on to the top button.
    tie = tuple(int(v) for v in pixels[190 * FINE:196 * FINE, 97 * FINE:104 * FINE, :3].mean(axis=(0, 1)))
    paint.shape([(92, 184), (108.5, 184), (105, 206), (101, 220), (99, 220), (94.5, 206)], tie)
    paint.line([(97, 190), (98, 206), (99.4, 218)], (74, 76, 88), 1.6, 0.4, 0.8)
    for points in ([(92, 190), (94.4, 203), (98, 215), (100.5, WAIST)], [(108.5, 190), (106, 203), (103, 215), (100.5, WAIST)]):
        paint.line(points, deep, 1.3, 0.85, 0.25)
    for points in ([(84, 190), (88.3, 200), (93.5, 212), (99, 222.5)], [(116, 190), (112, 200), (107.5, 212), (102, 222.5)]):
        paint.line(points, deep, 0.9, 0.8, 0.15)
        paint.line([(px - 0.9, py + 0.3) for px, py in points], lit, 0.6, 0.35, 0.2)

    # The front edge, its shadow, and cloth pulled gently towards the button.
    edge = [(100.5, WAIST), (100.8, 238), (102, 250), (106, 262)]
    paint.line([(px + 1.6, py) for px, py in edge], deep, 3, 0.5, 1.2)
    paint.line(edge, deep, 0.8, 0.95, 0.12)
    paint.line([(px - 0.9, py) for px, py in edge], lit, 0.55, 0.45, 0.15)
    for points in ([(95, 226), (84, 223), (72, 217)], [(95, 229), (83, 230), (70, 229)],
                   [(106, 226), (117, 223), (128, 217)], [(106, 229), (118, 230), (130, 229)]):
        paint.line(points, deep, 1.4, 0.4, 1.0)
        paint.line([(px, py - 1.7) for px, py in points], lit, 1.0, 0.2, 0.9)
    # Darts, and pockets with flaps.
    for flip in (lambda p: p, mirror):
        paint.line(flip([(72, 200), (72.5, 216), (71, 234)]), deep, 0.6, 0.45, 0.25)
        flap = flip([(62, 237.5), (84, 235.5), (84.6, 242.5), (82.6, 243.8), (64, 245.4), (62.3, 244)])
        paint.shape([(px, py + 1.5) for px, py in flap], deep, 0.6, 0.9)
        paint.shape(flap, (49, 49, 52))
        paint.line([flap[0], flap[1]], deep, 0.9, 0.95, 0.1)
        paint.line([(px, py + 1) for px, py in flap[:2]], lit, 0.5, 0.5, 0.15)
        paint.line([flap[2], flap[3], flap[4], flap[5]], deep, 0.55, 0.8, 0.1)
    for by in (WAIST + 3.5, WAIST + 16.5):
        paint.dot(98, by + 0.8, 2.9, deep, 0.8, 0.5)
        paint.dot(98, by, 2.5, (58, 58, 64))
        paint.dot(98, by, 1.75, (32, 32, 36))
        for dx, dy in ((-0.6, -0.6), (0.6, -0.6), (-0.6, 0.6), (0.6, 0.6)):
            paint.dot(98 + dx, by + dy, 0.28, (110, 110, 118))
        paint.dot(97.2, by - 1.4, 0.8, (170, 170, 180), 0.6, 0.3)

    # The portrait fades into the painted cloth.
    top = Image.new("RGBA", size, (0, 0, 0, 0))
    top.paste(portrait, (0, 0))
    fade = Image.new("L", size, 0)
    fade.paste(255, (0, 0, size[0], 190 * FINE))
    fade = fade.filter(ImageFilter.GaussianBlur(3.2 * FINE))
    fade.paste(0, (0, 199 * FINE, size[0], size[1]))
    base = paint.image
    top.putalpha(ImageChops.multiply(top.getchannel("A"), fade))
    base.alpha_composite(top)
    paint.image = base

    # A thin light along the sides, like the one in the portrait.
    for flip in (lambda p: p, mirror):
        paint.line(flip([(px + 1.2, py) for px, py in SIDE[8:15]]), (120, 120, 126), 1.0, 0.45, 0.7)
    paint.line([(54, 260), (76, 262), (97, 262.4)], lit, 0.5, 0.35, 0.2)
    paint.line([(146, 260), (126, 262), (107, 262.4)], lit, 0.5, 0.35, 0.2)

    # Cut the jacket out.
    left = smooth(SIDE)
    hem = smooth([(55, 262), (74, 263.8), (97, 263.5)])
    right = [(2 * MIDDLE - px, py) for px, py in reversed(left)]
    outline = [*left, *hem, *smooth(CUTAWAY), *[(2 * MIDDLE - px, py) for px, py in reversed(hem)][3:], *right]
    big = Image.new("L", (size[0] * 2, size[1] * 2), 0)
    ImageDraw.Draw(big).polygon([(px * FINE * 2, py * FINE * 2) for px, py in outline], fill=255)
    mask = big.resize(size, Image.Resampling.LANCZOS)
    above = Image.new("L", size, 0)  # everything above the collar belongs to the head
    ImageDraw.Draw(above).polygon([(0, 0), (size[0], 0), *reversed(fine([(0, 90), (77, 90), *collar_line(), (123, 90), (200, 90)]))], fill=255)
    mask = ImageChops.subtract(mask, above.filter(ImageFilter.GaussianBlur(1)))
    drawn = Image.new("L", size, 255)
    drawn.paste(portrait.getchannel("A").crop((0, 0, size[0], 180 * FINE)), (0, 0))
    jacket = paint.image
    jacket.putalpha(ImageChops.multiply(mask, drawn))

    # Trousers show below, between the legs.
    result = Image.new("RGBA", size, (0, 0, 0, 0))
    seat = Image.new("L", size, 0)
    ImageDraw.Draw(seat).polygon(fine([(64, 240), (136, 240), (134, 262), (118, 268), (100, 273), (82, 268), (66, 262)]), fill=255)
    result.paste(Image.new("RGBA", size, (38, 38, 40, 255)), (0, 0), seat.filter(ImageFilter.GaussianBlur(1.5)))
    result.alpha_composite(jacket)
    return result


def torso_back(front: Image.Image) -> Image.Image:
    """The jacket from behind: plain cloth, a center seam, a vent and the collar."""
    alpha = front.getchannel("A")
    y, x = np.mgrid[:front.height, :front.width] / FINE
    around = np.clip((x - MIDDLE) / 50, -1, 1)
    form = 1.12 - 0.42 * np.abs(around) ** 2.4 - 0.12 * np.clip((y - 230) / 34, 0, 1) - 0.1 * around
    form += 0.09 * np.exp(-(((np.abs(x - MIDDLE) - 24) / 10) ** 2 + ((y - 172) / 20) ** 2))  # shoulder blades
    pixels = np.dstack([np.clip(tone * form, 0, 255) for tone in (46, 46, 49)] + [np.full(form.shape, 255.0)])
    paint = Paint(Image.fromarray(pixels.astype(np.uint8), "RGBA"))
    deep, lit = (18, 18, 21), (92, 92, 99)
    paint.line([(100, 141), (100.4, 190), (100, 236)], deep, 0.7, 0.7, 0.2)
    paint.line([(101, 141), (101.4, 190), (101, 236)], lit, 0.6, 0.3, 0.3)
    paint.line([(100, 234), (100.6, 250), (101.5, 266)], deep, 1.4, 0.95, 0.2)
    for points in ([(72, 182), (74, 204), (72, 236)], [(128, 182), (126, 204), (128, 236)]):
        paint.line(points, deep, 0.6, 0.5, 0.25)
    for points in ([(94, 226), (82, 223), (68, 217)], [(106, 226), (118, 223), (132, 217)]):
        paint.line(points, deep, 1.6, 0.35, 1.1)
    # The collar stands around the neck and covers its lower end.
    collar = [*smooth([(75, 122), (87, 119.5), (100, 118.8), (113, 119.5), (125, 122)]),
              *smooth([(131, 137), (117, 143), (100, 145), (83, 143), (69, 137)])]
    paint.shape([(px, py + 1.6) for px, py in collar], deep, 0.7, 1.2)
    paint.shape(collar, (52, 52, 56))
    paint.line(collar[len(collar) // 2:], deep, 0.7, 0.8, 0.15)
    paint.line([(77, 122.6), (100, 119.6), (123, 122.6)], (232, 232, 234), 1.5, 0.95, 0.1)  # a sliver of shirt
    cover = Image.new("L", front.size, 0)
    ImageDraw.Draw(cover).polygon(fine(collar), fill=255)
    middle = Image.new("L", front.size, 0)  # closes the neck opening and the front cutaway
    ImageDraw.Draw(middle).polygon(fine([(80, 132), (120, 132), (120, 262.6), (80, 262.6)]), fill=255)
    result = paint.image
    result.putalpha(ImageChops.lighter(ImageChops.lighter(alpha, middle), cover).filter(ImageFilter.GaussianBlur(0.7)))
    return result


def main() -> None:
    save = lambda name, image: image.save(PARTS / f"avatar-{name}.png", optimize=True)
    awake = load(False)
    save("body-neutral", head(awake))
    save("body-closed", head(load(True)))
    front = torso(awake)
    save("torso", front)
    save("torso-back", torso_back(front))
    for shape in ("open", "fist"):
        save(f"hand-{shape}", sculpt.hand("human", shape, SKIN, SUIT))
    for name, side in (("left", -1), ("right", 1)):
        save(f"foot-{name}", sculpt.foot("oxford", side, LEATHER, SUIT))
        save(f"heel-{name}", sculpt.foot("oxford", side, LEATHER, SUIT, back=True))

    at = lambda x, y: [round((x - MIDDLE) * UNIT, 1), round((y - FLOOR) * UNIT, 1)]
    hand_size, foot_size = 0.74, 0.8
    hx, hy = sculpt.HAND_BOX[:2]
    fx, fy = sculpt.FOOT_BOX[:2]
    hands = {
        name: {"src": f"avatar-hand-{name}", "wrist": [-hx * sculpt.PIXELS, (3 - hy) * sculpt.PIXELS], "angle": 0,
               "scale": round(hand_size / sculpt.PIXELS, 4), "reach": round(reach * hand_size)}
        for name, reach in (("open", 100), ("fist", 84))
    }
    hem = 27  # where the trouser leg ends, measured on the shoe
    ankle = round((hem - sculpt.GROUND) * foot_size, 1)
    legs = {
        "length": round(abs(at(0, 250)[1] - ankle) * 1.05), "knees": 0.35,
        "tube": {"root": 43, "top": 51, "width": 43, "soft": True, "look": "cloth", "accent": "#151517",
                 "colors": ["#19191b", "#303033", "#66666c"]},
    }
    for name, side in (("left", -1), ("right", 1)):
        legs[name] = {
            "hip": at(MIDDLE + side * 18.5, 250), "ankle": [side * 32, ankle],
            "shoe": {"src": f"avatar-foot-{name}", "ankle": [-fx * sculpt.PIXELS, (hem - fy) * sculpt.PIXELS],
                     "scale": round(foot_size / sculpt.PIXELS, 4),
                     "back": {"src": f"avatar-heel-{name}", "ankle": [-fx * sculpt.PIXELS, (hem - fy) * sculpt.PIXELS],
                              "scale": round(foot_size / sculpt.PIXELS, 4)}},
        }
    height = round((FLOOR - TOP) * UNIT)
    x, y = at(0, 0)
    sleeve = {"root": 35, "top": 47, "width": 35, "soft": True, "look": "cloth", "overHand": True, "accent": "#141416",
              "colors": ["#1b1b1d", "#343437", "#707076"]}
    rig = {
        "height": height, "width": 330,
        "seat": {"height": 112, "drop": 80, "dangle": 0, "width": 190},
        "body": {
            "x": x, "y": y, "scale": UNIT / FINE, "pivot": at(MIDDLE, 256), "neck": at(*NECK),
            "torso": {"src": "avatar-torso", "x": x, "y": y, "back": {"src": "avatar-torso-back"}},
            "faces": {"neutral": {"src": "avatar-body-neutral"}, "closed": {"src": "avatar-body-closed"}},
        },
        "tube": sleeve,
        "arms": {"upper": 66, "lower": 62, "relax": 21, "elbows": 0.3, "left": at(46.5, 162), "right": at(153.5, 162)},
        "hands": {**hands, "palm": hands["open"]},
        "legs": legs,
    }
    (ROOT / "rigs" / "avatar.json").write_text(json.dumps(rig, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"  avatar       {rig['width']}x{height}  full body")


if __name__ == "__main__":
    main()
