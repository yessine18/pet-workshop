#!/usr/bin/env python3
"""Turn raw pet images into optimized, transparent WebP assets plus a manifest.

    python scripts/process_pets.py --size 512 --quality 85

Originals in raw/ are only ever read. See README.md for every option.
"""

from __future__ import annotations

import argparse
import io
import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

try:
    import numpy as np
    from PIL import Image, ImageCms, ImageFilter, ImageOps, ImageSequence
except ImportError as exc:  # pragma: no cover
    sys.exit(f"Missing dependency: {exc.name}. Run: python -m pip install -r requirements.txt")

ROOT = Path(__file__).resolve().parent.parent
SUPPORTED = {".png": "PNG", ".jpg": "JPEG", ".jpeg": "JPEG", ".webp": "WEBP", ".gif": "GIF"}
CONFIG_NAME = "pets.config.json"
MANIFEST_VERSION = 1

# "<pet>-<state>.webp" is an alternative sprite for <pet>, shown during <state>.
STATES = ("idle", "walk", "jump", "shake", "sleep", "happy", "fall")
FACINGS = ("right", "left", "front")


class PetError(Exception):
    """A problem with one image. Reported, then the batch continues."""


@dataclass
class Source:
    path: Path
    id: str
    image: Image.Image
    format: str
    original_size: tuple[int, int]
    bytes: int
    notes: list[str] = field(default_factory=list)
    frames: list[Image.Image] = field(default_factory=list)  # of an animated image
    durations: list[int] = field(default_factory=list)  # ms per frame
    shadow_removed: bool = False


# --------------------------------------------------------------------------- #
# Loading
# --------------------------------------------------------------------------- #

def slugify(stem: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", stem.lower()).strip("-")


def to_srgb(image: Image.Image) -> Image.Image:
    """Convert to RGBA in sRGB, so colors survive dropping the ICC profile."""
    profile = image.info.get("icc_profile")
    if profile and image.mode in ("RGB", "RGBA", "CMYK"):
        alpha = image.getchannel("A") if image.mode == "RGBA" else None
        base = image.convert("RGB") if image.mode == "RGBA" else image
        try:
            base = ImageCms.profileToProfile(
                base,
                ImageCms.ImageCmsProfile(io.BytesIO(profile)),
                ImageCms.createProfile("sRGB"),
                outputMode="RGB",
            )
        except (ImageCms.PyCMSError, OSError):
            return image.convert("RGBA")
        result = base.convert("RGBA")
        if alpha is not None:
            result.putalpha(alpha)
        return result
    return image.convert("RGBA")


def load(path: Path) -> Source:
    pet_id = slugify(path.stem)
    if not pet_id:
        raise PetError("file name has no letters or digits to build an id from")
    size = path.stat().st_size
    if size == 0:
        raise PetError("file is empty")
    try:
        with Image.open(path) as probe:
            probe.verify()
        with Image.open(path) as handle:
            actual = handle.format or "unknown"
            frames = getattr(handle, "n_frames", 1)
            handle.load()
            image = to_srgb(ImageOps.exif_transpose(handle))
            moving, durations = [], []
            if frames > 1:
                for frame in ImageSequence.Iterator(handle):
                    moving.append(to_srgb(frame.copy()))
                    durations.append(int(frame.info.get("duration", 0)) or 100)
                image = moving[0]
    except PetError:
        raise
    except Exception as exc:  # Pillow raises many types for corrupt files
        raise PetError(f"not a readable image ({exc})") from exc

    if actual not in SUPPORTED.values():
        raise PetError(f"unsupported format {actual}")
    source = Source(path, pet_id, image, actual, image.size, size)
    if SUPPORTED[path.suffix.lower()] != actual:
        source.notes.append(f"extension is {path.suffix} but the content is {actual}")
    if frames > 1:
        source.frames, source.durations = moving, durations
        source.notes.append(f"animated: {frames} frames, {sum(durations) / 1000:.1f} s")
    return source


# --------------------------------------------------------------------------- #
# Background removal
# --------------------------------------------------------------------------- #

def has_transparency(image: Image.Image) -> bool:
    alpha = np.asarray(image.getchannel("A"))
    return float((alpha < 250).mean()) > 0.005


def flood_from_border(mask: np.ndarray) -> np.ndarray:
    """Pixels of `mask` that are connected to the image border."""
    border = np.zeros_like(mask)
    border[0] = border[-1] = border[:, 0] = border[:, -1] = True
    return flood(mask, border)


def flood(mask: np.ndarray, seeds: np.ndarray) -> np.ndarray:
    """Pixels of `mask` that are connected to a seed."""
    reach = mask & seeds

    def sweep(m: np.ndarray, r: np.ndarray) -> np.ndarray:
        index = np.arange(m.shape[1])
        last_reached = np.maximum.accumulate(np.where(r, index, -1), axis=1)
        last_wall = np.maximum.accumulate(np.where(m, -1, index), axis=1)
        return r | (m & (last_reached > last_wall))

    count = -1
    while count != (count := int(reach.sum())):
        reach = sweep(mask, reach)
        reach = sweep(mask[:, ::-1], reach[:, ::-1])[:, ::-1]
        reach = sweep(mask.T, reach.T).T
        reach = sweep(mask.T[:, ::-1], reach.T[:, ::-1])[:, ::-1].T
    return reach


def dilate(mask: np.ndarray, radius: int) -> np.ndarray:
    image = Image.fromarray(mask.astype(np.uint8) * 255)
    return np.asarray(image.filter(ImageFilter.MaxFilter(radius * 2 + 1))) > 0


def remove_flat_background(image: Image.Image, tolerance: float) -> Image.Image:
    """Remove a plain backdrop: flood in from the border, then matte the edge."""
    rgb = np.asarray(image.convert("RGB")).astype(np.float32)
    border = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]])
    backdrop = np.median(border, axis=0)
    border_match = np.linalg.norm(border - backdrop, axis=1) < tolerance
    if border_match.mean() < 0.6:
        raise PetError("the background is not a plain color")

    background = flood_from_border(np.linalg.norm(rgb - backdrop, axis=2) < tolerance)
    if background.mean() > 0.99:
        raise PetError("the character is too close to the background color; lower --bg-tolerance")

    # The 2px rim mixes character and backdrop. Estimate the clean character
    # color from just inside, then solve for how much of it each pixel holds.
    near = dilate(background, 2)
    rim, inside = near & ~background, ~near
    blur = ImageFilter.GaussianBlur(3)
    weight = np.asarray(Image.fromarray(inside.astype(np.uint8) * 255).filter(blur)).astype(np.float32) / 255
    solid = Image.fromarray((rgb * inside[..., None]).astype(np.uint8)).filter(blur)
    clean = np.clip(np.asarray(solid).astype(np.float32) / np.maximum(weight, 1e-3)[..., None], 0, 255)

    span = clean - backdrop
    length = (span ** 2).sum(axis=2)
    coverage = np.clip(((rgb - backdrop) * span).sum(axis=2) / np.maximum(length, 1), 0, 1)
    usable = rim & (weight > 0.02) & (length > 400)

    alpha = np.where(background, 0.0, 1.0)
    alpha[usable] = coverage[usable]
    a = np.maximum(alpha, 0.05)[..., None]
    unmixed = np.clip((rgb - (1 - a) * backdrop) / a, 0, 255)
    rgb = np.where(usable[..., None], unmixed, rgb)
    return Image.fromarray(np.dstack([rgb, alpha * 255]).round().astype(np.uint8), "RGBA")


def remove_shadow(image: Image.Image, backdrop: tuple | None = None) -> Image.Image | None:
    """Take out a soft shadow painted on the ground, or return None if there is none.

    In a transparent image that is a see-through, dark, colorless area at the
    bottom; in one with a plain backdrop, a darker shade of that backdrop.
    """
    pixels = np.asarray(image).astype(np.float32)
    rgb, alpha = pixels[..., :3], pixels[..., 3]
    x0, y0, x1, y1 = content_box(image)
    low = np.arange(image.height)[:, None] > y1 - (y1 - y0) * 0.3
    light, spread = rgb.max(axis=2), rgb.max(axis=2) - rgb.min(axis=2)
    if backdrop is None:
        soft = low & (alpha > 0) & (alpha < 225) & (light < 150) & (spread < 60)
    else:
        color = np.array(backdrop, np.float32)
        share = (rgb @ color) / float(color @ color)
        match = np.abs(rgb - share[..., None] * color).max(axis=2) < 10
        soft = low & (alpha > 0) & match & (share > 0.55) & (share < 1.02)
        soft = flood(soft, dilate(alpha == 0, 2))  # it touches the open background
    # Antialiased edges are thin; a shadow has a core that survives erosion.
    core = ~dilate(~soft, 3)
    if core.sum() < 0.002 * (alpha > 0).sum():
        return None
    columns, rows = np.flatnonzero(core.any(axis=0)), np.flatnonzero(core.any(axis=1))
    if columns[-1] - columns[0] < 1.6 * (rows[-1] - rows[0]):
        return None  # upright, so part of the character
    shadow = flood(soft, core)
    result = pixels.copy()
    result[shadow, 3] = 0
    # Faint leftovers around it, and specks it left behind.
    rest = low & (alpha < 60) & dilate(shadow, 4)
    result[rest, 3] = 0
    return Image.fromarray(result.astype(np.uint8), "RGBA")


def remove_with_rembg(image: Image.Image) -> Image.Image:
    try:
        from rembg import remove
    except ImportError as exc:
        raise PetError(
            "this background needs the optional AI remover: "
            "python -m pip install -r requirements-rembg.txt"
        ) from exc
    return remove(image).convert("RGBA")


def cut_out(source: Source, args: argparse.Namespace) -> list[Image.Image]:
    """Every frame of a picture (usually one) without its background and painted shadow."""
    results = []
    for image in source.frames or [source.image]:
        opaque = args.background == "remove" or args.background == "auto" and not has_transparency(image)
        backdrop = None
        if opaque and args.bg_method != "rembg":
            rgb = np.asarray(image.convert("RGB"))
            backdrop = tuple(np.median(np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]]), axis=0))
        result = remove_background(source, image, args)
        if args.shadows == "remove" and args.background != "keep":
            cleaned = remove_shadow(result, backdrop)
            if cleaned is not None:
                result, source.shadow_removed = cleaned, True
        results.append(result)
    if source.shadow_removed:
        source.notes.append("painted shadow removed; the pet gets a live one")
    source.notes = list(dict.fromkeys(source.notes))
    return results


def remove_background(source: Source, image: Image.Image, args: argparse.Namespace) -> Image.Image:
    if args.background == "keep":
        return image
    if args.background == "auto" and has_transparency(image):
        source.notes.append("kept existing transparency")
        return image

    # Work near output resolution: faster, and extra detail is discarded anyway.
    limit = args.size * 2
    if max(image.size) > limit:
        image = image.copy()
        image.thumbnail((limit, limit), Image.Resampling.LANCZOS)

    if args.bg_method == "rembg":
        result, how = remove_with_rembg(image), "rembg"
    else:
        try:
            result, how = remove_flat_background(image, args.bg_tolerance), "plain-color remover"
        except PetError as exc:
            if args.bg_method == "flat":
                raise
            try:
                result, how = remove_with_rembg(image), "rembg"
            except PetError as fallback:
                raise PetError(f"{exc}; {fallback}") from fallback
    source.notes.append(f"background removed ({how})")
    return result


# --------------------------------------------------------------------------- #
# Framing and export
# --------------------------------------------------------------------------- #

def content_box(image: Image.Image) -> tuple[int, int, int, int]:
    # Alpha of 1-3 out of 255 is invisible noise that would defeat trimming.
    box = image.getchannel("A").point(lambda a: 255 if a > 3 else 0).getbbox()
    if box is None:
        raise PetError("the image is completely transparent")
    return box


def frame_group(images: list[Image.Image], args: argparse.Namespace) -> list[Image.Image]:
    """Trim, scale and pad a pet and its variants onto one shared canvas size.

    Sharing the scale and canvas is what stops a pet from jumping when its
    sprite is swapped for, say, the sleeping version.
    """
    boxes = [content_box(image) for image in images]
    if len({image.size for image in images}) == 1:
        # Same source canvas: the artist already aligned them, keep that.
        union = (min(b[0] for b in boxes), min(b[1] for b in boxes),
                 max(b[2] for b in boxes), max(b[3] for b in boxes))
        boxes = [union] * len(images)
    crops = [image.crop(box) for image, box in zip(images, boxes)]

    width = max(c.width for c in crops)
    height = max(c.height for c in crops)
    # Never upscale: it only adds bytes and blur. CSS scales the display size.
    scale = min(1.0, (args.size - 2 * args.padding) / max(width, height))
    canvas_size = (round(width * scale) + 2 * args.padding, round(height * scale) + 2 * args.padding)

    framed = []
    for crop in crops:
        if scale < 1:
            crop = crop.resize(
                (max(1, round(crop.width * scale)), max(1, round(crop.height * scale))),
                Image.Resampling.LANCZOS,
            )
        canvas = Image.new("RGBA", canvas_size, (0, 0, 0, 0))
        # Bottom-center: feet share the same ground line.
        canvas.paste(crop, ((canvas.width - crop.width) // 2, canvas.height - args.padding - crop.height))
        framed.append(canvas)
    return framed


def encode(image: Image.Image, args: argparse.Namespace) -> bytes:
    # Effort 4 of 6: effort 6 took 40x longer here for files 0.5% smaller.
    buffer = io.BytesIO()
    if args.lossless:
        image.save(buffer, "WEBP", lossless=True, quality=100, method=4)
    else:
        image.save(buffer, "WEBP", quality=args.quality, alpha_quality=100, method=4)
    return buffer.getvalue()


def encode_animation(frames: list[Image.Image], durations: list[int], args: argparse.Namespace) -> bytes:
    buffer = io.BytesIO()
    options = {"lossless": True} if args.lossless else {"quality": args.quality, "alpha_quality": 100}
    frames[0].save(buffer, "WEBP", save_all=True, append_images=frames[1:], duration=durations, loop=0, method=4, **options)
    return buffer.getvalue()


def write_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_bytes(data)
    temporary.replace(path)


def kb(size: int) -> str:
    return f"{size / 1024:.1f} KB"


def export_rig(pet_id: str, args: argparse.Namespace) -> tuple[dict | None, int]:
    """The puppet for a pet, if rigs/<id>.json exists, and its size in bytes.

    Every object with a "src" names an image in rigs/parts/; it is exported and
    gets its final path and dimensions filled in.
    """
    path = args.rigs / f"{pet_id}.json"
    if not path.exists():
        return None, 0
    try:
        rig = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise PetError(f"{path.name} is not valid JSON: {exc}") from exc
    total = 0

    def visit(node: object) -> None:
        nonlocal total
        if not isinstance(node, dict):
            return
        if "src" in node:
            part = args.rigs / "parts" / f"{node['src']}.png"
            if not part.exists():
                raise PetError(f"{path.name} needs the missing image {part}")
            with Image.open(part) as handle:
                image = handle.convert("RGBA")
            data = encode(image, args)
            node.update(src=f"pets/parts/{part.stem}.webp", width=image.width, height=image.height)
            write_atomic(args.output / node["src"], data)
            total += len(data)
        for child in node.values():
            visit(child)

    visit(rig)
    rig["visibleWidth"] = round(rig["width"] / rig["height"], 4)
    rig.setdefault("visibleHeight", 1)
    rig["bytes"] = total
    return rig, total


def assets_of(entry: dict) -> set[str]:
    """Every file path a manifest entry refers to."""
    found = set()

    def visit(node: object) -> None:
        if isinstance(node, dict):
            if "src" in node:
                found.add(node["src"])
            for child in node.values():
                visit(child)

    visit(entry)
    return found


def process_pet(base: Source, variants: dict[str, Source], settings: dict,
                args: argparse.Namespace) -> tuple[dict, list[str]]:
    """Export one pet. Returns its manifest entry and its log lines."""
    log = []
    members = [base, *variants.values()]
    cuts = [cut_out(member, args) for member in members]
    pool = iter(frame_group([image for frames in cuts for image in frames], args))
    framed = [[next(pool) for _ in frames] for frames in cuts]
    exported = []
    for member, (image, *more) in zip(members, framed):
        data = encode(image, args)
        relative = f"pets/{member.id}.webp"
        write_atomic(args.output / relative, data)
        exported.append({"src": relative, "width": image.width, "height": image.height, "bytes": len(data)})
        if more:  # the still image above stands in while the pet is paused
            moving = encode_animation([image, *more], member.durations, args)
            exported[-1]["animated"] = {"src": f"pets/animated/{member.id}.webp", "bytes": len(moving), "frames": len(more) + 1}
            write_atomic(args.output / exported[-1]["animated"]["src"], moving)

        change = (len(data) - member.bytes) / member.bytes * 100
        w, h = member.original_size
        log.append(f"  ok    {member.path.name:<28} {member.format:<4} {w}x{h} -> {image.width}x{image.height}"
                   f"   {kb(member.bytes)} -> {kb(len(data))} ({change:+.0f}%)")
        log.extend(f"          {note}" for note in member.notes)

    first = framed[0][0]
    longest = max(first.size)
    pad = args.padding
    entry = {
        "id": base.id,
        "name": settings.get("name", base.id.replace("-", " ").title()),
        **exported[0],
        "facing": settings.get("facing", "right"),
        "shadow": settings.get("shadow", True),
        # Fractions of the longest side. The controller uses them to put feet
        # on the ground and visible edges (not padding) against the walls.
        "groundInset": round(pad / longest, 4),
        "visibleWidth": round((first.width - 2 * pad) / longest, 4),
        "visibleHeight": round((first.height - 2 * pad) / longest, 4),
        "variants": dict(zip(variants, exported[1:])),
        "source": {"file": base.path.name, "format": base.format,
                   "width": base.original_size[0], "height": base.original_size[1], "bytes": base.bytes},
    }
    rig, size = export_rig(base.id, args)
    if rig:
        entry["rig"] = rig
        log.append(f"          puppet parts exported ({kb(size)})")
    return entry, log


# --------------------------------------------------------------------------- #
# Batch
# --------------------------------------------------------------------------- #

def read_config(folder: Path) -> dict:
    path = folder / CONFIG_NAME
    if not path.exists():
        return {}
    try:
        config = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        sys.exit(f"{path} is not valid JSON: {exc}")
    if not isinstance(config, dict):
        sys.exit(f"{path}: expected an object keyed by pet id")
    for pet_id, settings in config.items():
        if not isinstance(settings, dict):
            sys.exit(f"{path}: \"{pet_id}\" must be an object")
        if settings.get("facing", "right") not in FACINGS:
            sys.exit(f"{path}: \"{pet_id}\".facing must be one of {', '.join(FACINGS)}")
    return config


def read_manifest(path: Path) -> dict[str, dict]:
    if not path.exists():
        return {}
    try:
        return {pet["id"]: pet for pet in json.loads(path.read_text(encoding="utf-8"))["pets"]}
    except (json.JSONDecodeError, KeyError, TypeError):
        print(f"  warn  {path} was unreadable and will be rebuilt")
        return {}


def base_of(pet_id: str, ids: set[str]) -> tuple[str, str] | None:
    """("cat", "sleep") for "cat-sleep" when "cat" also exists."""
    base, _, state = pet_id.rpartition("-")
    return (base, state) if state in STATES and base in ids else None


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("only", nargs="*", metavar="PET",
                        help="process only these pet ids or file names (default: everything in raw/)")
    parser.add_argument("--input", type=Path, default=ROOT / "raw", help="folder of originals (default: raw/)")
    parser.add_argument("--output", type=Path, default=ROOT / "dist", help="export folder (default: dist/)")
    parser.add_argument("--rigs", type=Path, default=ROOT / "rigs", help="folder of puppet definitions (default: rigs/)")
    parser.add_argument("--size", type=int, default=512,
                        help="longest side of the result in pixels, padding included (default: 512)")
    parser.add_argument("--quality", type=int, default=85, help="lossy WebP quality 1-100 (default: 85)")
    parser.add_argument("--lossless", action="store_true", help="lossless WebP; ignores --quality")
    parser.add_argument("--padding", type=int, default=12, help="transparent margin in pixels (default: 12)")
    parser.add_argument("--background", choices=("auto", "remove", "keep"), default="auto",
                        help="auto removes it only from opaque images (default: auto)")
    parser.add_argument("--bg-method", choices=("auto", "flat", "rembg"), default="auto",
                        help="flat: plain backdrops, no extra install. rembg: any backdrop (default: auto)")
    parser.add_argument("--bg-tolerance", type=float, default=32,
                        help="color distance still counted as background, for flat (default: 32)")
    parser.add_argument("--shadows", choices=("remove", "keep"), default="remove",
                        help="what to do with a ground shadow painted into the artwork (default: remove)")
    parser.add_argument("--prune", action="store_true",
                        help="drop pets whose original is gone from raw/, and exported files no pet uses")
    args = parser.parse_args(argv)

    args.input, args.output = args.input.resolve(), args.output.resolve()
    if not 1 <= args.quality <= 100:
        parser.error("--quality must be between 1 and 100")
    if args.padding < 0:
        parser.error("--padding cannot be negative")
    if args.size - 2 * args.padding < 16:
        parser.error("--size is too small for this --padding")
    if not args.input.is_dir():
        parser.error(f"input folder not found: {args.input}")
    if args.output == args.input or args.input in args.output.parents \
            or (args.output / "pets") == args.input:
        parser.error("--output must be outside the input folder, so originals are never overwritten")
    if args.prune and args.only:
        parser.error("--prune only works on a full run")
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    config = read_config(args.input)
    files = sorted(p for p in args.input.iterdir() if p.is_file() and not p.name.startswith("."))
    skipped = [p for p in files if p.suffix.lower() not in SUPPORTED and p.name != CONFIG_NAME]
    files = [p for p in files if p.suffix.lower() in SUPPORTED]
    all_ids = {slugify(p.stem) for p in files}
    failures: list[str] = []

    def fail(name: str, reason: object) -> None:
        failures.append(name)
        print(f"  FAIL  {name:<28} {reason}")

    mode = "lossless" if args.lossless else f"quality {args.quality}"
    print(f"Processing {args.input} -> {args.output}  (max {args.size}px, {mode}, padding {args.padding}px)\n")
    for path in skipped:
        print(f"  skip  {path.name:<28} unsupported file type")

    if args.only:
        wanted = {slugify(Path(name).stem) for name in args.only}
        for missing in sorted(wanted - all_ids):
            fail(missing, "no such image in the input folder")
        # A pet and its variants share one frame, so they are processed together.
        wanted = {(base_of(i, all_ids) or (i,))[0] for i in wanted}
        files = [p for p in files if (base_of(slugify(p.stem), all_ids) or (slugify(p.stem),))[0] in wanted]

    sources: dict[str, Source] = {}
    for path in files:
        try:
            source = load(path)
            if source.id in sources:
                raise PetError(f"same pet id as {sources[source.id].path.name}; rename one of them")
            sources[source.id] = source
        except (PetError, OSError) as exc:
            fail(path.name, exc)

    variants: dict[str, dict[str, Source]] = {}
    for pet_id, source in list(sources.items()):
        link = base_of(pet_id, set(sources))
        if link:
            variants.setdefault(link[0], {})[link[1]] = source
    variant_ids = {s.id for group in variants.values() for s in group.values()}

    manifest_path = args.output / "pets.json"
    pets = read_manifest(manifest_path)
    done = [p for p in sources if p not in variant_ids]
    before = after = 0
    for pet_id in done:
        group = variants.get(pet_id, {})
        try:
            entry, log = process_pet(sources[pet_id], group, config.get(pet_id, {}), args)
        except (PetError, OSError) as exc:
            fail(sources[pet_id].path.name, exc)
            continue
        print("\n".join(log))
        pets[pet_id] = entry
        before += sources[pet_id].bytes + sum(v.bytes for v in group.values())
        after += entry["bytes"] + sum(v["bytes"] for v in entry["variants"].values())

    # A former standalone pet that is now a variant no longer needs its entry.
    for pet_id in variant_ids:
        pets.pop(pet_id, None)
    for pet_id in sorted(set(pets) - all_ids):
        if args.prune:
            entry = pets.pop(pet_id)
            still_used = set().union(*(assets_of(pet) for pet in pets.values()))
            for src in assets_of(entry) - still_used:
                target = (args.output / src).resolve()
                if args.output / "pets" in target.parents:
                    target.unlink(missing_ok=True)
            print(f"  prune {pet_id}")
        else:
            print(f"  warn  {pet_id}: original is gone from the input folder; use --prune to drop it")

    if args.prune:
        used = set().union(*(assets_of(pet) for pet in pets.values()))
        for path in (args.output / "pets" / "parts").glob("*.webp"):
            if f"pets/parts/{path.name}" not in used:
                path.unlink()

    manifest = {"version": MANIFEST_VERSION, "pets": [pets[key] for key in sorted(pets)]}
    write_atomic(manifest_path, (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))

    print(f"\n{len(done) - sum(sources[p].path.name in failures for p in done)} pets exported,"
          f" {len(variant_ids)} variants, {len(failures)} failed, {len(pets)} in the manifest")
    if before:
        print(f"Total size {kb(before)} -> {kb(after)} ({(after - before) / before * 100:+.0f}%)")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
