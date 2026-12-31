#!/usr/bin/env python3
"""Lift each pet's face off its body: python scripts/split_faces.py [pet ...]

Run after build_rigs.py or build_avatar.py, and before process_pets.py. From
rigs/parts/<id>-body-neutral.png and -closed.png it makes a body without a face,
a back, and the features as separate images, and writes them to "body" in
rigs/<id>.json. pet-rig.js then slides the features around the body when the
pet turns, and moves brows and mouth for its expressions.
"""

import json
import sys
from concurrent.futures import ProcessPoolExecutor

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter

import sculpt
from cut_rig_parts import PARTS, ROOT, main_piece

# Pixels of <id>-body-neutral.png. The lenses are refined to the nearest ring.
#   lenses  center of the left and right lens, and their radius
#   nose    center
#   mouth   center; "drawn": there is none, so it only appears with an expression
#   flat    share of the width that is left when seen from the side; round if absent
#   from    range of brightness that may be continued behind the face, which
#           keeps shadows, hair and frames out of it
#   within  disc or box that holds the whole face, for one set in a frame
#   nose_size, mouth_size, brows   unusual sizes, in lens radii
#   clear   more ovals to paint over, (x, y, rx, ry)
#   back    how the back differs from the body without its face
CLOGS = {"heart": ((36, 112, 78), 1.0), "chrono": ((226, 48, 56), 1.05)}  # color and size
FACES = {
    "avatar": {"lenses": (318, 319, 490, 319, 62), "nose": (402, 375), "mouth": (407, 436), "round": 190, "middle": 404,
               "nose_size": 1.18, "mouth_size": (1.28, 0.24), "temples": 1.5, "brows": (0.95, 1.82),
               "clear": ((404, 330, 60, 60), (407, 436, 100, 30), (404, 245, 60, 45), (318, 385, 62, 34), (490, 385, 62, 34)), "exact": True, "from": (112, 256), "back": "hair"},
    "bladder": {"lenses": (70, 162, 170, 162, 46), "nose": (121, 191), "mouth": (122, 231)},
    "bone": {"lenses": (66, 160, 152, 160, 39), "nose": (109, 185), "mouth": (111, 221)},
    "brain": {"lenses": (119, 148, 216, 146, 46), "nose": (167, 179), "mouth": (168, 212)},
    "cards": {"lenses": (133, 155, 240, 146, 46), "nose": (183, 185), "mouth": (181, 221), "flat": 0.2, "rows": True, "margin": 9},
    "chrono": {"lenses": (130, 227, 240, 227, 53), "nose": (186, 264), "mouth": (186, 343), "mustache": (188, 300), "flat": 0.34, "from": (236, 256), "within": ("disc", 185, 257, 147),
               "back": ("disc", (185, 257, 152), (56, 121, 95))},
    "couch": {"lenses": (128, 66, 202, 66, 36), "nose": (166, 90), "mouth": (166, 113), "drawn": True, "flat": 0.6, "back": "couch"},
    "drop": {"lenses": (80, 194, 181, 194, 46), "nose": (132, 229), "mouth": (132, 270)},
    "ear": {"lenses": (90, 167, 185, 167, 42), "nose": (140, 197), "mouth": (139, 237), "flat": 0.55},
    "gallbladder": {"lenses": (78, 200, 176, 200, 44), "nose": (125, 232), "mouth": (129, 270)},
    "heart": {"lenses": (115, 223, 243, 222, 57), "nose": (178, 264), "mouth": (182, 308), "sides": (176, 214)},
    "kidney": {"lenses": (80, 161, 167, 156, 48), "nose": (122, 186), "mouth": (123, 223), "middle": 133},
    "lungs": {"lenses": (107, 183, 215, 183, 50), "nose": (163, 223), "mouth": (163, 264)},
    "monitor": {"lenses": (110, 161, 209, 159, 44), "nose": (162, 191), "mouth": (162, 238), "drawn": True, "light": True, "flat": 0.42, "from": (0, 72), "within": ("box", 24, 76, 301, 288),
                "back": ("panel", (22, 73, 300, 288), (226, 232, 231))},
    "stethoscope": {"lenses": (69, 227, 132, 227, 32), "nose": (100, 245), "mouth": (99, 270), "flat": 0.3, "from": (226, 256), "within": ("disc", 98, 231, 79),
                    "back": ("disc", (98, 231, 84), (176, 186, 198))},
    "stomach": {"lenses": (127, 168, 219, 165, 41), "nose": (174, 195), "mouth": (175, 231), "middle": 180},
    "teddy": {"lenses": (100, 160, 227, 159, 56), "nose": (163, 217), "mouth": (165, 273), "mouth_size": (0.62, 0.2), "back": ("ball", (163, 232, 78, 62))},
    "thyroid": {"lenses": (99, 163, 202, 163, 47), "nose": (151, 193), "mouth": (151, 234), "flat": 0.6},
    "uterus": {"lenses": (125, 88, 202, 88, 35), "nose": (163, 111), "mouth": (164, 139), "flat": 0.7},
    "virus": {"lenses": (111, 160, 216, 160, 51), "nose": (162, 192), "mouth": (163, 234), "middle": 163, "round": 118},
    "whiteboard": {"lenses": (126, 86, 201, 85, 34), "nose": (164, 109), "mouth": (164, 141), "drawn": True, "flat": 0.14, "from": (236, 256), "within": ("box", 17, 16, 291, 204),
                   "back": ("panel", (17, 19, 291, 204), (38, 104, 80))},
}


def grow(mask: np.ndarray, by: int) -> np.ndarray:
    return np.asarray(Image.fromarray(mask.astype(np.uint8) * 255).filter(ImageFilter.MaxFilter(by * 2 + 1))) > 0


def soften(mask: np.ndarray, blur: float) -> np.ndarray:
    return np.asarray(Image.fromarray(mask.astype(np.uint8) * 255).filter(ImageFilter.GaussianBlur(blur))).astype(float) / 255


def fill(values: np.ndarray, unknown: np.ndarray, rows: bool = False) -> np.ndarray:
    """Continue the surroundings smoothly into the unknown area."""
    if rows:  # along the rows, which keeps printed lines whole
        out = values.copy()
        index = np.arange(values.shape[1])
        for y in np.flatnonzero(unknown.any(axis=1)):
            known = ~unknown[y]
            if known.sum() > 1:
                for k in range(values.shape[2]):
                    out[y, unknown[y], k] = np.interp(index[unknown[y]], index[known], values[y, known, k])
        return out
    height, width = unknown.shape
    if min(height, width) <= 4 or not unknown.any():
        mean = values[~unknown].mean(axis=0) if (~unknown).any() else 0
        return np.where(unknown[..., None], mean, values)
    # Solve at half the size first, then refine: far quicker than one level.
    h, w = (height + 1) // 2, (width + 1) // 2
    weight = np.zeros((h, w))
    small = np.zeros((h, w, values.shape[2]))
    ys, xs = np.mgrid[:height, :width] // 2
    np.add.at(weight, (ys, xs), ~unknown)
    np.add.at(small, (ys, xs), values * ~unknown[..., None])
    small = fill(small / np.maximum(weight, 1)[..., None], weight == 0)
    out = np.where(unknown[..., None], small[ys, xs], values)
    for _ in range(60):
        padded = np.pad(out, ((1, 1), (1, 1), (0, 0)), mode="edge")
        average = (padded[:-2, 1:-1] + padded[2:, 1:-1] + padded[1:-1, :-2] + padded[1:-1, 2:]) / 4
        out = np.where(unknown[..., None], average, out)
    return out


class Face:
    def __init__(self, image: Image.Image, spec: dict):
        self.rgba = np.asarray(image).astype(float)
        self.rgb, self.alpha = self.rgba[..., :3], self.rgba[..., 3]
        self.ys, self.xs = np.mgrid[:image.height, :image.width].astype(float)
        self.light = self.rgb @ (0.3, 0.59, 0.11)
        x1, y1, x2, y2, r = spec["lenses"]
        self.lenses = [(x1, y1, r), (x2, y2, r)] if spec.get("exact") else [self.ring(x1, y1, r), self.ring(x2, y2, r)]
        self.r = r = (self.lenses[0][2] + self.lenses[1][2]) / 2
        self.spec = spec
        self.masks = self.find()
        everything = np.any(list(self.masks.values()), axis=0)
        for x, y, rx, ry in spec.get("clear", ()):
            everything = everything | self.oval((x, y), rx, ry)
        unknown = grow(everything, spec.get("margin", max(2, round(r * 0.09)))) | (self.alpha < 200) & grow(everything, 2)
        low, high = spec.get("from", (0, 256))
        unknown &= self.within()
        near = self.within() & grow(everything, round(r * 0.45))
        stray = near & ((self.light < low) | (self.light > high))
        unknown_color = unknown | stray | ~self.within() | (self.alpha < 250)
        if low > 200:  # clear shadows from a white dial as well, but not its printing
            unknown = unknown | stray & (self.light > 120) & (self.alpha > 250)
        color = fill(self.rgb, unknown_color, spec.get("rows", False))
        # Where a temple stuck out over the edge, the outline closes behind it.
        inside = fill((self.alpha / 255)[..., None], unknown)[..., 0]
        sharp = np.clip((inside - 0.5) * 5 + 0.5, 0, 1) * 255
        color = np.where((unknown | (self.alpha < 250) & grow(unknown, 1))[..., None], color, self.rgb)
        self.bare = np.dstack([color, np.where(unknown, sharp, self.alpha)])

    def ring(self, x0, y0, r0):
        """The darkest circle near an estimate."""
        angles = np.linspace(0, 2 * np.pi, 48, endpoint=False)
        best = (1e9, x0, y0, r0)
        reach = max(3, round(r0 * 0.12))
        for step in (2, 1):
            _, cx, cy, cr = best
            for r in np.arange(cr - reach, cr + reach + 1, step):
                for x in np.arange(cx - reach, cx + reach + 1, step):
                    for y in np.arange(cy - reach, cy + reach + 1, step):
                        px = np.clip(np.rint(x + r * np.cos(angles)), 0, self.light.shape[1] - 1).astype(int)
                        py = np.clip(np.rint(y + r * np.sin(angles)), 0, self.light.shape[0] - 1).astype(int)
                        score = np.minimum(self.light[py, px], 120).mean()
                        if score < best[0]:
                            best = (score, x, y, r)
            reach = 2
        return best[1:]

    def within(self):
        if "within" not in self.spec:
            return np.ones(self.light.shape, bool)
        kind, *place = self.spec["within"]
        if kind == "disc":
            return self.oval(place[:2], place[2], place[2])
        x0, y0, x1, y1 = place
        return (self.xs > x0) & (self.xs < x1) & (self.ys > y0) & (self.ys < y1)

    def oval(self, center, rx, ry):
        return np.hypot((self.xs - center[0]) / rx, (self.ys - center[1]) / ry) < 1

    def find(self) -> dict[str, np.ndarray]:
        r, spec, light = self.r, self.spec, self.light
        spread = self.rgb.max(axis=2) - self.rgb.min(axis=2)
        solid = self.alpha > 60
        plate = np.zeros(light.shape, bool)
        for x, y, own in self.lenses:
            plate |= self.oval((x, y), own * 1.14, own * 1.14)
        (lx, ly, _), (rx, ry, _) = self.lenses
        bridge = (self.xs > lx) & (self.xs < rx) & (abs(self.ys - (ly + ry) / 2) < r * 0.4) & (light < 90)
        metal = solid & ((light < 72) | (spread < 48) & (light < 205))
        for x, y, side in ((lx, ly, -1), (rx, ry, 1)):
            out = (self.xs - x) * side
            plate |= grow(metal & self.within() & (out > r) & (out < r * spec.get("temples", 2.15)) & (self.ys > y - r * 0.5) & (self.ys < y + r * 0.35), 2)
        plate |= grow(bridge, 1)
        masks = {"plate": plate}
        big = spec.get("nose_size", 1)
        nose = self.oval(spec["nose"], r * 0.6 * big, r * 0.52 * big)
        if "mustache" in spec:
            nose |= grow((light < 110) & self.oval(spec["mustache"], r * 1.5, r * 0.42), 3)
        masks["nose"] = nose
        for name, (x, y, _) in (("brow-left", self.lenses[0]), ("brow-right", self.lenses[1])):
            wide, tall = spec.get("brows", (1.2, 2.35))
            box = (abs(self.xs - x) < r * wide) & (self.ys > y - r * tall) & (self.ys < y - r * 0.8)
            hairs = box & solid & ~plate & (light < 92) & (self.rgb[..., 0] - self.rgb[..., 2] > 8)
            masks[name] = grow(main_piece(hairs) if "brows" in spec else hairs, 3)
        if not spec.get("drawn"):
            around = np.asarray(Image.fromarray(light.astype(np.uint8)).filter(ImageFilter.MedianFilter(2 * round(r * 0.3) + 1))).astype(float)
            masks["mouth"] = grow(self.oval(spec["mouth"], *(v * r for v in spec.get("mouth_size", (0.95, 0.36)))) & (light < around - (7 if "mouth_size" in spec else 14)) & ~nose, 3)
        return masks

    def piece(self, name: str, mask: np.ndarray, solid: np.ndarray | None = None) -> dict:
        """Cut a feature out and save it. What equals the body behind it becomes transparent."""
        differs = np.clip((np.abs(self.rgb - self.bare[..., :3]).max(axis=2) - 5) / 26, 0, 1)
        differs = np.where(self.bare[..., 3] < 128, 1, differs)
        alpha = np.maximum(differs * soften(mask, 0.8), soften(solid, 0.8) if solid is not None else 0) * self.alpha / 255
        ys, xs = np.nonzero(alpha > 0.02)
        x0, y0, x1, y1 = xs.min(), ys.min(), xs.max() + 1, ys.max() + 1
        image = np.dstack([self.rgb, alpha * 255])[y0:y1, x0:x1]
        to_image(image).save(PARTS / f"{name}.png", optimize=True)
        return {"src": name, "x": int(x0), "y": int(y0), "w": int(x1 - x0), "h": int(y1 - y0)}


def to_image(pixels: np.ndarray) -> Image.Image:
    return Image.fromarray(pixels.round().clip(0, 255).astype(np.uint8), "RGBA")


# ---- Backs ---------------------------------------------------------------------

def smoothstep(t: float) -> float:
    return t * t * (3 - 2 * t)


def back_of(face: Face, how) -> np.ndarray:
    """What the pet looks like from behind, not yet mirrored."""
    pixels = face.bare.copy()
    xs, ys = face.xs, face.ys
    if how is None:
        return pixels
    if how == "hair":
        return hair(face)
    if how == "couch":
        # The backrest hides the seat: one smooth cushion between the armrests.
        area = (xs > 26) & (xs < 304) & (ys > 18) & (ys < 186)
        shade = 1.04 - 0.16 * ((ys - 18) / 168) - 0.1 * np.abs((xs - 165) / 139) ** 3
        color = np.array((122, 88, 224))[None, None] * shade[..., None]
        for x in (120, 210):  # two seams
            color *= (1 - 0.2 * np.exp(-(((xs - x) / 2.2) ** 2)) + 0.07 * np.exp(-(((xs - x - 5) / 3) ** 2)))[..., None]
        cover = soften(area, 5)[..., None]
        pixels[..., :3] = pixels[..., :3] * (1 - cover) + color * cover
        return pixels
    kind, place, *rest = how
    if kind == "ball":  # only smoothed over
        inside = face.oval(place[:2], place[2], place[3])
        pixels[..., :3] = fill(pixels[..., :3], inside | (pixels[..., 3] < 250))
        return pixels
    color = np.array(rest[0], float)
    if kind == "disc":
        x, y, radius = place
        distance = np.hypot(xs - x, ys - y) / radius
        area = distance < 1
        shade = 1.05 - 0.14 * distance ** 2 - 0.12 * ((xs - x) + (ys - y)) / radius
        shade *= 1 - 0.22 * np.exp(-(((distance - 0.72) * radius / 2.5) ** 2)) + 0.12 * np.exp(-(((distance - 0.72) * radius / 2.5 - 1.6) ** 2))
    else:
        x0, y0, x1, y1 = place
        area = (xs > x0) & (xs < x1) & (ys > y0) & (ys < y1)
        shade = 1.03 - 0.08 * (xs - x0) / (x1 - x0) - 0.08 * (ys - y0) / (y1 - y0)
        for k in range(4):  # slots, or battens
            y = y0 + (y1 - y0) * (0.35 + k * 0.1)
            slot = (np.abs(ys - y) < 2.6) & (np.abs(xs - (x0 + x1) / 2) < (x1 - x0) * 0.24)
            shade = shade * (1 - 0.3 * soften(slot, 0.8))
    cover = soften(area, 1.2)[..., None] * (pixels[..., 3:] / 255)
    pixels[..., :3] = pixels[..., :3] * (1 - cover) + np.clip(color * shade[..., None], 0, 255) * cover
    return pixels


def hair(face: Face) -> np.ndarray:
    """The back of Avatar's head: his hair grown down to the nape, in strands."""
    pixels = face.bare.copy()
    xs, ys = face.xs, face.ys
    cx, top, nape = 391, 24, 492
    rng = np.random.default_rng(4)
    # The skull without ears and neck, ending in a soft tapered neckline.
    half = np.interp(ys, [150, 300, 400, 450, nape], [205, 178, 150, 118, 62])
    wave = 7 * np.sin(xs / 13) + 5 * np.sin(xs / 7.3 + 1)
    area = (np.abs(xs - cx) < half) & (ys > 130) & (ys < nape + wave)
    turn = np.arctan2(xs - cx, (ys - top) * 0.62 + 60)  # strands fan out from the crown
    lanes = rng.normal(size=400)
    lanes = np.convolve(lanes, np.ones(3) / 3, "same")
    fine = np.interp(turn * 95 + 7 * np.sin(ys / 60) + 200, np.arange(400), lanes)
    broad = np.sin(turn * 17 + 1.2 * np.sin(ys / 75))
    round_off = 1 - 0.45 * np.abs((xs - cx) / 200) ** 2.6 - 0.28 * np.clip((ys - 330) / 160, 0, 1)
    gloss = 0.32 * np.exp(-(((ys - 215 + 0.0011 * (xs - cx) ** 2) / 44) ** 2))
    tone = (1 + 0.13 * fine + 0.13 * broad + gloss) * round_off
    color = np.array((78, 50, 40))[None, None] * tone[..., None]
    cover = soften(area, 5)[..., None]
    pixels[..., :3] = pixels[..., :3] * (1 - cover) + np.clip(color, 0, 255) * cover
    pixels[..., 3] = np.maximum(pixels[..., 3], cover[..., 0] * 255 * (np.abs(xs - cx) < 178))
    return pixels


# ---- Mouths for the expressions ----------------------------------------------------

def draw_mouths() -> None:
    """An open smile and a sad one, 200 units wide; the sad one also for dark screens."""
    k = 4

    def curve(points, steps=40):
        a, b, c, d = np.array(points, float)
        t = np.linspace(0, 1, steps)[:, None]
        return [tuple(p) for p in (1 - t) ** 3 * a + 3 * (1 - t) ** 2 * t * b + 3 * (1 - t) * t * t * c + t ** 3 * d]

    def canvas():
        return Image.new("L", (200 * k, 130 * k), 0)

    def shape(points):
        mask = canvas()
        ImageDraw.Draw(mask).polygon([(x * k, y * k) for x, y in points], fill=255)
        return mask

    def paint(image, color, mask):
        image.alpha_composite(Image.merge("RGBA", [Image.new("L", mask.size, v) for v in color] + [mask]))

    smile = curve([(20, 22), (70, 34), (130, 34), (180, 22)]) + curve([(180, 22), (172, 84), (138, 112), (100, 112)]) + curve([(100, 112), (62, 112), (28, 84), (20, 22)])
    frown = curve([(38, 84), (66, 40), (134, 40), (162, 84)]) + curve([(162, 84), (132, 54), (68, 54), (38, 84)])
    for tone, lip in (("", (74, 20, 22)), ("-light", (92, 240, 160))):
        joy = Image.new("RGBA", (200 * k, 130 * k), (0, 0, 0, 0))
        inside = shape(smile)
        rim = inside.filter(ImageFilter.MaxFilter(4 * k + 1))
        paint(joy, lip, rim.filter(ImageFilter.GaussianBlur(k * 0.6)))
        paint(joy, (44, 8, 12), inside)
        tongue = canvas()
        ImageDraw.Draw(tongue).ellipse([v * k for v in (58, 76, 142, 140)], fill=255)
        paint(joy, (226, 96, 92), ImageChops.multiply(tongue.filter(ImageFilter.GaussianBlur(k)), inside))
        shine = canvas()
        ImageDraw.Draw(shine).ellipse([v * k for v in (76, 82, 108, 98)], fill=120)
        paint(joy, (248, 150, 140), ImageChops.multiply(shine.filter(ImageFilter.GaussianBlur(k * 4)), inside))
        teeth = shape(curve([(27, 27), (72, 38), (128, 38), (173, 27)]) + curve([(170, 44), (128, 57), (72, 57), (30, 44)]))
        paint(joy, (250, 248, 242), ImageChops.multiply(teeth.filter(ImageFilter.GaussianBlur(k * 0.5)), inside))
        sad = Image.new("RGBA", joy.size, (0, 0, 0, 0))
        paint(sad, lip, shape(frown).filter(ImageFilter.MaxFilter(2 * k + 1)).filter(ImageFilter.GaussianBlur(k * 0.4)))
        for name, image in (("sad", sad),) if tone else (("joy", joy), ("sad", sad)):
            image.resize((200, 130), Image.Resampling.LANCZOS).save(PARTS / f"mouth-{name}{tone}.png", optimize=True)


# ---- Putting it together --------------------------------------------------------------

def split(pet: str) -> str:
    path = ROOT / "rigs" / f"{pet}.json"
    rig = json.loads(path.read_text(encoding="utf-8"))
    body = rig["body"]
    images = {name: Image.open(PARTS / f"{pet}-body-{name}.png").convert("RGBA") for name in ("neutral", "closed")}
    save = lambda pixels, name: to_image(pixels).save(PARTS / f"{pet}-{name}.png", optimize=True)

    for side, sign in (("left", -1), ("right", 1)):
        if pet in CLOGS:  # their shoes come from the artwork, which has no back
            color, size = CLOGS[pet]
            x0, y0 = sculpt.FOOT_BOX[:2]
            sculpt.foot("clog", sign, color, sculpt.WHITE, back=True).save(PARTS / f"{pet}-heel-{side}.png", optimize=True)
            rig["legs"][side]["shoe"]["back"] = {
                "src": f"{pet}-heel-{side}", "ankle": [-x0 * sculpt.PIXELS, (sculpt.GROUND + rig["legs"][side]["ankle"][1] / size - y0) * sculpt.PIXELS],
                "scale": round(size / sculpt.PIXELS, 4)}

    if pet == "eye":
        save(eye_back(images["neutral"]), "back")
        body.update(split_eye(images), back={"src": "eye-back"}, flat=0.62)
        body.pop("faces", None)
        path.write_text(json.dumps(rig, indent=2) + "\n", encoding="utf-8", newline="\n")
        return "  eye          brow, lids, tear and back"

    spec = FACES[pet]
    face, asleep = Face(images["neutral"], spec), Face(images["closed"], {**spec, "drawn": True})
    if "sides" in spec:
        # Bumps on the outline where the glasses sat: bridge them from row to row.
        first, last = spec["sides"]
        ends = [np.flatnonzero(face.bare[row, :, 3] > 128)[[0, -1]] for row in (first, last)]
        for row in range(first, last):
            left, right = ends[0] + (ends[1] - ends[0]) * smoothstep((row - first) / (last - first))
            columns = np.arange(face.bare.shape[1])
            face.bare[row, :, 3] *= np.clip(columns - left + 0.5, 0, 1) * np.clip(right - columns + 0.5, 0, 1)
    save(face.bare, "bare")
    save(back_of(face, spec.get("back")), "back")
    (lx, _, _), (rx, _, _) = face.lenses
    split_at = round((lx + rx) / 2)
    parts = {}
    for side, half in (("left", face.xs < split_at), ("right", face.xs >= split_at)):
        for name, source in (("lens", face), ("lid", asleep)):
            # Glass and eyeballs stay solid; only the thin temples fade into the body.
            x, y, r = source.lenses[side == "right"]
            disc = source.oval((x, y), r * 1.05, r * 1.05)
            parts[f"{name}-{side}"] = source.piece(f"{pet}-{name}-{side}", source.masks["plate"] & half, disc & half)
        parts[f"brow-{side}"] = face.piece(f"{pet}-brow-{side}", face.masks[f"brow-{side}"])
    parts["nose"] = face.piece(f"{pet}-nose", face.masks["nose"], face.oval(spec["nose"], face.r * 0.42, face.r * 0.36) if "mustache" not in spec else None)
    if "mouth" in face.masks:
        parts["mouth"] = face.piece(f"{pet}-mouth", face.masks["mouth"])

    solid = face.bare[..., 3] > 128
    level = round((face.lenses[0][1] + face.lenses[1][1]) / 2)
    row = np.flatnonzero(solid[level])
    middle = spec.get("middle", (row[0] + row[-1]) / 2)
    reach = max(abs(parts["lens-left"]["x"] - middle), abs(parts["lens-right"]["x"] + parts["lens-right"]["w"] - middle)) * 1.03
    x, y = spec["mouth"]

    def half_width(y, x0, x1):
        """How far the body reaches at this height, so a feature stays on it when turning."""
        columns = np.flatnonzero(solid[int(np.clip(y, 0, solid.shape[0] - 1))])
        half = min(middle - columns[0], columns[-1] - middle) if len(columns) else 0
        return round(float(max(half * 0.9, abs(x0 - middle) * 1.04, abs(x1 - middle) * 1.04)), 1)

    mouths = {name: {"src": f"mouth-{name}" + ("-light" if name == "sad" and spec.get("light") else ""),
                     "x": round(x - w * face.r / 2, 1), "y": round(y + (dy - w * 0.28) * face.r, 1),
                     "w": round(w * face.r, 1), "h": round(w * face.r * 0.65, 1)}
              for name, w, dy in (("joy", 1.62, 0.1), ("sad", 1.5, 0.6 if spec.get("light") else 0))}
    for name, part in {**parts, **mouths}.items():
        if not name.startswith(("lens", "lid")):
            part["radius"] = half_width(part["y"] + part["h"] * 0.6, part["x"], part["x"] + part["w"])
    body.pop("faces", None)
    body.update(
        bare={"src": f"{pet}-bare"}, back={"src": f"{pet}-back"},
        face={
            "middle": round(float(middle), 1), "radius": round(float(max(reach, spec.get("round", (row[-1] - row[0]) / 2))), 1),
            "lens": round(float(face.r), 1), "parts": parts,
            "mouths": mouths,
        },
    )
    if "flat" in spec:
        body["flat"] = spec["flat"]
    path.write_text(json.dumps(rig, indent=2) + "\n", encoding="utf-8", newline="\n")
    return f"  {pet:<12} lenses {[tuple(int(v) for v in lens) for lens in face.lenses]}, {len(parts)} features"


def split_eye(images: dict[str, Image.Image]) -> dict:
    """One big eye has no mouth, so its brow, its lids and a tear speak for it."""
    awake = np.asarray(images["neutral"]).astype(float)
    ys, xs = np.mgrid[:awake.shape[0], :awake.shape[1]].astype(float)
    light = awake[..., :3] @ (0.3, 0.59, 0.11)
    brow = (awake[..., 3] > 60) & (light < 105) & (awake[..., 0] - awake[..., 2] > 8) & (ys < 66)
    brow = grow(main_piece(brow), 3)
    ball = np.clip(143 - np.hypot(xs - 137, ys - 182) + 0.5, 0, 1) * 255
    rim = soften(abs(np.hypot(xs - 138, ys - 190) - 124) < 7, 0.8)[..., None]
    color = np.array((240, 178, 146.0)) * (1 - rim) + np.array((24, 24, 26.0)) * rim
    bare = np.dstack([np.where(brow[..., None], color, awake[..., :3]), np.where(brow, ball, awake[..., 3])])
    to_image(bare).save(PARTS / "eye-bare.png", optimize=True)

    def put(name, pixels):
        rows, columns = np.nonzero(pixels[..., 3] > 4)
        x0, y0, x1, y1 = columns.min(), rows.min(), columns.max() + 1, rows.max() + 1
        to_image(pixels[y0:y1, x0:x1]).save(PARTS / f"eye-{name}.png", optimize=True)
        return {"src": f"eye-{name}", "x": int(x0), "y": int(y0), "w": int(x1 - x0), "h": int(y1 - y0)}

    asleep = np.asarray(images["closed"].resize(images["neutral"].size)).astype(float)
    glass = soften(np.hypot(xs - 137, ys - 192) < 112, 1.2)
    parts = {
        "brow-left": put("brow", np.dstack([awake[..., :3], soften(brow, 0.8) * awake[..., 3]])),
        "lid-left": put("lid", asleep),  # drawn last: it covers the whole eye
    }
    # A smile pushes the lower lid up.
    skin = np.array((240, 178, 146.0))
    edge = 262 + 0.0028 * (xs - 137) ** 2 * -1
    shade = 1.02 - 0.0016 * (ys - 262)
    cheek = np.dstack([skin * shade[..., None], glass * np.clip(ys - edge + 0.5, 0, 1) * 255])
    cheek[..., :3] *= (1 - 0.35 * np.exp(-np.clip(ys - edge, 0, None) / 2.5))[..., None]
    k = 4
    tear = Image.new("RGBA", images["neutral"].size, (0, 0, 0, 0)).resize((awake.shape[1] * k, awake.shape[0] * k))
    drop = [(196 + 15 * np.sin(a) * np.sin(a / 2) ** 1.3, 268 - 27 * np.cos(a)) for a in np.linspace(0, 2 * np.pi, 80)]
    draw = ImageDraw.Draw(tear)
    draw.polygon([(x * k, y * k) for x, y in drop], fill=(96, 176, 246, 235), outline=(52, 120, 206, 255), width=k)
    draw.ellipse([v * k for v in (188, 274, 194, 284)], fill=(236, 248, 255, 235))
    tear = np.asarray(tear.resize(images["neutral"].size, Image.Resampling.LANCZOS)).astype(float)
    return {"bare": {"src": "eye-bare"}, "face": {
        "middle": 137, "radius": 137, "lens": 100, "fixed": True, "parts": parts,
        "mouths": {"joy": put("joy", cheek), "sad": put("tear", tear)},
    }}


def eye_back(image: Image.Image) -> np.ndarray:
    """A plain white eyeball under the back of its lid."""
    pixels = np.asarray(image).astype(float).copy()
    ys, xs = np.mgrid[:image.height, :image.width]
    cx, cy, radius = 137, 190, 136
    distance = np.hypot(xs - cx, ys - cy) / radius
    shade = 1 - 0.2 * distance ** 3 - 0.1 * ((xs - cx) + (ys - cy)) / radius
    ball = np.array((244, 240, 238))[None, None] * shade[..., None]
    lid = np.array((238, 178, 148))[None, None] * (shade[..., None] * 1.02)
    edge = cy - radius * 0.2 + 0.0016 * (xs - cx) ** 2
    blend = np.clip((ys - edge) / 3 + 0.5, 0, 1)[..., None]
    color = lid * (1 - blend) + ball * blend * (1 - 0.18 * np.exp(-np.clip(ys - edge, 0, None) / 9))[..., None]
    alpha = np.clip((1 - distance) * radius + 0.5, 0, 1) * 255
    return np.dstack([np.clip(color, 0, 255), alpha])


if __name__ == "__main__":
    chosen = sys.argv[1:] or [*FACES, "eye"]
    if unknown := set(chosen) - {*FACES, "eye"}:
        sys.exit(f"Not in FACES: {', '.join(sorted(unknown))}")
    draw_mouths()
    with ProcessPoolExecutor(max_workers=min(6, len(chosen))) as pool:
        for line in pool.map(split, chosen):
            print(line)
