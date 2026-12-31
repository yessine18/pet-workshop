# Pet workshop

Turns single static images into animated, controllable web pets. It has three parts:

1. **Image pipeline** (`scripts/process_pets.py`): raw images in, trimmed transparent WebP and a manifest out.
2. **Animation kit** (`dist/`): one stylesheet and two JavaScript modules, with no dependencies. This is the folder you copy into other projects.
3. **Sandbox** (`sandbox/`): a page for trying every pet, state and setting.

Everything runs locally and offline once installed. No AI service, paid API or GPU is involved.

## Quick start

Requires Python 3.10+. On Windows, use `py` if `python` opens the Microsoft Store.

```powershell
py -m venv .venv
.venv\Scripts\python -m pip install -r requirements.txt
.venv\Scripts\python scripts/process_pets.py --size 512 --quality 85
.venv\Scripts\python scripts/serve.py
```

On macOS or Linux, use `python3 -m venv .venv` and `.venv/bin/python`.

Open <http://localhost:8420/sandbox/>.

| Dependency | Needed for |
|---|---|
| Pillow, NumPy | image pipeline |
| rembg (optional, `requirements-rembg.txt`) | removing busy photo backgrounds |
| Node 22+ and Chrome or Edge (optional) | browser tests |

## Folders

```text
raw/                    originals, only ever read; plus pets.config.json
dist/                   what you ship
  pets/                 optimized WebP files
  pets/parts/           body parts of the puppets
  pets.json             manifest
  pet-animations.css    animation engine
  pet-controller.js     state machine, movement, autonomous mode
  pet-rig.js            puppet skeleton and its movements
rigs/                   puppet definitions and cut-out parts
scripts/                process_pets.py, serve.py, build_rigs.py, build_avatar.py, split_faces.py, reshape_heart.py, sculpt.py, cut_rig_parts.py
sandbox/                test page
examples/               vanilla, React, Next.js, Vue
tests/                  pipeline and browser tests
```

## Adding a pet

1. Put a PNG, JPEG, WebP or GIF in `raw/`. The file name becomes the id: `Red Panda.png` is `red-panda`.
2. Run `python scripts/process_pets.py`.
3. Reload the sandbox.

**Sprites for a state.** `cat-sleep.png` next to `cat.png` is shown whenever the cat sleeps, instead of becoming a second pet. This works for every state name: `cat-jump`, `cat-happy` and so on. A pet and its variants share one scale and ground line. If their source images have the same dimensions, their alignment is kept exactly; otherwise they are aligned bottom-center.

**Animated images** (GIF, APNG, animated WebP) keep moving. A still first frame takes over while the pet is paused, the page is hidden or reduced motion is on.

**Per-pet settings** go in `raw/pets.config.json`, keyed by id. All are optional:

```json
{
  "cat": { "name": "Félix", "facing": "left", "shadow": false }
}
```

- `name`: label and image alt text.
- `facing`: the way the artwork looks, `right` (default) or `left`. Use `front` for art that must never be mirrored, such as text.
- `shadow`: `false` for no live shadow. A soft shadow painted under the character is removed by the pipeline, so the live one can stay on the ground during a jump. With `--shadows keep`, set this to `false`.

## Image pipeline

```bash
python scripts/process_pets.py                       # everything in raw/
python scripts/process_pets.py cat teddy --size 256  # only these; the rest of the manifest stays
python scripts/process_pets.py --lossless --padding 20
```

| Option | Default | Meaning |
|---|---|---|
| `--size` | 512 | longest side in px, padding included; small images are never enlarged |
| `--quality` | 85 | lossy WebP quality, 1 to 100 |
| `--lossless` | off | lossless WebP |
| `--padding` | 12 | transparent margin in px |
| `--background` | auto | `auto` cuts out opaque images only, `remove` always, `keep` never |
| `--bg-method` | auto | `flat` for plain backdrops, `rembg` for any, `auto` tries flat first |
| `--bg-tolerance` | 32 | how far a color may be from the backdrop and still count as background |
| `--shadows` | remove | `remove` takes out a ground shadow painted into the artwork, `keep` leaves it |
| `--input`, `--output` | `raw/`, `dist/` | folders |
| `--prune` | off | remove pets whose original is gone, and unused puppet parts |

One bad file does not stop a batch: it is reported and the exit code is 1.

The built-in background remover floods inwards from the image border, so white eyes inside a character on white survive. For the same reason it leaves enclosed gaps, such as between an arm and the body.

For photos, install `requirements-rembg.txt`. It downloads its model (about 170 MB) on first use and is offline after that.

## Using a pet

```html
<link rel="stylesheet" href="pet-animations.css">
<div class="pet-stage" style="height: 200px"><div class="pet" id="pet"></div></div>

<script type="module">
  import { PetController, loadPets } from "./pet-controller.js";
  const pets = await loadPets("./pets.json");
  const pet = new PetController(document.querySelector("#pet"), { pet: pets[0], size: 140 });
  await pet.walkTo(300);
  await pet.jump();
</script>
```

`.pet-stage` is an optional helper that stands the pet on the bottom edge of a box. Missing layers inside `.pet` are created; you can also write them yourself:

```html
<div class="pet" data-state="idle" data-direction="right">
  <div class="pet-motion"><img class="pet-sprite" src="pets/cat.webp" alt="Cat"></div>
  <div class="pet-effects" aria-hidden="true"></div>
</div>
```

That markup animates from the `data-state` attribute alone, without JavaScript.

### Commands

Commands return a promise that never rejects: `true` if the action ran to its end, `false` if it was refused or interrupted.

| Command | Effect |
|---|---|
| `walkTo(x, y?)` | walk to `x` px, and `y` px above the ground line (further back on the floor), limited to the container |
| `walk("left" \| "right" \| "up" \| "down")` | walk to that edge; without an argument, straight ahead |
| `jump()` `shake()` `happy()` `fall()` | play once, then idle |
| `sleep()` / `wake()` | sleep until woken |
| `stop()` | end a walk, shake or happy early |
| `setState(name)` | generic form of the above; throws on an unknown name |

These act at once and return nothing:

| Method | Effect |
|---|---|
| `setDirection("left" \| "right")` | turn, in any state, without interrupting it |
| `setPosition(x, y?)` | move without walking |
| `setView(view)` | see a puppet from the `"front"`, `"side"`, `"back"` or 0–180 degrees; `"auto"` lets it decide. It always turns to where it walks |
| `reset(x?, y?)` | force idle, whatever is happening |
| `setSpeed(px/s)` `setSize(px)` `setIntensity(0–2)` `setDuration(×)` | live settings |
| `pause()` / `resume()` | freeze and continue everything |
| `destroy()` | remove timers, listeners, observers and added elements |

`setPet(entry)` switches character. It resolves once the new images are ready and rejects if one cannot be loaded.

Read-only: `state`, `direction`, `position`, `positionY`, `bounds` (`min`, `max`, `maxY`), `speed`, `animation`, `pet`, `paused`, `prefersReducedMotion`, `can(state)` (has the limbs for it), `canEnter(state)` (and may do it right now), and `ready`, a promise for the first image.

`position` is the left edge of the visible character, measured from the container's left edge. `positionY` is its height above the ground line. Once a pet has walked up or down, its `z-index` follows, so pets in front cover pets further back. Further back a pet looks smaller and walks slower; `perspective: 0` turns that off.

### Constructor options

`pet`, `container` (default: parent element), `position`, `positionY`, `depth` (how far up it may walk in px; default: as far as the container has room, 0 for a flat line), `perspective` (0.25; how much smaller a pet gets further back), `direction`, `speed` (120), `size`, `intensity`, `duration`, `autonomous`, `random`, and `reducedMotion`: `"auto"` follows the system, `"always"` or `"never"` override it.

### Events

`pet:statechange` (`{ state, previous, source }`), `pet:directionchange` and `pet:petchange` are dispatched on the element and bubble.

## States

| State | Looks like | May be followed by |
|---|---|---|
| `idle` | gentle breathing | anything |
| `walk` | bouncing steps with a sway | anything, including a new walk |
| `jump` | crouch, stretch, air, squash, recover | nothing until it lands |
| `fall` | drops in from above, squashes, settles | nothing until it lands |
| `shake` | quick, fading rotations | anything but another shake |
| `happy` | two hops with hearts | anything but another happy |
| `sleep` | slow breathing, floating Zzz | only waking |

A refused command changes nothing. Two things override the table: `reset()`, and any manual command given while the pet is doing something it chose *autonomously*.

Interrupted animations ease into the next one, and leftovers of an interrupted action can never affect the current state.

### CSS variables

Set these on `.pet`: `--pet-size`, `--pet-intensity`, `--pet-duration`, `--pet-turn-duration`, `--pet-jump-height`, `--pet-fall-height`, `--pet-shadow-color`, `--pet-zzz-color`, `--pet-heart-color`, `--pet-seat-color` (the stool puppets sit and sleep on). The two heights are fractions of the pet's size.

## Puppets

Every character is a puppet whose parts move separately. It turns to where it walks, shows its back when walking away, and has a neutral, happy, sad and closed-eyed face. Limbs are only there where they suit the character:

| Limbs | Pets |
|---|---|
| Arms and legs | avatar, bone, brain, chrono, drop, gallbladder, heart, kidney, lungs, stomach, teddy |
| Legs only | bladder, uterus |
| Body only | cards, couch, ear, eye, monitor, stethoscope, thyroid, virus, whiteboard |

Without legs a pet hops and rocks instead of stepping. `wave()` and `shrug()` need arms and `sit()` needs legs; `pet.can("wave")` tells. An image you add starts out as one flat picture. `pet.hasRig` tells which you have.

Each pet has limbs of its own kind:

| Pet | Design |
|---|---|
| avatar | a full suit with shirt cuffs, hands, trousers and leather shoes; the head turns on its own |
| bladder | rubber rain boots |
| bone | a skeleton's bones, hands and feet |
| brain | nerve fibers with glowing fingertips, purple sneakers |
| chrono, heart | blue gloves and round shoes, as in the artwork |
| drop | liquid limbs, puddle feet |
| gallbladder | tendrils, leafy fingers, curly elf shoes |
| kidney | red limbs with a blue vessel twisted around, rain boots |
| lungs | windpipe rings, air sacs for fingers, clouds for feet |
| stomach | gloves and sneakers; a swallow travels down its limbs |
| teddy | stuffed limbs, padded paws |
| uterus | ballet slippers with ribbons |

Limbs have no visible joints: each is one curve that grows out of the body, and arms move on springs that also drag behind the body. Puppets play every state above with the limbs they have, blink, and can do more:

| Command | Effect | May be followed by |
|---|---|---|
| `wave()` `shrug()` `dance()` | play once, then idle | anything but itself |
| `sit()` | sit on a stool until told otherwise | anything but itself |
| `pose(pose)` | take any position and hold it | anything |
| `play(frames)` | play your own movement once | anything |

Where a pet lacks the limbs, or is flat, these resolve to `false` and do nothing.

```js
pet.pose({ rightArm: [150, 178], rightHand: "open", body: { tilt: -4 } });

await pet.play([
  { at: 0.3, leftArm: [90, 90], rightArm: [90, 90] },
  { at: 0.8, leftArm: [20, 0], rightFoot: [0, 8, 20], face: "joy" },
]);
```

| Part | Value |
|---|---|
| `leftArm`, `rightArm` | `[upper arm, forearm, wrist, forwards]` in degrees: 0 hangs down, 90 points outwards, 180 points up. The wrist is relative to the forearm. `forwards` swings the arm ahead and shows when seen from the side. |
| `leftFoot`, `rightFoot` | `[sideways, height, turn]` from the standing position, in % of the pet's height and degrees. Knees bend by themselves. |
| `body` | `{ x, y, tilt, squash }`, in % of height and degrees |
| `head` | degrees; only Avatar has a neck, others ignore it |
| `leftHand`, `rightHand` | `"fist"`, `"open"` or `"palm"` |
| `view` | degrees the pet is turned: 0 front, 90 side, 180 back; 14 when standing |
| `look` | degrees the face turns further than the body |
| `face` | `"neutral"`, `"joy"`, `"sad"` or `"closed"` |
| `seat` | 0 (standing) to 1 (sitting on the stool, which appears by itself) |
| `turn` | 0 (legs to the front) to 1 (legs sideways, as when walking) |
| `knees`, `legsInFront` | 0 (straight) to 1 (bent); draw legs over the body |

Left and right are as seen on screen while the pet faces right. Parts you leave out stay as when standing. `at` is in seconds.

The easiest way to find a pose is the sandbox's **Pose editor**: move the sliders, then use "Copy pose code".

### Changing or adding puppets

- Built-in movements are the `MOVES` in `dist/pet-rig.js`: each is a function from time to a pose, shared by all puppets.
- **To give a new pet limbs**, add it to `PETS` in `scripts/build_rigs.py`, then run that script, `split_faces.py` and `process_pets.py`. It finds the shoulders and hips from the outline. `"arms": False` and `"legs": False` leave limbs off; to change which pets have them, edit those, then run `split_faces.py` and `process_pets.py --prune`. `hand`, `foot` and `look` choose the design; the shapes are modelled in `scripts/sculpt.py` (`python scripts/sculpt.py sheet.png` draws them all). Other settings adjust colors, thickness and positions. A pet without a `-sleep` picture also needs its eye positions in `LIDS`.
- `rigs/<pet id>.json` places the joints, in pixels from the point on the ground below the pet, and names the images in `rigs/parts/`. A pet becomes a puppet as soon as that file exists and the pipeline has run. `build_rigs.py` overwrites the files of the pets it lists; `avatar.json` comes from `build_avatar.py`; `heart.json` and `chrono.json` are edited by hand.
- `scripts/split_faces.py` lifts glasses, eyes, brows, nose and mouth off each face so they can move, and makes the happy and sad mouths and the back view. Each pet needs a line in its `FACES`. **Always run it after `build_rigs.py` or `build_avatar.py`:** those write faces in one piece, which the animation cannot use.
- `scripts/reshape_heart.py` gives Heart its point. The artwork had a knob there; the original pictures are in `rigs/source/`.
- `scripts/build_avatar.py` makes Avatar's body from the portrait: it paints the lower jacket and places everything else.
- `scripts/cut_rig_parts.py` cut the shoes, bodies and faces of Heart and Chrono out of the artwork in `raw/` and `rigs/source/`. The latter holds heart pictures that are not pets themselves.
- <http://localhost:8420/tests/filmstrip.html?pet=chrono> shows every movement frame by frame. Add `&moves=walk,sit&size=230` to look closer, or use `?pet=all&moves=wave` to compare every pet. `up`, `down`, `view:90` and `face:sad` work there too.

## Autonomous mode

```js
pet.autonomous.start();
pet.autonomous.start({ sleepAfter: 20000, weights: { jump: 0, walk: 6 } });
pet.autonomous.pause();
pet.autonomous.resume();
pet.autonomous.stop();
pet.autonomous.status; // "off", "running" or "paused"
```

| Setting | Default | Meaning |
|---|---|---|
| `weights` | idle 3, look 3, walk 4, shake 1, jump 1, happy 0.5, wave 1, dance 0.5 | relative likelihood; 0 disables |
| `idleDelay` | [1200, 4000] | ms between actions |
| `walkDistance` | [60, 280] | px per stroll |
| `walkHeight` | [0, 0] | px up or down per stroll; raise it to let the pet roam the floor |
| `sleepAfter` | 45000 | ms without a manual command before sleeping; `Infinity` for never |
| `sleepDuration` | [8000, 16000] | ms asleep |
| `manualHold` | 3000 | extra quiet ms after a manual command |

A pet you put to sleep yourself stays asleep until you wake it.

## Integrating into an application

1. Copy `dist/` into the project's static files, for example `public/pets-kit/`.
2. Load the CSS and create a controller, as shown above.
3. Call `destroy()` when the element goes away.

Keep `pets.json` and `pets/` together: asset paths are resolved relative to the manifest. You can delete pets you do not need from `pets/`, together with their manifest entries.

| Example | Notes |
|---|---|
| [vanilla.html](examples/vanilla.html) | <http://localhost:8420/examples/vanilla.html> |
| [Pet.react.jsx](examples/Pet.react.jsx) | StrictMode-safe component |
| [Pet.next.jsx](examples/Pet.next.jsx) | client wrapper for the React component |
| [Pet.vue](examples/Pet.vue) | Vue 3 single-file component |

With a bundler, put both `.js` files and the `.css` file in `src/` and the images and manifest in `public/`; each example says where.

## Tests

```bash
python -m unittest discover tests      # pipeline
node tests/run-browser-tests.mjs       # controller, animations, sandbox; about 20 s
node tests/run-browser-tests.mjs states movement
```

The browser tests drive a headless Chrome or Edge. All but the `sandbox` group run against a copy of `dist/` on its own.

## Troubleshooting

- **Nothing loads, or a CORS or MIME error:** open the page through `scripts/serve.py`, not as a `file://` path. On Windows, `python -m http.server` may mislabel `.js` files.
- **"the background is not a plain color":** use an image with transparency, or install `requirements-rembg.txt`.
- **Parts of the character disappear:** lower `--bg-tolerance`. If a fringe remains, raise it.
- **The pet does not animate:** check for the system's reduced-motion setting. Pets then change state without moving, and `walkTo` moves instantly.
- **The pet cannot walk:** its container has no spare width.
- **A pet faces the wrong way:** set `facing` in `raw/pets.config.json`.

## Known limitations

- Side views are made from the front artwork: the face slides around the body and the outline narrows. Seen exactly from the side (90°), flat pets such as Cards and Chrono become thin, and round ones have no true profile.
- Back views are generated from the front, so they show no details the artwork does not have.
- An image you add yourself starts out flat: it is mirrored to turn, and has only the expressions you supply as `name-happy`, `name-sleep` and so on.
- Shadow removal looks for a soft, colorless shadow below the character. A hard or colored one stays.
- Needs Chrome or Edge 85+, Safari 15+ or Firefox 90+. These versions follow from the features used; only current Chrome was tested. Before `@property` support (Safari 16.4, Firefox 128), flat pets turn at once instead of smoothly.
