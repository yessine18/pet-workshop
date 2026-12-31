"""A tiny 3D sculptor for hands and feet, used by build_rigs.py.

Shapes are balls, tapered rods and ellipsoids that melt together like clay.
They are rendered from the front with one soft light from the upper left, to
match the glossy artwork. Units are rig units: x right, y down, z to the viewer.
Hands have the wrist at 0,0 and point up; feet have the ankle at 0,0 and stand
on y = GROUND. Everything is drawn for the right side; `side` = -1 mirrors it.
"""

import numpy as np
from PIL import Image, ImageDraw

GROUND = 74
PIXELS = 1.6  # output pixels per unit

WHITE = (250, 248, 244)


class Clay:
    """Colors are (r, g, b) or (r, g, b, gloss), with gloss from 0 dull to 1 shiny.

    `melt` is True to melt into the parts before it, False to sit on top, or a
    number: how softly it melts. `skin` gives shadows a warm glow.
    """

    def __init__(self, blend: float = 6, skin: bool = False):
        self.parts, self.blend, self.skin = [], blend, skin
        self.view = np.eye(3)  # turns the model; see turned()
        self.floor = None      # cuts everything but slabs flat at this height
        self.etch = None       # function from model points to a brightness, for fine lines
        self.quality = 1.5     # supersampling

    def rod(self, a, b, ra, rb=None, color=WHITE, melt=True):
        self.parts.append(("rod", np.array(a, float), np.array(b, float), (ra, ra if rb is None else rb), color, melt))
        return self

    def ball(self, at, r, color=WHITE, melt=True):
        return self.rod(at, at, r, r, color, melt)

    def egg(self, at, radii, color=WHITE, melt=True):
        self.parts.append(("egg", np.array(at, float), np.array(radii, float), None, color, melt))
        return self

    def slab(self, a, b, ra, rb, top, bottom, color=WHITE):
        """A flat plate, such as a sole: a tapered outline in x and z between two heights."""
        self.parts.append(("slab", np.array(a, float), np.array(b, float), (ra, rb, top, bottom), color, False))
        return self

    def turned(self, yaw=0, pitch=0, roll=0, about=(0, 0, 0)):
        """Look at the model from another side. Degrees: yaw to its left, pitch from above."""
        y, p, r = np.radians([yaw, pitch, roll])
        turn = np.array([[np.cos(y), 0, np.sin(y)], [0, 1, 0], [-np.sin(y), 0, np.cos(y)]])
        nod = np.array([[1, 0, 0], [0, np.cos(p), np.sin(p)], [0, -np.sin(p), np.cos(p)]])
        lean = np.array([[np.cos(r), -np.sin(r), 0], [np.sin(r), np.cos(r), 0], [0, 0, 1]])
        self.view = lean @ nod @ turn
        self.about = np.array(about, float)
        return self

    def model(self, p):
        """Points of the picture in the coordinates of the model."""
        return p if self.view is None or (self.view == np.eye(3)).all() else (p - self.about) @ self.view + self.about

    def curl(self, points, ra, rb, color=WHITE, melt=True):
        """A rod through several points, thinning along the way."""
        steps = len(points) - 1
        for i in range(steps):
            self.rod(points[i], points[i + 1], ra + (rb - ra) * i / steps, ra + (rb - ra) * (i + 1) / steps, color, melt)
        return self

    def distances(self, p):
        for kind, a, b, radii, _, _ in self.parts:
            if kind == "slab":
                flat = Clay()
                flat.parts = [("rod", a * [1, 0, 1], b * [1, 0, 1], radii[:2], None, False)]
                around = next(flat.distances(p * [1, 0, 1])) + 1.2
                height = np.abs(p[..., 1] - (radii[2] + radii[3]) / 2) - (radii[3] - radii[2]) / 2 + 1.2
                yield np.minimum(np.maximum(around, height), 0) + np.hypot(np.maximum(around, 0), np.maximum(height, 0)) - 1.2
            elif kind == "rod":
                # A cone with round ends, without a crease where they meet.
                length = float(np.linalg.norm(b - a))
                slope = (radii[0] - radii[1]) / length if length else 1
                if abs(slope) >= 1:
                    at, r = (a, radii[0]) if radii[0] >= radii[1] else (b, radii[1])
                    yield np.linalg.norm(p - at, axis=-1) - r
                    continue
                axis = (b - a) / length
                along = (p - a) @ axis
                out = np.sqrt(np.maximum(((p - a) ** 2).sum(axis=-1) - along ** 2, 0))
                rise = (1 - slope ** 2) ** 0.5
                k = along * rise - out * slope
                yield np.where(k < 0, np.hypot(out, along) - radii[0],
                               np.where(k > rise * length, np.hypot(out, along - length) - radii[1],
                                        out * rise + along * slope - radii[0]))
            else:
                k0 = np.linalg.norm((p - a) / b, axis=-1)
                k1 = np.linalg.norm((p - a) / b ** 2, axis=-1)
                yield k0 * (k0 - 1) / np.maximum(k1, 1e-6)

    def field(self, p):
        total = None
        p = self.model(p)
        for part, d in zip(self.parts, self.distances(p)):
            if self.floor is not None and part[0] != "slab":
                d = np.maximum(d, p[..., 1] - self.floor)
            if total is None:
                total = d
            else:
                k = self.blend if part[5] is True else part[5] or 1.2
                h = np.maximum(k - np.abs(total - d), 0) / k
                total = np.minimum(total, d) - h * h * k / 4
        return total

    def paint(self, p):
        """Color of the nearest part, crossing over softly between melted ones."""
        distances = np.stack(list(self.distances(self.model(p))))
        soft = np.array([2.2 if part[5] else 0.7 for part in self.parts])[:, None]
        weights = np.exp(-np.clip((distances - distances.min(axis=0)) / soft, 0, 40))
        # Parts laid on top, such as pads, win where they reach the surface.
        weights *= np.array([1 if part[5] else 25 for part in self.parts])[:, None]
        colors = np.array([(*part[4], 1)[:4] for part in self.parts], float)
        return (weights[..., None] * colors[:, None]).sum(axis=0) / weights.sum(axis=0)[..., None]

    def render(self, box) -> Image.Image:
        x0, y0, x1, y1 = box
        fine = PIXELS * self.quality
        xs = np.arange(x0 + 0.5 / fine, x1, 1 / fine)
        ys = np.arange(y0 + 0.5 / fine, y1, 1 / fine)
        gx, gy = np.meshgrid(xs, ys)
        p = np.stack([gx, gy, np.full(gx.shape, float(getattr(self, "render_from", 70)))], axis=-1).reshape(-1, 3)
        live = np.arange(len(p))
        hit = np.zeros(len(p), bool)
        for _ in range(90):
            d = self.field(p[live])
            touching = d < 0.08
            hit[live[touching]] = True
            p[live, 2] -= np.where(touching, 0, d * 0.85)
            live = live[~touching & (p[live, 2] > -60)]
            if not len(live):
                break

        s = p[hit]
        e = 0.5
        normal = np.stack([self.field(s + e * axis) - self.field(s - e * axis) for axis in np.eye(3)], axis=-1)
        normal /= np.maximum(np.linalg.norm(normal, axis=-1, keepdims=True), 1e-6)
        light = np.array([-0.42, -0.62, 0.66])
        light /= np.linalg.norm(light)
        half = light + [0, 0, 1]
        half /= np.linalg.norm(half)

        lit = 0.5 + 0.5 * (normal @ light)
        shade = 0.6 + 0.46 * np.clip((lit - 0.12) / 0.75, 0, 1) ** 1.1
        occlusion = np.clip(self.field(s + normal * 7) / 7, 0, 1) * 0.35 + 0.65
        painted = self.paint(s)
        color, shine = painted[:, :3], painted[:, 3:]
        dark = (shade * occlusion)[:, None]
        if self.etch:
            dark = dark * self.etch(self.model(s))[:, None]
        color = color * (dark ** [0.55, 1.05, 1.2] if self.skin else dark)
        rim = np.clip(1 - normal[:, 2], 0, 1) ** 3 * 0.32
        color += (255 - color) * rim[:, None] * (0.3 + 0.7 * shine)
        gloss = np.clip(normal @ half, 0, 1) ** 55 * 0.62 + np.clip(normal @ half, 0, 1) ** 9 * 0.1
        color += (255 - color) * gloss[:, None] * shine

        rgba = np.zeros((len(p), 4))
        rgba[hit, :3], rgba[hit, 3] = np.clip(color, 0, 255), 255
        image = Image.fromarray(rgba.reshape(*gx.shape, 4).round().astype(np.uint8), "RGBA")
        return image.resize((round((x1 - x0) * PIXELS), round((y1 - y0) * PIXELS)), Image.Resampling.LANCZOS)


def human_hand(is_open: bool, color) -> Clay:
    """An adult hand. Open: the palm, thumb on the left. Otherwise relaxed: the
    back of the hand seen from the thumb's side, fingers slightly curled."""
    c = Clay(7, skin=True)
    c.quality = 2.5
    tip = (color[0], color[1] - 14, color[2] - 12, *color[3:])  # rosier fingertips
    nail = (255, 214, 196, 0.7)
    side = 1 if is_open else -1  # the thumb is at -x, or at +x when seen from the back
    c.egg((0, 2, 0), (12.5, 20, 9), color)
    c.egg((1 * side, -27, 0), (17, 20, 8), color)  # palm
    c.egg((-9 * side, -20, 3 * side), (8.5, 15, 7.5), color)  # ball of the thumb
    c.egg((11 * side, -21, 1.5 * side), (7, 15, 7), color)
    # Knuckle x and y, direction in degrees, lengths of the three bones, thickness.
    fingers = [(-11.5, -42, -10, (15, 10, 8), 5.0), (-3.6, -45, -3, (16.5, 11.5, 8.5), 5.2),
               (4.4, -43.5, 4, (15.5, 10.5, 8), 5.0), (11.6, -39, 13, (12, 8, 7), 4.4)]
    joints = []
    for index, (x, y, lean, bones, r) in enumerate(fingers):
        at = np.array([x * side, y, 0.0])
        c.ball(at, r + 0.9, color, 6)
        bend = 6 if is_open else 20 + index * 5
        lean = np.radians(lean * (1 if is_open else 0.35))
        for k, bone in enumerate(bones):
            curl = np.radians(bend * (k + 0.6) * (0.9 if is_open else 1.0))
            step = np.array([np.sin(lean) * np.cos(curl) * side, -np.cos(lean) * np.cos(curl), np.sin(curl) * side])
            end = at + step * bone
            c.rod(at, end, r - k * 0.35, r - (k + 1) * 0.35, tip if k == 2 else color, 2.2)
            if k:
                joints.append((at.copy(), step, r))
            if k == 2 and not is_open:
                c.egg(end + [0, 1.5, 2.6], (2.7, 3.6, 1.6), nail, melt=False)
            at = end
    # The thumb starts at the wrist and stands apart from the palm.
    thumb = [(-9, -12, 3), (-19, -25, 7), (-26, -37, 9), (-30, -48, 9.5)] if is_open else [(-8, -12, 3), (-15.5, -27, 8), (-17, -40, 9), (-15, -51, 8)]
    thumb = [np.array(p, float) * [side, 1, side] for p in thumb]
    for k, (ra, rb) in enumerate(((8, 6.8), (6.6, 5.9), (6.0, 4.9))):
        c.rod(thumb[k], thumb[k + 1], ra, rb, tip if k == 2 else color, 6 if k == 0 else 3)
    if not is_open:
        c.egg(thumb[3] + [1.6, 1.5, 4.2], (3, 4, 1.8), nail, melt=False)
        c.turned(yaw=-38)

    def etch(q):
        light = np.ones(len(q))
        if is_open:
            for at, step, r in joints:  # creases of the fingers
                along = (q - at) @ step
                near = np.linalg.norm((q - at) - along[:, None] * step, axis=1) < r + 1.5
                light -= 0.08 * near * np.exp(-((along / 0.7) ** 2))
            x, y = q[:, 0], q[:, 1]
            inside = (np.abs(x) < 15) & (q[:, 2] > 2)
            for line, strength in ((-37 + 0.012 * (x + 12) ** 2, 0.10), (-31 + 0.016 * (x + 14) ** 2, 0.10)):
                light -= strength * inside * np.exp(-(((y - line) / 0.8) ** 2)) * np.clip((15 - np.abs(x)) / 5, 0, 1)
            around = np.hypot(x + 17, (y + 14) * 0.8)
            light -= 0.11 * inside * (y < -9) * np.exp(-(((around - 14.5) / 0.8) ** 2))
        return light

    c.etch = etch
    return c


def dress_shoe(side: int, color) -> Clay:
    """A laced leather shoe pointing at the viewer and outwards, seen from slightly above.

    The model stands on y = 0 with the heel at -z and the toe at +z.
    """
    c = Clay(9)
    c.quality = 2.5
    c.floor = -6.5
    c.egg((0, -20, -14), (15, 24, 17), color)           # heel
    c.rod((0, -30, -8), (0, -24, 6), 14, 13, color)     # around the ankle
    c.rod((0, -17, 4), (0.5, -11, 36), 14.5, 10.5, color, 12)  # instep
    c.egg((1, -9, 38), (18, 12.5, 23), color, 10)       # ball of the foot and toe
    c.egg((1.5, -8, 50), (14.5, 10, 16), color, 6)
    welt, sole = (58, 50, 48, 0.5), (24, 22, 24, 0.5)
    c.slab((0, 0, -13), (1.2, 0, 44), 16.5, 19.5, -7.5, -4.5, welt)
    c.slab((0, 0, -13), (1.2, 0, 44), 16, 19, -4.8, -1.5, sole)
    c.slab((0, 0, -15), (0, 0, -8), 16, 16, -5, 3, sole)  # the heel block

    def etch(q):
        light = np.ones(len(q))
        x, y, z = q.T
        upper = y < -8
        groove = lambda d, width, depth: depth * upper * np.exp(-((d / width) ** 2))
        light -= groove(z - 39 + 0.02 * x ** 2, 0.8, 0.6)   # toe cap
        light += groove(z - 37 + 0.02 * x ** 2, 0.5, 0.9)   # and its stitching
        lacing = (np.abs(x) < 8.5) & (z > 4) & (z < 25)
        light -= 0.45 * lacing * upper * (np.abs(x) < 1.2)
        light += upper * (np.abs(x) < 8) * sum(np.exp(-(((z - at - x * 0.12) / 1.3) ** 2)) * 1.7 for at in (6, 12, 18, 24))
        light -= groove(np.abs(x) - 9.5, 0.7, 0.45) * (z > 3) * (z < 27)
        return np.clip(light, 0.2, 4)

    c.etch = etch
    return c


# ---- Hands: "open" shows the palm, "fist" is relaxed and half closed ------------

HAND_BOX = (-54, -100, 54, 22)


def hand(style: str, shape: str, color, accent) -> Image.Image:
    c = Clay(7)
    is_open = shape == "open"
    if style == "mitt":  # three fingers, a thumb and a rolled cuff
        c.rod((0, -14, 0), (0, -32, 0), 18, 21, color)
        if is_open:
            c.rod((-13, -44, 0), (-23, -74, 3), 9, 8.5, color).rod((1, -48, 0), (2, -84, 3), 9.5, 9, color)
            c.rod((14, -42, 0), (26, -70, 3), 9, 8, color).rod((-14, -20, 2), (-39, -40, 6), 9, 8, color)
        else:
            for x in (-13, 1, 14):
                c.curl([(x, -44, 2), (x * 1.05, -52, 12), (x, -38, 21)], 9.5, 8.5, color)
            c.curl([(-17, -18, 6), (-22, -28, 14), (-10, -31, 24)], 8.5, 7.5, color)
        c.egg((0, 0, 0), (21, 8.5, 21), accent, melt=False)
    elif style == "nerve":  # branching fibers ending in bright synapses
        c.rod((0, 6, 0), (0, -26, 0), 11, 13, color)
        tips = ([(-31, -52), (-13, -76), (12, -78), (32, -54)] if is_open else [(-24, -42), (-10, -56), (9, -57), (23, -43)])
        for x, y in tips:
            z = 2 if is_open else 14
            c.curl([(x * 0.2, -24, 0), (x * 0.75, y * 0.62, z * 0.6), (x, y, z)], 8, 4.6, color)
            c.ball((x, y - 3, z + 1), 8.6, accent, melt=False)
    elif style == "airway":  # bronchi ending in bunches of air sacs
        c.rod((0, 6, 0), (0, -22, 0), 12, 13, color)
        tips = ([(-28, -46), (0, -64), (28, -46)] if is_open else [(-20, -36), (0, -48), (20, -36)])
        for x, y in tips:
            c.rod((0, -18, 0), (x, y, 3), 9, 6.5, color)
            for dx, dy, dz in ((-7, 0, 3), (7, 0, 3), (0, -8, 2), (0, -1, 9)):
                c.ball((x + dx, y - 5 + dy, 3 + dz), 8, accent)
    elif style == "paw":
        c.egg((0, -26, 0), (28, 29, 22), color)
        spread = 1 if is_open else 0.86
        for x, y in ((-20, -47), (-7, -55), (8, -55), (21, -46)):
            c.ball((x * spread, y * (1 if is_open else 0.95), 3), 10, color)
        if is_open:
            c.egg((0, -23, 18), (14, 11.5, 6), accent, melt=False)
            for x, y in ((-19, -45), (-7, -52), (7, -52), (19, -44)):
                c.egg((x, y, 11), (5.2, 5.6, 4), accent, melt=False)
    elif style == "liquid":  # a splash that happens to have a thumb
        c.rod((0, 4, 0), (0, -30, 0), 11, 20, color)
        if is_open:
            c.curl([(-8, -40, 0), (-14, -62, 2), (-10, -86, 3)], 11, 3.5, color)
            c.curl([(8, -40, 0), (17, -58, 2), (28, -74, 3)], 10, 3.5, color)
            c.curl([(-14, -22, 2), (-32, -34, 4), (-46, -52, 5)], 9, 3, color)
            c.ball((12, -92, 2), 4.6, color)
        else:
            c.curl([(2, -38, 0), (5, -56, 2), (-4, -72, 3)], 14, 3.5, color)
            c.curl([(-14, -22, 4), (-26, -32, 8), (-30, -44, 8)], 8, 3.5, color)
    elif style == "leaf":  # long fingers that curl at the tips
        c.rod((0, 4, 0), (0, -28, 0), 11, 17, color)
        if is_open:
            c.curl([(-9, -38, 0), (-18, -60, 2), (-19, -80, 3), (-10, -87, 4), (-6, -80, 5)], 9.5, 3.6, color)
            c.curl([(6, -40, 0), (10, -64, 2), (19, -80, 3), (28, -78, 4), (27, -70, 5)], 9.5, 3.6, color)
            c.curl([(-14, -18, 2), (-32, -30, 4), (-44, -42, 5), (-42, -52, 6), (-35, -50, 7)], 8.5, 3.4, color)
        else:
            c.curl([(-7, -36, 0), (-12, -54, 8), (-2, -60, 14), (4, -52, 17)], 10, 4.5, color)
            c.curl([(8, -34, 0), (15, -50, 8), (24, -48, 13), (20, -40, 15)], 9.5, 4.5, color)
            c.curl([(-14, -16, 3), (-26, -26, 8), (-22, -36, 11)], 8, 4.5, color)
    elif style == "bone":  # little knuckle bones, just touching
        c = Clay(3)
        c.rod((-7, -2, 0), (-9, -26, 0), 8, 8.5, color).rod((8, -2, 0), (9, -26, 0), 8, 8.5, color)
        fingers = ([(-13, -34, -24, -56, -30, -76), (0, -38, 1, -61, 2, -84), (13, -34, 24, -55, 31, -74), (-17, -14, -34, -26, -46, -40)]
                   if is_open else [(-13, -34, -17, -50, -12, -40), (0, -37, 0, -55, 1, -43), (13, -34, 17, -50, 13, -40), (-16, -13, -27, -25, -18, -32)])
        for ax, ay, bx, by, cx, cy in fingers:
            z = 0 if is_open else 13
            for (x1, y1, z1), (x2, y2, z2) in (((ax, ay, 0), (bx, by, z * 0.5)), ((bx, by, z * 0.5), (cx, cy, z * 1.4))):
                c.rod((x1, y1, z1), (x2, y2, z2), 4.4, 4.4, color).ball((x1, y1, z1), 6.6, color).ball((x2, y2, z2), 6.6, color)
    elif style == "human":  # with a shirt cuff that goes into a sleeve
        c = human_hand(is_open, color)
        image = c.render(HAND_BOX)
        # The cuff is a crisp band, so it is painted rather than sculpted.
        big = Image.new("RGBA", (image.width * 4, image.height * 4), (0, 0, 0, 0))
        draw = ImageDraw.Draw(big)
        at = lambda x, y: ((x - HAND_BOX[0]) * PIXELS * 4, (y - HAND_BOX[1]) * PIXELS * 4)
        for i in range(-76, 77):
            x = i / 4
            tone = 250 - 62 * abs(x / 19 + 0.12) ** 2.6
            hem = -7 - 2.4 * (1 - (x / 19) ** 2) ** 0.5
            draw.rectangle([*at(x - 0.14, hem), *at(x + 0.14, 16)], fill=(round(tone), round(tone), round(tone + 3), 255))
            draw.rectangle([*at(x - 0.14, hem), *at(x + 0.14, hem + 1)], fill=(round(tone * 0.86),) * 3 + (255,))
        image.alpha_composite(big.resize(image.size, Image.Resampling.LANCZOS))
        return image
    else:
        raise ValueError(f"unknown hand style {style}")
    return c.render(HAND_BOX)


# ---- Feet ---------------------------------------------------------------------------

FOOT_BOX = (-62, -26, 62, 80)


def foot(style: str, side: int, color, accent, back: bool = False) -> Image.Image:
    """`back` shows the same foot from behind."""
    c = Clay(8)
    s = side

    def flat(sole_color, x=8):
        """A rounded rubber sole."""
        for z in (0, 12, 22):
            reach = 20 if z < 20 else 14
            c.rod(((x - reach) * s, GROUND - 7, z), ((x + reach) * s, GROUND - 7, z), 7.5, color=sole_color, melt=z > 0)

    if style == "sneaker":
        c.egg((8 * s, 48, 8), (32, 21, 26), color).rod((0, 14, 0), (0, 36, 0), 19, 22, color)
        c.egg((17 * s, 55, 20), (21, 14, 16), WHITE, melt=False)
        c.egg((0, 8, 0), (21, 7.5, 20), WHITE, melt=False)
        flat(WHITE, 9)
        for y, z in ((26, 21), (35, 25.5)):
            c.rod((-9 + 3 * s, y - 1, z), (9 + 3 * s, y + 2, z), 2.7, color=accent, melt=False)
    elif style == "boot":  # rubber boot
        c.rod((0, 8, 0), (0, 44, 0), 22, 21, color).egg((9 * s, 53, 9), (33, 18, 25), color)
        c.egg((0, 5, 0), (25, 7.5, 24), accent, melt=False)
        flat(accent, 9)
    elif style == "paw":  # sitting plush foot, sole towards the viewer
        c.egg((4 * s, 44, 4), (32, 30, 20), color)
        for i, x in enumerate((-19, -6.5, 6.5, 19)):
            c.ball((4 * s + x, 20 + abs(i - 1.5) * 4, 8), 9.5, color)
            c.egg((4 * s + x, 21 + abs(i - 1.5) * 4, 16.5), (5, 5.2, 3.5), accent, melt=False)
        c.egg((4 * s, 50, 22), (16, 14, 5), accent, melt=False)
    elif style == "puddle":
        c.blend = 16
        c.rod((0, 0, 0), (3 * s, 48, 2), 11, 17, color)
        c.rod((-16 * s, 62, 6), (24 * s, 61, 8), 10, 12, color).rod((24 * s, 63, 8), (43 * s, 66, 8), 9, 6, color)
        c.ball((55 * s, GROUND - 5, 8), 4.5, color, melt=False)
    elif style == "elf":  # curled toe with a bell
        c.egg((3 * s, 54, 5), (27, 19, 23), color).rod((0, 12, 0), (0, 40, 0), 16, 19, color)
        c.curl([(18 * s, 58, 9), (38 * s, 57, 11), (50 * s, 44, 11), (47 * s, 31, 11), (38 * s, 32, 12)], 14, 4.5, color)
        c.ball((36 * s, 38, 13), 7, accent, melt=False)
        for x in (-16, -5.5, 5.5, 16):
            c.rod((x, 9, 10), (x * 1.15, 20, 14), 6.5, 3, accent, melt=False)
        c.egg((0, 6, 0), (20, 6, 19), accent, melt=False)
    elif style == "slipper":  # dance shoe with crossed ribbons
        c.rod((0, 0, 0), (0, 40, 0), 12, 13, accent).egg((6 * s, 57, 8), (28, 17, 23), color)
        for y in (6, 22):
            for z in (9, -9):
                c.rod((-12, y, z), (12, y + 13, z), 3.2, color=color, melt=False)
                c.rod((12, y, z), (-12, y + 13, z), 3.2, color=color, melt=False)
        for x in (-1, 1):
            c.egg((6 * s + x * 8, 45, 27), (8, 5.5, 4), WHITE, melt=False)
        c.ball((6 * s, 45, 30), 3.8, WHITE, melt=False)
    elif style == "cloud":  # standing on a puff of breath
        c.blend = 5
        for x, y, z, r in ((-30, 58, 2, 15), (-14, 44, 0, 17), (8, 40, 0, 18), (28, 50, 2, 16), (42, 61, 4, 12),
                           (-16, 60, 12, 14), (4, 58, 16, 16), (24, 61, 13, 13)):
            c.ball((x * s, y, z), r, color)
    elif style == "bone":
        c = Clay(3)
        c.ball((-7, 6, 0), 9, color).ball((8, 6, 0), 9, color).egg((-1 * s, 32, 0), (15, 19, 14), color)
        for x, end in ((-13, -24), (0, 2), (13, 27)):
            c.rod((x * 0.8, 44, 4), (end + 3 * s, 62, 14), 5.2, 5.2, color)
            c.ball((x * 0.8, 44, 5), 7.8, color).ball((end + 3 * s, 64, 15), 9, color)
    elif style == "clog":  # round shoe over a sock, like the ones in Heart's artwork
        c.egg((7 * s, 48, 6), (37, 26, 30), color).egg((0, 16, 0), (17, 13, 16), accent, melt=False)
    elif style == "oxford":  # leather shoe; the trouser leg falls over its top
        c = dress_shoe(s, color)
    else:
        raise ValueError(f"unknown foot style {style}")
    if style == "oxford":
        # Stand it on the ground at the side of the ankle, then turn it.
        c.view = c.turned(yaw=36 * s + 180 * back, pitch=22).view
        c.about = np.zeros(3)
        inner = c.model
        c.model = lambda p: inner(p - [0, 55, 0])
        c.render_from = 110
    elif back:
        c.turned(yaw=180)
    return c.render(FOOT_BOX)


def long_bone(color) -> Image.Image:
    """One bone, 100 units long, drawn downwards from 0,0."""
    c = Clay(5)
    c.rod((0, 6, 0), (0, 50, 0), 10, 7, color).rod((0, 50, 0), (0, 94, 0), 7, 10, color)
    for y in (3, 97):
        c.ball((-7.5, y, 0), 10, color).ball((7.5, y, 0), 10, color)
    return c.render((-22, -12, 22, 112))


if __name__ == "__main__":  # a sheet of everything: python scripts/sculpt.py out.png
    import sys

    pink, cream = (240, 140, 160), (240, 222, 185)
    images = [hand(style, shape, pink, cream) for shape in ("open", "fist")
              for style in ("mitt", "nerve", "airway", "paw", "liquid", "leaf", "bone")]
    images += [foot(style, 1, pink, cream) for style in ("sneaker", "boot", "paw", "puddle", "elf", "slipper", "cloud", "bone")]
    images.append(long_bone(cream))
    sheet = Image.new("RGB", (1420, 640), (222, 230, 225))
    for i, image in enumerate(images):
        sheet.paste(image, (i % 7 * 202 + 4, i // 7 * 205 + 4) if i < 14 else ((i - 14) * 176 % 1408, 420), image)
    sheet.save(sys.argv[1])
