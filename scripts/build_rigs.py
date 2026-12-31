#!/usr/bin/env python3
"""Turn flat pets into puppets, with or without limbs: python scripts/build_rigs.py [pet ...]

Finds shoulders and hips from each pet's outline and writes rigs/<id>.json plus
the images it needs in rigs/parts/. Run split_faces.py and process_pets.py afterwards. Heart and
Chrono are not in this list: their rigs are placed by hand, and share the
blue gloves made here. Avatar has build_avatar.py.
"""

import json
import sys
from concurrent.futures import ProcessPoolExecutor

import numpy as np
from PIL import Image

import sculpt

from cut_rig_parts import PARTS, ROOT, close_eyes, raw

# Settings per pet; everything has a default.
#   limbs      color of arms and legs, as (r, g, b); default: sampled from the body
#   hand, foot (style, color, accent color); the styles are in sculpt.py, and
#              None as color means the color of the limbs
#   width      of arms and legs in units: (where they leave the body, at the end)
#   look       pattern along the limbs, drawn in `accent`: "rings", "twist",
#              "beads" (a chain of soft segments) or "bones"
#   flow       strength of a swelling that travels along the limbs, 0 to 1
#   shoulder   height of the shoulders, 0 top to 1 bottom of the body
#   inset      how far inside the outline the arms start, in units
#   center     where the middle of the character is, 0 left to 1 right
#   hips       distance of each hip from the middle, in units
#   arms, legs False leaves them off: for objects with feet of their own,
#              shapes that already look like limbs, and portraits
BODY_ONLY = {"arms": False, "legs": False}
CREAM, SUN, SKY, LEAF = (250, 232, 200), (255, 205, 70), (62, 112, 232), (150, 205, 70)
PETS = {
    # Rain boots, of course.
    "bladder": {"arms": False, "foot": ("boot", SKY, SUN), "width": (58, 25)},
    # A skeleton of its own.
    "bone": {"limbs": (240, 222, 184), "look": "bones", "hand": ("bone", None, None), "foot": ("bone", None, None),
             "shoulder": 0.72, "inset": 12},
    # Nerve fibers: insulated like axons, ending in glowing synapses.
    "brain": {"look": "beads", "hand": ("nerve", None, SUN), "foot": ("sneaker", (126, 92, 214), SUN), "width": (62, 24)},
    "cards": BODY_ONLY,
    "couch": BODY_ONLY,
    # Liquid all the way down to the puddles.
    "drop": {"hand": ("liquid", None, None), "foot": ("puddle", None, None), "width": (74, 21), "flow": 0.42},
    "ear": BODY_ONLY,
    "eye": BODY_ONLY,
    # A garden sprite: tendrils, leafy fingers and curly shoes.
    "gallbladder": {"hand": ("leaf", None, None), "foot": ("elf", (52, 128, 74), SUN), "width": (66, 20)},
    # Red and blue vessels twisted around each other.
    "kidney": {"center": 0.4, "look": "twist", "accent": SKY, "hand": ("mitt", SKY, SUN), "foot": ("boot", SUN, SKY),
               "width": (62, 26)},
    # Windpipes with rings of cartilage, air sacs for fingers, clouds to stand on.
    "lungs": {"look": "rings", "accent": (255, 226, 218), "hand": ("airway", None, (255, 190, 196)),
              "foot": ("cloud", (232, 242, 252), None), "width": (64, 26)},
    "monitor": BODY_ONLY,
    "stethoscope": BODY_ONLY,
    # Swallowing: a swelling travels down each limb.
    "stomach": {"center": 0.58, "hand": ("mitt", CREAM, (232, 78, 62)), "foot": ("sneaker", (232, 78, 62), SUN),
                "width": (66, 27), "flow": 0.3},
    # A plush toy: short, stuffed limbs and padded paws.
    "teddy": {"hand": ("paw", None, (240, 205, 160)), "foot": ("paw", None, (240, 205, 160)), "width": (72, 42)},
    "thyroid": BODY_ONLY,
    # A ballet dancer.
    "uterus": {"arms": False, "hips": 38, "foot": ("slipper", (214, 60, 120), (255, 214, 222)), "width": (56, 21)},
    "virus": BODY_ONLY,
    "whiteboard": BODY_ONLY,
}

# Closed eyes for artwork without a "-sleep" picture; pixels in raw/<id>.webp.
WHITE_LIDS = {"light": (243, 243, 238), "dark": (196, 196, 188), "lash": (105, 105, 100)}
LIDS = {
    "cards": {"eyes": ((131, 149, 29, 28), (232, 144, 29, 28)), "lenses": ((137, 153, 41), (235, 149, 41)),
              "nose": (182, 175, 26, 24), **WHITE_LIDS},
    "whiteboard": {"eyes": ((122, 84, 25, 24), (200, 82, 25, 24)), "lenses": ((124, 86, 31), (199, 85, 31)),
                   "nose": (163, 101, 20, 17), **WHITE_LIDS},
    "avatar": {"eyes": ((81, 77, 12, 9), (117, 77, 12, 9)), "lenses": ((79, 77, 13), (118, 77, 13)),
               "nose": (99, 92, 11, 9), "light": (244, 186, 150), "dark": (222, 152, 116), "lash": (96, 52, 36)},
}

GROUND_TO_ANKLE = sculpt.GROUND
GROUND_TO_BODY = 150


def load_faces(pet: str) -> dict[str, Image.Image]:
    """The body awake and asleep, on one canvas and aligned at the bottom."""
    awake = raw(pet)
    asleep = close_eyes(awake, **LIDS[pet]) if pet in LIDS else raw(f"{pet}-sleep")
    size = (max(awake.width, asleep.width), max(awake.height, asleep.height))
    faces = {}
    for name, image in (("neutral", awake), ("closed", asleep)):
        canvas = Image.new("RGBA", size, (0, 0, 0, 0))
        canvas.paste(image, ((size[0] - image.width) // 2, size[1] - image.height))
        faces[name] = canvas
    box = faces["neutral"].getchannel("A").point(lambda a: 255 if a > 40 else 0).getbbox()
    return {name: image.crop(box) for name, image in faces.items()}


def limb_color(image: Image.Image, given) -> np.ndarray:
    if given is None:
        rgba = np.asarray(image).astype(int)
        opaque = rgba[rgba[..., 3] > 250][:, :3]
        colorful = opaque[(opaque.max(axis=1) - opaque.min(axis=1) > 50) & (opaque.max(axis=1) > 110)]
        # The most common color, not the average, which highlights would wash out.
        bins, counts = np.unique(colorful // 16, axis=0, return_counts=True)
        given = colorful[(colorful // 16 == bins[counts.argmax()]).all(axis=1)].mean(axis=0)
    return np.array(given, float)


def tones(base: np.ndarray) -> list[str]:
    """Shade, color and light of a limb."""
    light = base + (255 - base) * 0.42
    return ["#" + "".join(f"{round(v):02x}" for v in tone) for tone in (base * 0.76, base, light)]


def build(pet: str) -> str:
    options = PETS[pet]
    faces = load_faces(pet)
    for name, image in faces.items():
        image.save(PARTS / f"{pet}-body-{name}.png", optimize=True)

    body = faces["neutral"]
    has_arms, has_legs = options.get("arms", True), options.get("legs", True)
    lift = GROUND_TO_BODY if has_legs else 0
    solid = np.asarray(body.getchannel("A")) > 128
    scale = min(400 / body.width, 400 / body.height)
    wide, tall = body.width * scale, body.height * scale
    left, top = -wide * options.get("center", 0.5), -lift - tall

    def edge(side: int, fraction: float) -> float:
        """x of the outline at a height of the body."""
        columns = np.flatnonzero(solid[min(int(fraction * body.height), body.height - 1)])
        return left + (columns[0] if side < 0 else columns[-1]) * scale

    def underside(x: float) -> float:
        """Lowest solid point of the body in a column."""
        column = int(np.clip((x - left) / scale, 0, body.width - 1))
        return top + np.flatnonzero(solid[:, column])[-1] * scale

    level, inset = options.get("shoulder", 0.58), options.get("inset", 16)
    shoulders = {
        name: [round(edge(side, level) - side * inset), round(top + tall * level)]
        for name, side in (("left", -1), ("right", 1))
    }
    spread = options.get("hips", 48)
    hips = {name: [side * spread, round(underside(side * spread) - 26)]
            for name, side in (("left", -1), ("right", 1))}
    longest = max(-GROUND_TO_ANKLE - y for _, y in hips.values())

    color = limb_color(body, options.get("limbs"))
    save = lambda name, image: image.save(PARTS / f"{pet}-{name}.png", optimize=True)
    size = round(1 / sculpt.PIXELS, 4)

    legs = {"length": round(longest * 1.1 + (40 if has_legs and options["foot"][0] == "cloud" else 8))}
    if has_legs:
        style, main, accent = options["foot"]
        x0, y0 = sculpt.FOOT_BOX[:2]
        for name, side in (("left", -1), ("right", 1)):
            save(f"foot-{name}", sculpt.foot(style, side, main or tuple(color), accent or tuple(color)))
            save(f"heel-{name}", sculpt.foot(style, side, main or tuple(color), accent or tuple(color), back=True))
            sink = 32 if style == "cloud" else 0  # the leg stands inside it
            legs[name] = {
                "hip": hips[name],
                "ankle": [hips[name][0] + side * 5, sink - GROUND_TO_ANKLE],
                "shoe": {"src": f"{pet}-foot-{name}", "ankle": [-x0 * sculpt.PIXELS, (sink - y0) * sculpt.PIXELS], "scale": size, "over": True,
                         "back": {"src": f"{pet}-heel-{name}", "ankle": [-x0 * sculpt.PIXELS, (sink - y0) * sculpt.PIXELS], "scale": size}},
            }

    hands = {}
    if has_arms:
        style, main, accent = options["hand"]
        x0, y0 = sculpt.HAND_BOX[:2]
        for name in ("open", "fist"):
            save(f"hand-{name}", sculpt.hand(style, name, main or tuple(color), accent or tuple(color)))
            hands[name] = {"src": f"{pet}-hand-{name}", "wrist": [-x0 * sculpt.PIXELS, -y0 * sculpt.PIXELS],
                           "angle": 0, "scale": size, "reach": 88 if name == "open" else 64}
        hands["palm"] = hands["open"]

    # Without legs, some headroom keeps the body about as large as its friends'.
    height = round(tall + (GROUND_TO_BODY if has_legs else 70))
    width = max(-2 * left, 2 * (left + wide))
    if has_arms:
        width = max(width, shoulders["right"][0] - shoulders["left"][0] + 150)
    rig = {
        "height": height,
        "width": round(width),
        "visibleHeight": round((tall + lift) / height, 4),
        "body": {
            "x": round(left, 1), "y": round(top, 1), "scale": round(scale, 4),
            "pivot": [0, -GROUND_TO_BODY - 14 if has_legs else 0],
            "faces": {name: {"src": f"{pet}-body-{name}"} for name in faces},
        },
    }
    if has_arms or has_legs:
        root, end = options.get("width", (60, 25))
        rig["tube"] = {"root": root, "width": end, "colors": tones(color)}
        for key in ("look", "flow"):
            if key in options:
                rig["tube"][key] = options[key]
        if "accent" in options:
            rig["tube"]["accent"] = tones(np.array(options["accent"], float))[1]
        if options.get("look") == "bones":
            save("limb", sculpt.long_bone(tuple(color)))
            rig["tube"]["bone"] = {"src": f"{pet}-limb", "scale": size, "top": [22 * sculpt.PIXELS, 12 * sculpt.PIXELS]}
    if has_arms:
        rig["arms"] = {"upper": 88, "lower": 84, **shoulders}
        rig["hands"] = hands
    if has_legs:
        rig["legs"] = legs
    else:
        # How far the part touching the ground reaches, to rock on its edge.
        touching = np.flatnonzero(solid[-max(1, body.height // 25):].any(axis=0))
        rig["body"]["base"] = [round(left + touching[0] * scale), round(left + touching[-1] * scale)]
    (ROOT / "rigs" / f"{pet}.json").write_text(json.dumps(rig, indent=2) + "\n", encoding="utf-8", newline="\n")
    limbs = " + ".join(name for name, on in (("arms", has_arms), ("legs", has_legs)) if on) or "body only"
    return f"  {pet:<12} {rig['width']}x{height}  {limbs}"


if __name__ == "__main__":
    chosen = sys.argv[1:] or list(PETS)
    if unknown := set(chosen) - set(PETS):
        sys.exit(f"Not in PETS: {', '.join(sorted(unknown))}")
    for shape in ("open", "fist"):
        sculpt.hand("mitt", shape, SKY, sculpt.WHITE).save(PARTS / f"glove-{shape}.png", optimize=True)
    with ProcessPoolExecutor(max_workers=min(6, len(chosen))) as pool:
        for line in pool.map(build, chosen):
            print(line)
