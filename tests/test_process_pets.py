"""Pipeline tests. Run: python -m unittest discover tests

Images are simple shapes drawn here, in a temporary folder.
"""

import contextlib
import hashlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import process_pets  # noqa: E402

BLUE = (40, 90, 210)


def blob(size=(400, 300), backdrop=(0, 0, 0, 0), box=(100, 50, 300, 250), color=BLUE):
    """TEMPORARY TEST ASSET: an antialiased ellipse."""
    big = Image.new("RGBA", (size[0] * 4, size[1] * 4), backdrop)
    ImageDraw.Draw(big).ellipse([v * 4 for v in box], fill=(*color, 255))
    return big.resize(size, Image.Resampling.LANCZOS)


class PipelineTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.raw = Path(folder.name) / "raw"
        self.dist = Path(folder.name) / "dist"
        self.raw.mkdir()

    def run_pipeline(self, *extra):
        log = io.StringIO()
        with contextlib.redirect_stdout(log):
            code = process_pets.main(["--input", str(self.raw), "--output", str(self.dist), *extra])
        self.log = log.getvalue()
        manifest = json.loads((self.dist / "pets.json").read_text(encoding="utf-8"))
        return code, {pet["id"]: pet for pet in manifest["pets"]}

    def output(self, name):
        image = Image.open(self.dist / "pets" / f"{name}.webp")
        self.assertEqual(image.format, "WEBP")
        return image.convert("RGBA")

    def test_png_jpeg_and_webp_become_transparent_webp(self):
        blob().save(self.raw / "one.png")
        blob(backdrop=(255, 255, 255, 255)).convert("RGB").save(self.raw / "two.jpg", quality=92)
        blob().save(self.raw / "three.webp", lossless=True)
        code, pets = self.run_pipeline("--size", "128", "--padding", "8")
        self.assertEqual(code, 0, self.log)
        self.assertEqual(set(pets), {"one", "two", "three"})
        for name, pet in pets.items():
            image = self.output(name)
            self.assertEqual(image.size, (pet["width"], pet["height"]))
            self.assertEqual(pet["bytes"], (self.dist / pet["src"]).stat().st_size)
            self.assertEqual(max(image.size), 128)
            alpha = np.asarray(image.getchannel("A"))
            self.assertEqual(alpha[0, 0], 0)
            self.assertEqual(alpha[image.height // 2, image.width // 2], 255)

    def test_originals_are_untouched(self):
        blob(backdrop=(255, 255, 255, 255)).convert("RGB").save(self.raw / "pet.jpg")
        before = hashlib.sha256((self.raw / "pet.jpg").read_bytes()).hexdigest()
        self.run_pipeline()
        self.assertEqual(before, hashlib.sha256((self.raw / "pet.jpg").read_bytes()).hexdigest())
        self.assertEqual([p.name for p in self.raw.iterdir()], ["pet.jpg"])

    def test_padding_is_even_and_proportions_are_kept(self):
        blob(box=(20, 100, 380, 220)).save(self.raw / "wide.png")
        self.run_pipeline("--size", "200", "--padding", "10", "--lossless")
        image = self.output("wide")
        left, top, right, bottom = process_pets.content_box(image)
        for margin in (left, top, image.width - right, image.height - bottom):
            self.assertAlmostEqual(margin, 10, delta=1)
        self.assertAlmostEqual((right - left) / (bottom - top), 360 / 120, delta=0.06)

    def test_small_images_are_not_upscaled(self):
        blob((60, 60), box=(10, 10, 50, 50)).save(self.raw / "tiny.png")
        _, pets = self.run_pipeline("--padding", "4")
        self.assertLessEqual(pets["tiny"]["width"], 52)

    def test_plain_background_leaves_clean_edges_and_inner_white(self):
        image = blob(backdrop=(255, 255, 255, 255))
        ImageDraw.Draw(image).ellipse((180, 130, 220, 170), fill=(255, 255, 255, 255))
        image.convert("RGB").save(self.raw / "eye.png")
        self.run_pipeline("--lossless", "--padding", "0", "--size", "1024")
        pixels = np.asarray(self.output("eye")).astype(int)
        self.assertEqual(tuple(pixels[100, 100]), (255, 255, 255, 255))  # enclosed white stays
        edge = pixels[(pixels[..., 3] > 60) & (pixels[..., 3] < 200)]
        self.assertGreater(len(edge), 50)  # still antialiased
        self.assertLess(np.abs(edge[:, :3] - BLUE).mean(), 25)  # no white halo

    def test_existing_transparency_is_preserved(self):
        image = blob(color=(255, 255, 255))
        image.putalpha(image.getchannel("A").point(lambda a: a // 2))
        image.save(self.raw / "ghost.png")
        self.run_pipeline("--lossless")
        out = self.output("ghost")
        self.assertAlmostEqual(out.getpixel((out.width // 2, out.height // 2))[3], 127, delta=2)

    def test_keep_background(self):
        blob(backdrop=(255, 255, 255, 255)).convert("RGB").save(self.raw / "card.png")
        self.run_pipeline("--background", "keep", "--padding", "0")
        self.assertEqual(self.output("card").getchannel("A").getextrema(), (255, 255))

    def test_quality_and_lossless_change_the_file(self):
        noise = np.random.default_rng(1).integers(0, 255, (200, 200, 3), dtype=np.uint8)
        picture = Image.fromarray(noise).convert("RGBA")
        picture.putalpha(blob((200, 200), box=(10, 10, 190, 190)).getchannel("A"))
        picture.save(self.raw / "noise.png")
        sizes = [self.run_pipeline(*flags)[1]["noise"]["bytes"]
                 for flags in (["--quality", "20"], ["--quality", "95"], ["--lossless"])]
        self.assertEqual(sizes, sorted(sizes))
        self.assertLess(sizes[0], sizes[1])

    def test_bad_files_are_reported_and_the_rest_continues(self):
        blob().save(self.raw / "good.png")
        (self.raw / "corrupt.png").write_bytes(b"not an image")
        (self.raw / "empty.webp").touch()
        (self.raw / "notes.txt").write_text("hi")
        Image.new("RGBA", (50, 50)).save(self.raw / "invisible.png")
        code, pets = self.run_pipeline()
        self.assertEqual(code, 1)
        self.assertEqual(set(pets), {"good"})
        for name in ("corrupt.png", "empty.webp", "invisible.png", "notes.txt"):
            self.assertIn(name, self.log)

    def test_busy_background_falls_back_to_rembg(self):
        noise = np.random.default_rng(1).integers(0, 255, (120, 120, 3), dtype=np.uint8)
        Image.fromarray(noise).save(self.raw / "photo.png")
        with mock.patch.dict(sys.modules, {"rembg": None}):
            code, _ = self.run_pipeline()
        self.assertEqual(code, 1)
        self.assertIn("requirements-rembg.txt", self.log)

        fake = mock.Mock(remove=lambda image: blob((120, 120), box=(20, 20, 100, 100)))
        with mock.patch.dict(sys.modules, {"rembg": fake}):
            code, pets = self.run_pipeline()
        self.assertEqual(code, 0, self.log)
        self.assertIn("photo", pets)

    def test_state_variants_share_the_frame(self):
        blob(box=(100, 50, 300, 250)).save(self.raw / "cat.png")
        blob(size=(400, 200), box=(100, 50, 300, 190)).save(self.raw / "cat-sleep.png")
        blob().save(self.raw / "dog-sleep.png")  # no "dog": an ordinary pet
        _, pets = self.run_pipeline("--padding", "10", "--lossless")
        self.assertEqual(set(pets), {"cat", "dog-sleep"})
        sleeping = pets["cat"]["variants"]["sleep"]
        self.assertEqual((sleeping["width"], sleeping["height"]), (pets["cat"]["width"], pets["cat"]["height"]))
        bottoms = [process_pets.content_box(self.output(n))[3] for n in ("cat", "cat-sleep")]
        self.assertAlmostEqual(*bottoms, delta=1)

    def test_partial_runs_merge_and_prune_removes(self):
        for name in ("a", "b"):
            blob().save(self.raw / f"{name}.png")
        self.run_pipeline()
        _, pets = self.run_pipeline("a", "--size", "64")
        self.assertEqual((max(pets["a"]["width"], pets["a"]["height"]), set(pets)), (64, {"a", "b"}))
        (self.raw / "b.png").unlink()
        self.assertIn("b", self.run_pipeline()[1])
        self.assertEqual(set(self.run_pipeline("--prune")[1]), {"a"})
        self.assertFalse((self.dist / "pets" / "b.webp").exists())

    def test_config_sets_name_facing_and_shadow(self):
        blob().save(self.raw / "cat.png")
        (self.raw / "pets.config.json").write_text('{"cat": {"name": "Félix", "facing": "left", "shadow": false}}', "utf-8")
        cat = self.run_pipeline()[1]["cat"]
        self.assertEqual((cat["name"], cat["facing"], cat["shadow"]), ("Félix", "left", False))

    def test_same_id_twice_is_an_error(self):
        blob().save(self.raw / "cat.png")
        blob().save(self.raw / "Cat.webp")
        self.assertEqual(self.run_pipeline()[0], 1)
        self.assertIn("same pet id", self.log)

    def test_rig_parts_are_exported_and_pruned(self):
        rigs = self.raw.parent / "rigs"
        (rigs / "parts").mkdir(parents=True)
        blob().save(rigs / "parts" / "arm.png")
        (rigs / "cat.json").write_text('{"height": 200, "width": 100, "hands": {"open": {"src": "arm"}}}')
        blob().save(self.raw / "cat.png")
        rig = self.run_pipeline("--rigs", str(rigs))[1]["cat"]["rig"]
        self.assertEqual(rig["hands"]["open"], {"src": "pets/parts/arm.webp", "width": 400, "height": 300})
        self.assertTrue((self.dist / "pets/parts/arm.webp").exists())
        (self.raw / "cat.png").unlink()
        self.run_pipeline("--rigs", str(rigs), "--prune")
        self.assertFalse((self.dist / "pets/parts/arm.webp").exists())

        blob().save(self.raw / "cat.png")
        (rigs / "parts" / "arm.png").unlink()
        self.assertEqual(self.run_pipeline("--rigs", str(rigs))[0], 1)
        self.assertIn("missing image", self.log)

    def test_painted_shadow_is_removed(self):
        clear = blob(box=(150, 40, 250, 250))
        shadow = Image.new("RGBA", clear.size)
        ImageDraw.Draw(shadow).ellipse((60, 225, 340, 275), fill=(20, 24, 30, 90))
        shadow = shadow.filter(ImageFilter.GaussianBlur(6))
        shadow.alpha_composite(clear)
        shadow.save(self.raw / "clear.png")
        white = Image.new("RGBA", clear.size, (255, 255, 255, 255))
        white.alpha_composite(shadow)
        white.convert("RGB").save(self.raw / "white.png")
        clear.save(self.raw / "none.png")
        half = Image.new("RGBA", clear.size)  # a dark, see-through character is no shadow
        ImageDraw.Draw(half).ellipse((150, 40, 250, 250), fill=(30, 30, 34, 120))
        half.save(self.raw / "ghost.png")
        self.run_pipeline("--lossless", "--padding", "0")
        for name in ("clear", "white", "none", "ghost"):
            image = self.output(name)
            self.assertAlmostEqual(image.width, 101, delta=5, msg=name)
            self.assertAlmostEqual(image.height, 211, delta=5, msg=name)
        self.assertEqual(self.log.count("painted shadow removed"), 2)
        self.run_pipeline("--shadows", "keep", "--padding", "0")
        self.assertGreater(self.output("clear").width, 200)

    def test_animated_images_keep_moving(self):
        frames = [blob(box=(100 + 20 * i, 50, 200 + 20 * i, 250)) for i in range(4)]
        frames[0].save(self.raw / "one.webp", save_all=True, append_images=frames[1:], duration=80, lossless=True)
        frames[0].save(self.raw / "two.gif", save_all=True, append_images=frames[1:], duration=120, disposal=2)
        frames[0].save(self.raw / "three.png", save_all=True, append_images=frames[1:], duration=50)
        code, pets = self.run_pipeline("--padding", "10")
        self.assertEqual(code, 0, self.log)
        for name in ("one", "two", "three"):
            moving = pets[name]["animated"]
            with Image.open(self.dist / moving["src"]) as image:
                self.assertEqual((image.n_frames, moving["frames"]), (4, 4), name)
                self.assertEqual(image.size, (pets[name]["width"], pets[name]["height"]))
                lefts = []
                for index in range(4):
                    image.seek(index)
                    lefts.append(process_pets.content_box(image.convert("RGBA"))[0])
                self.assertEqual(lefts, [10, 30, 50, 70], name)  # one shared crop: it moves as drawn
            with Image.open(self.dist / pets[name]["src"]) as still:
                self.assertEqual(getattr(still, "n_frames", 1), 1)

    def test_output_inside_input_is_refused(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            process_pets.main(["--input", str(self.raw), "--output", str(self.raw)])


if __name__ == "__main__":
    unittest.main()
