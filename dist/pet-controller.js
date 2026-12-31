/*
 * PetController: state machine, movement and autonomous behavior for a .pet
 * element styled by pet-animations.css. ES module, no dependencies.
 *
 *   import { PetController, loadPets } from "./pet-controller.js";
 *   const pets = await loadPets("./pets.json");
 *   const pet = new PetController(element, { pet: pets[0] });
 *   await pet.walkTo(300);
 *   await pet.jump();
 *
 * Every command returns a promise that never rejects: true when the action
 * ran to its end, false when it was refused or interrupted.
 */

import { PetRig, readFrames, readPose } from "./pet-rig.js";

/** Which states may follow which. Anything not listed is refused. */
export const TRANSITIONS = Object.freeze({
  idle: ["walk", "jump", "shake", "sleep", "happy", "fall", "wave", "shrug", "dance", "sit", "pose", "play"],
  walk: ["idle", "walk", "jump", "shake", "sleep", "happy", "fall", "wave", "shrug", "dance", "sit", "pose", "play"],
  jump: [], // airborne: must land first
  fall: [], // airborne: must land first
  shake: ["idle", "walk", "jump", "sleep", "happy", "fall", "wave", "shrug", "dance", "sit", "pose", "play"],
  happy: ["idle", "walk", "jump", "shake", "sleep", "fall", "wave", "shrug", "dance", "sit", "pose", "play"],
  wave: ["idle", "walk", "jump", "shake", "sleep", "happy", "fall", "shrug", "dance", "sit", "pose", "play"],
  shrug: ["idle", "walk", "jump", "shake", "sleep", "happy", "fall", "wave", "dance", "sit", "pose", "play"],
  dance: ["idle", "walk", "jump", "shake", "sleep", "happy", "fall", "wave", "shrug", "sit", "pose", "play"],
  sit: ["idle", "walk", "jump", "shake", "sleep", "happy", "fall", "wave", "shrug", "dance", "pose", "play"],
  pose: ["idle", "walk", "jump", "shake", "sleep", "happy", "fall", "wave", "shrug", "dance", "sit", "pose", "play"],
  play: ["idle", "walk", "jump", "shake", "sleep", "happy", "fall", "wave", "shrug", "dance", "sit", "pose", "play"],
  sleep: ["idle"], // must wake up first
});

export const STATES = Object.freeze(Object.keys(TRANSITIONS));

/** States that play once and then return to idle. */
const ONE_SHOT = new Set(["jump", "shake", "happy", "fall", "wave", "shrug", "dance", "play"]);

/** States only pets with a rig can do; see also pet.can(). */
export const RIG_STATES = Object.freeze(["wave", "shrug", "dance", "sit", "pose", "play"]);

/** How long one-shot states last when nothing is animated (reduced motion). */
const STILL_ACTION_MS = 700;

export const AUTONOMOUS_DEFAULTS = Object.freeze({
  /** Relative likelihood of each action; 0 turns one off. */
  weights: Object.freeze({ idle: 3, look: 3, walk: 4, shake: 1, jump: 1, happy: 0.5, wave: 1, dance: 0.5 }),
  /** Pause between two actions, ms [min, max]. */
  idleDelay: Object.freeze([1200, 4000]),
  /** Length of a stroll, px [min, max]. */
  walkDistance: Object.freeze([60, 280]),
  /** How far up or down the floor a stroll may lead, px [min, max]. */
  walkHeight: Object.freeze([0, 0]),
  /** Time without a manual command before the pet falls asleep, ms. */
  sleepAfter: 45000,
  /** How long it sleeps before waking by itself, ms [min, max]. */
  sleepDuration: Object.freeze([8000, 16000]),
  /** Extra quiet time after a manual command, ms. */
  manualHold: 3000,
});

/**
 * Load a manifest. Asset paths are resolved against the manifest's own URL, so
 * the dist folder can be hosted anywhere.
 */
export async function loadPets(url = "./pets.json") {
  const manifestUrl = new URL(url, document.baseURI);
  const response = await fetch(manifestUrl);
  if (!response.ok) throw new Error(`Could not load ${manifestUrl.href} (HTTP ${response.status})`);
  const { pets } = await response.json();
  const resolve = (node) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return node;
    const copy = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, resolve(value)]));
    if (typeof copy.src === "string") copy.src = new URL(copy.src, manifestUrl).href;
    return copy;
  };
  return pets.map((pet) => ({ variants: {}, ...resolve(pet) }));
}

/** Every image a manifest entry needs. */
function imagesOf(node, found = new Set()) {
  if (node && typeof node === "object") {
    if (typeof node.src === "string") found.add(node.src);
    for (const child of Object.values(node)) imagesOf(child, found);
  }
  return found;
}

/** setTimeout that can be frozen while the pet is paused. */
class PausableTimer {
  #handle = 0;
  #callback = null;
  #remaining = 0;
  #startedAt = 0;
  #frozen = false;

  start(ms, callback) {
    this.clear();
    this.#callback = callback;
    this.#remaining = ms;
    if (!this.#frozen) this.#arm();
  }

  clear() {
    clearTimeout(this.#handle);
    this.#handle = 0;
    this.#callback = null;
  }

  setFrozen(frozen) {
    if (frozen === this.#frozen) return;
    this.#frozen = frozen;
    if (!this.#callback) return;
    if (frozen) {
      clearTimeout(this.#handle);
      this.#remaining = Math.max(0, this.#remaining - (performance.now() - this.#startedAt));
    } else {
      this.#arm();
    }
  }

  #arm() {
    this.#startedAt = performance.now();
    this.#handle = setTimeout(() => {
      const callback = this.#callback;
      this.clear();
      callback();
    }, this.#remaining);
  }
}

const copy = (value) => JSON.parse(JSON.stringify(value));
const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));

function finite(value, name, min = 0) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new RangeError(`${name} must be a number of at least ${min}, got ${value}`);
  }
  return value;
}

export class PetController {
  #element;
  #container;
  #motion;
  #sprite;
  #created = [];
  #abort = new AbortController();
  #resizeObserver;
  #reducedQuery;
  #reducedMotion;

  #state = "idle";
  #source = "manual"; // who started the current state: "manual" or "auto"
  #direction = "right";
  #action = null; // { resolve } of the command being carried out
  #token = 0; // changes on every state entry; outdated callbacks compare it
  #blends = [];
  #actionTimer = new PausableTimer();

  #x = 0; // left edge of the visible character, px from the container's left
  #y = 0; // px above the ground line: further back on the floor
  #layout = { min: 0, max: 0, maxY: 0, offset: 0 };
  #perspective; // how much smaller it gets further back
  #depth; // how far back the floor goes; unset: as far as the container allows
  #walk = null; // { target, targetY, velocity, last }
  #frame = 0;
  #speed;
  #width = 160;
  #travel = 0; // distance walked, px; moves a puppet's feet
  #intensity = 1;
  #duration = 1;

  #pet = null;
  #rig = null;
  #view = null;
  #images = new Map();
  #petRequest = 0;

  #userPaused = false;
  #frozen = false;
  #destroyed = false;

  /**
   * @param {HTMLElement} element The .pet element. Missing layers are created.
   * @param {object} [options]
   * @param {object} [options.pet] Entry from loadPets().
   * @param {HTMLElement} [options.container] Walking area (default: parent).
   * @param {number} [options.position] Start position in px.
   * @param {number} [options.positionY=0] Start height above the ground line, px.
   * @param {number} [options.depth] How far up it may walk, px (default: as far
   *   as the container has room).
   * @param {number} [options.perspective=0.25] How much smaller it gets further
   *   back; 0 keeps its size.
   * @param {"left"|"right"} [options.direction]
   * @param {number} [options.speed=120] Walking speed, px per second.
   * @param {number} [options.size] Display size in px.
   * @param {number} [options.intensity] 0 to 2.
   * @param {number} [options.duration] Multiplies animation durations.
   * @param {"auto"|"always"|"never"} [options.reducedMotion="auto"]
   * @param {boolean|object} [options.autonomous=false] true, or settings.
   * @param {() => number} [options.random=Math.random]
   */
  constructor(element, options = {}) {
    if (!(element instanceof HTMLElement)) throw new TypeError("PetController needs an HTML element");
    this.#element = element;
    this.#container = options.container ?? element.parentElement;
    this.#buildLayers();

    const { signal } = this.#abort;
    this.#sprite.addEventListener("animationend", (event) => {
      if (event.target === this.#sprite && event.animationName === `pet-${this.#state}`) this.#finish(this.#token);
    }, { signal });
    document.addEventListener("visibilitychange", () => this.#updateFrozen(), { signal });

    this.#reducedMotion = options.reducedMotion ?? "auto";
    if (!["auto", "always", "never"].includes(this.#reducedMotion)) {
      throw new RangeError('reducedMotion must be "auto", "always" or "never"');
    }
    if (this.#reducedMotion !== "auto") {
      element.dataset.motion = this.#reducedMotion === "always" ? "reduced" : "full";
    }
    this.#reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

    this.#perspective = finite(options.perspective ?? 0.25, "perspective");
    if (options.depth !== undefined) this.#depth = finite(options.depth, "depth");
    this.#speed = finite(options.speed ?? 120, "speed", 1);
    this.#applyWalkRate();
    if (options.size !== undefined) this.setSize(options.size);
    if (options.intensity !== undefined) this.setIntensity(options.intensity);
    if (options.duration !== undefined) this.setDuration(options.duration);

    this.#face(options.direction ?? (element.dataset.direction === "left" ? "left" : "right"));
    element.dataset.state = "idle";

    /** Autonomous behavior: start(settings), pause(), resume(), stop(), status. */
    this.autonomous = new Autonomy({
      pet: this,
      random: options.random ?? Math.random,
      run: (command, ...args) => this.#command("auto", command, ...args),
      face: (direction) => this.#face(direction),
      isOwnState: () => this.#source === "auto",
    });

    this.ready = options.pet
      ? this.setPet(options.pet).catch((error) => {
          if (!this.#destroyed) console.error(error);
        })
      : Promise.resolve();
    this.#x = options.position ?? 0;
    this.#y = options.positionY ?? 0;
    this.#measure();
    this.#resizeObserver = new ResizeObserver(() => this.#measure());
    this.#resizeObserver.observe(element);
    if (this.#container) this.#resizeObserver.observe(this.#container);
    this.#updateFrozen();
    // Safari before 14 has no such event; it then keeps the setting from the start.
    this.#reducedQuery.addEventListener?.("change", () => this.#showSprite(), { signal });

    if (options.autonomous) this.autonomous.start(options.autonomous === true ? {} : options.autonomous);
  }

  // ---- Reading ------------------------------------------------------------

  get element() { return this.#element; }
  get state() { return this.#state; }
  get direction() { return this.#direction; }
  /** Left edge of the visible character, px from the container's left edge. */
  get position() { return this.#x; }
  /** How far up the floor it stands, px above the ground line. */
  get positionY() { return this.#y; }
  get bounds() { return { min: this.#layout.min, max: this.#layout.max, maxY: this.#layout.maxY }; }
  get speed() { return this.#speed; }
  get pet() { return this.#pet; }
  get paused() { return this.#frozen; }
  get destroyed() { return this.#destroyed; }
  get prefersReducedMotion() {
    return this.#reducedMotion === "always" || (this.#reducedMotion === "auto" && this.#reducedQuery.matches);
  }
  /** Name of the CSS animation on the sprite, or "none". */
  get animation() {
    if (this.#rig) return this.prefersReducedMotion ? "none" : `rig-${this.#state}`;
    return getComputedStyle(this.#sprite).animationName;
  }
  /** Whether this pet is a puppet, and so can pose. */
  get hasRig() { return this.#rig !== null; }
  /** Whether it has the limbs for a state: waving takes arms, sitting legs. */
  can(state) {
    this.#assertState(state);
    return this.#rig ? this.#rig.can(state) : !RIG_STATES.includes(state);
  }

  /** Whether a manual command for `state` would be accepted right now. */
  canEnter(state) {
    this.#assertState(state);
    return !this.#destroyed && this.#allowed(state, "manual");
  }

  // ---- Commands -----------------------------------------------------------

  /** Generic form of the commands below. Throws on an unknown state name. */
  setState(state) {
    this.#assertState(state);
    if (state === "pose" || state === "play") throw new RangeError(`Use ${state}() and pass what to show`);
    return this.#command("manual", state);
  }

  /**
   * Walk to a position in px, limited to the container. `y` is the distance
   * above the ground line; without it the pet stays at its height.
   */
  walkTo(x, y) {
    if (typeof x !== "number" || Number.isNaN(x)) throw new RangeError(`walkTo needs a number, got ${x}`);
    if (y !== undefined && (typeof y !== "number" || Number.isNaN(y))) throw new RangeError(`walkTo needs a number for y, got ${y}`);
    return this.#command("manual", "walk", { x, y });
  }

  /**
   * Walk to the edge: "left", "right", "up" or "down". Without a direction:
   * ahead, turning around at a wall.
   */
  walk(direction) {
    if (direction === undefined) return this.#command("manual", "walk");
    if (direction === "up") return this.walkTo(this.#x, Infinity);
    if (direction === "down") return this.walkTo(this.#x, 0);
    this.#assertDirection(direction);
    return this.#command("manual", "walk", { x: direction === "left" ? -Infinity : Infinity });
  }

  jump() { return this.#command("manual", "jump"); }
  shake() { return this.#command("manual", "shake"); }
  happy() { return this.#command("manual", "happy"); }
  /** Drop in from above and land. */
  fall() { return this.#command("manual", "fall"); }
  sleep() { return this.#command("manual", "sleep"); }

  // These need a pet with a rig, and arms or legs; other pets refuse (the
  // promise gives false).
  wave() { return this.#command("manual", "wave"); }
  shrug() { return this.#command("manual", "shrug"); }
  dance() { return this.#command("manual", "dance"); }
  /** Sit until told otherwise. */
  sit() { return this.#command("manual", "sit"); }

  /** Take any position and hold it. Parts left out stay as when standing. */
  pose(pose) {
    readPose(pose); // throws on mistakes, before anything changes
    return this.#command("manual", "pose", copy(pose));
  }

  /** Play your own movement: [{ at: 0, ...pose }, { at: 0.5, ...pose }]. */
  play(frames) {
    readFrames(frames);
    return this.#command("manual", "play", copy(frames));
  }

  wake() {
    if (this.#state !== "sleep") {
      this.autonomous.noteManual();
      return Promise.resolve(false);
    }
    return this.#command("manual", "idle");
  }

  /** End a walk, shake or happy early. */
  stop() { return this.#state === "sleep" ? Promise.resolve(false) : this.#command("manual", "idle"); }

  /** Change where the pet faces. Works in any state and never interrupts it. */
  setDirection(direction) {
    this.#assertDirection(direction);
    if (this.#destroyed) return;
    this.autonomous.noteManual();
    this.#face(direction);
  }

  /**
   * See the pet from an angle: "front", "side", "back", or degrees from 0 to
   * 180. "auto" lets it decide. It always turns to where it walks.
   */
  setView(view) {
    const degrees = { front: 0, side: 72, back: 180, auto: null }[view] ?? (view === "auto" ? null : view);
    if (degrees !== null && !(typeof degrees === "number" && Math.abs(degrees) <= 180)) {
      throw new RangeError(`View must be "front", "side", "back", "auto" or degrees, got ${view}`);
    }
    if (this.#destroyed) return;
    this.#view = degrees;
    this.#rig?.setView(degrees);
  }

  /** Move instantly, without walking. Ends a walk in progress. */
  setPosition(x, y = this.#y) {
    if (typeof x !== "number" || Number.isNaN(x) || typeof y !== "number" || Number.isNaN(y)) throw new RangeError(`setPosition needs a number, got ${x}`);
    if (this.#destroyed) return;
    this.autonomous.noteManual();
    if (this.#state === "walk") this.#enter("idle", "manual");
    this.#place(clamp(x, this.#layout.min, this.#layout.max), clamp(y, 0, this.#layout.maxY));
  }

  /** Return to idle at once, whatever is happening, and optionally move. */
  reset(x, y) {
    if (this.#destroyed) return;
    this.autonomous.noteManual();
    if (this.#state !== "idle") this.#enter("idle", "manual");
    if (x !== undefined) this.setPosition(x, y);
  }

  // ---- Settings -----------------------------------------------------------

  setSpeed(pixelsPerSecond) {
    this.#speed = finite(pixelsPerSecond, "speed", 1);
    this.#applyWalkRate();
  }

  setSize(pixels) {
    this.#element.style.setProperty("--pet-size", `${finite(pixels, "size", 1)}px`);
    this.#applyWalkRate();
    this.#measure();
  }

  setIntensity(value) {
    this.#intensity = Math.min(finite(value, "intensity"), 2);
    this.#element.style.setProperty("--pet-intensity", String(this.#intensity));
    if (this.#rig) this.#rig.intensity = this.#intensity;
  }

  setDuration(multiplier) {
    this.#duration = finite(multiplier, "duration", 0.05);
    this.#element.style.setProperty("--pet-duration", String(this.#duration));
    if (this.#rig) this.#rig.duration = this.#duration;
  }

  /**
   * Switch character. Images are decoded first, so there is no flash; when
   * called repeatedly only the last call takes effect. Resolves to false if a
   * later call replaced this one, and rejects if an image cannot be loaded.
   */
  async setPet(pet) {
    if (!pet?.src) throw new TypeError("setPet needs an entry from loadPets()");
    const request = ++this.#petRequest;
    const images = new Map();
    await Promise.all(
      [...imagesOf(pet)].map(async (src) => {
        const image = new Image();
        image.src = src;
        images.set(src, image); // held so the decoded sprite stays ready
        try {
          await image.decode();
        } catch {
          throw new Error(`Could not load pet image ${src}`);
        }
      }),
    );
    if (this.#destroyed || request !== this.#petRequest) return false;

    // A puppet and a flat pet time their actions differently, so start afresh.
    if ((this.#rig || pet.rig) && !["idle", "walk", "sleep"].includes(this.#state)) this.#enter("idle", this.#source);
    this.#pet = pet;
    this.#images = images;
    const { style, dataset } = this.#element;
    dataset.facing = pet.facing ?? "right";
    dataset.shadow = pet.shadow === false ? "off" : "on";
    const frame = pet.rig ?? pet;
    style.setProperty("--pet-ground-inset", String(frame.groundInset ?? 0));
    style.setProperty("--pet-visible-width", String(frame.visibleWidth ?? 1));
    style.setProperty("--pet-visible-height", String(frame.visibleHeight ?? 1));
    this.#rig?.destroy();
    this.#rig = null;
    if (pet.rig) dataset.rig = pet.rig.legs ? "legs" : "body";
    else delete dataset.rig;
    if (pet.rig) {
      this.#rig = new PetRig(this.#motion, pet.rig, () => (this.#travel / this.#width) * 100, this.#direction === "left" ? -1 : 1);
      if (this.#view !== null) this.#rig.setView(this.#view);
      this.#rig.intensity = this.#intensity;
      this.#rig.duration = this.#duration;
      this.#rig.setFrozen(this.#frozen);
      this.#startRig(this.#state);
    }
    this.#sprite.alt = pet.name ?? "";
    this.#showSprite();
    this.#measure();
    this.#emit("petchange", { pet });
    return true;
  }

  // ---- Lifecycle ----------------------------------------------------------

  /** Freeze animation, movement and autonomous behavior in place. */
  pause() { this.#userPaused = true; this.#updateFrozen(); }
  resume() { this.#userPaused = false; this.#updateFrozen(); }

  /** Remove listeners, timers, observers and everything added to the DOM. */
  destroy() {
    if (this.#destroyed) return;
    this.autonomous.stop();
    this.#cancelCurrent();
    this.#destroyed = true;
    this.#petRequest++;
    this.#abort.abort();
    this.#resizeObserver.disconnect();
    this.#rig?.destroy();
    this.#rig = null;
    this.#element.removeAttribute("data-rig");
    this.#images.clear();
    for (const node of this.#created) node.remove();
    const { dataset, style } = this.#element;
    for (const key of ["paused", "motion", "facing", "shadow"]) delete dataset[key];
    dataset.state = "idle";
    style.removeProperty("transform");
    style.removeProperty("z-index");
    for (const name of ["size", "intensity", "duration", "walk-rate", "ground-inset", "visible-width", "visible-height"]) {
      style.removeProperty(`--pet-${name}`);
    }
  }

  // ---- State machine ------------------------------------------------------

  #assertState(state) {
    if (!STATES.includes(state)) {
      throw new RangeError(`Unknown pet state "${state}". Use one of: ${STATES.join(", ")}`);
    }
  }

  #assertDirection(direction) {
    if (direction !== "left" && direction !== "right") {
      throw new RangeError(`Direction must be "left" or "right", got "${direction}"`);
    }
  }

  #allowed(state, source) {
    if (!this.can(state)) return false;
    // A person always outranks autonomous behavior, even mid-jump or asleep.
    if (source === "manual" && this.#source === "auto" && this.#state !== "idle") return true;
    if (state === "idle" && this.#state === "idle") return true;
    return TRANSITIONS[this.#state].includes(state);
  }

  #command(source, state, target) {
    if (this.#destroyed) return Promise.resolve(false);
    if (source === "manual") this.autonomous.noteManual();
    if (!this.#allowed(state, source)) return Promise.resolve(false);
    if (state === "walk") return this.#startWalk(source, target);

    if (state === "idle" && this.#state === "idle") return Promise.resolve(true);
    this.#enter(state, source, target);
    if (!ONE_SHOT.has(state)) return Promise.resolve(true);

    // A puppet reports its own end; CSS states and still pets need a timer.
    if (!this.#rig || this.prefersReducedMotion) this.#armFallback(this.#token);
    return new Promise((resolve) => { this.#action = { resolve }; });
  }

  /** The only place where the state changes. */
  #enter(state, source, data) {
    const previous = this.#state;
    // Keep momentum when a walk is redirected.
    const velocity = previous === "walk" && state === "walk" ? this.#walk?.velocity ?? 0 : 0;
    // A drop starts above the ground, so there is no pose to blend from.
    const pose = this.#rig || state === "fall" || state === previous ? null : this.#capturePose();
    this.#cancelCurrent();
    this.#token++;
    this.#state = state;
    this.#source = source;

    if (state === previous && ONE_SHOT.has(state) && !this.#rig) {
      // Same animation name: it only restarts if it is removed first.
      this.#element.dataset.state = "idle";
      void this.#sprite.offsetWidth;
    }
    this.#element.dataset.state = state;
    this.#showSprite();
    // A redirected walk keeps its stride.
    if (!(state === "walk" && previous === "walk")) this.#startRig(state, data);
    if (pose) this.#blendFrom(pose, state === "sleep" || previous === "sleep" ? 420 : 140);
    if (state !== previous) this.#emit("statechange", { state, previous, source });
    return velocity;
  }

  #startRig(state, data) {
    const token = this.#token;
    this.#rig?.start(state, { data, still: this.prefersReducedMotion, onEnd: () => this.#finish(token) });
  }

  #cancelCurrent() {
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    this.#walk = null;
    this.#actionTimer.clear();
    for (const blend of this.#blends) blend.cancel();
    this.#blends = [];
    const action = this.#action;
    this.#action = null;
    action?.resolve(false);
  }

  #finish(token) {
    if (token !== this.#token || this.#destroyed) return;
    if (!ONE_SHOT.has(this.#state) && this.#state !== "walk") return;
    const action = this.#action;
    this.#action = null;
    this.#enter("idle", this.#source);
    action?.resolve(true);
  }

  /** animationend never fires if the pet is hidden, unstyled or not animated. */
  #armFallback(token) {
    const style = getComputedStyle(this.#sprite);
    const seconds = style.animationName === "none" ? 0 : parseFloat(style.animationDuration) || 0;
    const check = () => {
      const running = this.#sprite.getAnimations()
        .some((a) => a.animationName === `pet-${this.#state}` && a.playState !== "finished");
      if (token === this.#token && running) this.#actionTimer.start(250, check);
      else this.#finish(token);
    };
    this.#actionTimer.start(seconds ? seconds * 1000 + 250 : STILL_ACTION_MS, check);
  }

  // ---- Smooth transitions -------------------------------------------------

  #capturePose() {
    if (this.prefersReducedMotion) return null;
    return { body: getComputedStyle(this.#sprite).transform, lift: getComputedStyle(this.#motion).transform };
  }

  /**
   * Ease from the interrupted pose into the new CSS animation. With only a
   * first keyframe given, the browser blends towards the live CSS value.
   */
  #blendFrom({ body, lift }, duration) {
    const timing = { duration, easing: "ease-out" };
    // Start the new state's CSS animation first. Left pending, it would be
    // created after the blend and cover it for two frames: a visible snap.
    void getComputedStyle(this.#sprite).transform;
    const start = (node, keyframe) => {
      const animation = node.animate([{ ...keyframe, offset: 0 }], timing);
      if (this.#frozen) animation.pause();
      this.#blends.push(animation);
    };
    if (body !== "none") start(this.#sprite, { transform: body });
    if (lift !== "none" && new DOMMatrix(lift).f) start(this.#motion, { transform: lift });
  }

  // ---- Movement -----------------------------------------------------------

  #startWalk(source, requested) {
    const { min, max, maxY } = this.#layout;
    let goal = requested?.x;
    if (goal === undefined) {
      const ahead = this.#direction === "left" ? min : max;
      goal = Math.abs(ahead - this.#x) < 1 ? (this.#direction === "left" ? max : min) : ahead;
    }
    const target = clamp(goal, min, max);
    const targetY = clamp(requested?.y ?? this.#y, 0, maxY);
    const distance = target - this.#x;
    const total = Math.hypot(distance, targetY - this.#y);
    // At the wall already: still turn towards what was asked for.
    const aside = Math.abs(distance) >= 1 ? distance : goal - this.#x;
    const turned = Math.abs(aside) >= 1 && this.#face(aside < 0 ? "left" : "right");

    if (total < 1 || this.prefersReducedMotion) {
      if (this.#state !== "idle") this.#enter("idle", source);
      this.#place(target, targetY);
      return Promise.resolve(true);
    }
    if (this.#rig) this.#rig.heading = (Math.atan2(targetY - this.#y, Math.abs(distance)) * 180) / Math.PI;
    const velocity = this.#enter("walk", source);
    this.#walk = { target, targetY, velocity: turned ? 0 : velocity, last: 0 };
    this.#requestFrame();
    return new Promise((resolve) => { this.#action = { resolve }; });
  }

  #requestFrame() {
    if (!this.#frozen) this.#frame = requestAnimationFrame((now) => this.#step(now));
  }

  #step(now) {
    const walk = this.#walk;
    if (!walk) return;
    // The cap stops a leap after a stall or a pause.
    const dt = walk.last ? Math.min((now - walk.last) / 1000, 0.05) : 0;
    walk.last = now;
    const [dx, dy] = [walk.target - this.#x, walk.targetY - this.#y];
    const remaining = Math.hypot(dx, dy);
    const acceleration = this.#speed * 3.4;
    walk.velocity = Math.min(
      this.#speed,
      walk.velocity + acceleration * dt,
      Math.sqrt(2 * acceleration * remaining) + 4, // brake for a soft stop
    );
    // Further back it is smaller, and so are its steps.
    const travel = walk.velocity * dt * this.#scale;
    // Walking backwards, away from where it faces, reverses the steps.
    const forwards = Math.abs(dx) < 0.01 || (dx > 0) === (this.#direction === "right");
    this.#travel += (forwards ? travel : -travel) / this.#scale;
    if (remaining - travel < 0.5) {
      this.#place(walk.target, walk.targetY);
      this.#finish(this.#token);
      return;
    }
    this.#place(this.#x + (dx / remaining) * travel, this.#y + (dy / remaining) * travel);
    this.#requestFrame();
  }

  get #scale() {
    return 1 / (1 + (this.#perspective * this.#y) / (this.#width || 160));
  }

  #place(x, y = this.#y) {
    this.#x = x;
    // Who stands closer to the viewer is drawn over who stands further back.
    if (y !== this.#y || y) this.#element.style.zIndex = String(Math.max(0, Math.round(this.#layout.maxY - y)));
    this.#y = y;
    this.#element.style.transform = `translate3d(${(x - this.#layout.offset).toFixed(2)}px, ${(-y).toFixed(2)}px, 0)${this.#scale < 1 ? ` scale(${this.#scale.toFixed(4)})` : ""}`;
  }

  /** Read layout once per resize, so walking never has to. */
  #measure() {
    if (this.#destroyed || !this.#container) return;
    const element = this.#element;
    const width = element.offsetWidth;
    if (!width) return; // not displayed; the observer calls again when it is
    this.#width = width;
    const visible = width * ((this.#pet?.rig ?? this.#pet)?.visibleWidth ?? 1);
    const start = element.offsetParent === this.#container
      ? element.offsetLeft
      : element.offsetLeft - this.#container.offsetLeft - this.#container.clientLeft;
    this.#layout = {
      min: 0,
      max: Math.max(0, this.#container.clientWidth - visible),
      maxY: this.#depth ?? Math.max(0, this.#container.clientHeight - width * ((this.#pet?.rig ?? this.#pet)?.visibleHeight ?? 1)),
      offset: start + (width - visible) / 2,
    };
    if (this.#walk) {
      this.#walk.target = clamp(this.#walk.target, 0, this.#layout.max);
      this.#walk.targetY = clamp(this.#walk.targetY, 0, this.#layout.maxY);
    }
    this.#place(clamp(this.#x, 0, this.#layout.max), clamp(this.#y, 0, this.#layout.maxY));
  }

  /** Returns whether the direction changed. */
  #face(direction) {
    this.#assertDirection(direction);
    const changed = direction !== this.#direction;
    this.#direction = direction;
    this.#element.dataset.direction = direction;
    this.#rig?.face(direction === "left" ? -1 : 1);
    if (changed) this.#emit("directionchange", { direction });
    return changed;
  }

  #applyWalkRate() {
    // Faster or smaller pets take quicker steps; clamped to stay believable.
    const size = parseFloat(this.#element.style.getPropertyValue("--pet-size")) || 160;
    const rate = clamp(Math.sqrt((this.#speed / 120) * (160 / size)), 0.6, 2);
    this.#element.style.setProperty("--pet-walk-rate", rate.toFixed(3));
  }

  // ---- DOM ----------------------------------------------------------------

  #buildLayers() {
    const element = this.#element;
    const ensure = (parent, className, tag) => {
      let node = parent.querySelector(`.${className}`);
      if (!node) {
        node = document.createElement(tag);
        node.className = className;
        parent.append(node);
        this.#created.push(node);
      }
      return node;
    };
    element.classList.add("pet");
    this.#motion = ensure(element, "pet-motion", "div");
    this.#sprite = ensure(this.#motion, "pet-sprite", "img");
    this.#sprite.draggable = false;
    ensure(element, "pet-effects", "div").setAttribute("aria-hidden", "true");
  }

  #showSprite() {
    if (!this.#pet) return;
    const picture = this.#pet.variants?.[this.#state] ?? this.#pet;
    // A moving picture cannot be paused, so its first frame takes its place.
    const moving = picture.animated && !this.#rig && !this.#frozen && !this.prefersReducedMotion;
    const { src } = moving ? picture.animated : picture;
    if (this.#sprite.src !== new URL(src, document.baseURI).href) this.#sprite.src = src;
  }

  #updateFrozen() {
    const frozen = this.#userPaused || document.hidden;
    if (frozen === this.#frozen || this.#destroyed) return;
    this.#frozen = frozen;
    this.#element.toggleAttribute("data-paused", frozen);
    this.#actionTimer.setFrozen(frozen);
    this.autonomous.setFrozen(frozen);
    this.#rig?.setFrozen(frozen);
    this.#showSprite();
    for (const blend of this.#blends) {
      if (frozen && blend.playState === "running") blend.pause();
      else if (!frozen && blend.playState === "paused") blend.play();
    }
    cancelAnimationFrame(this.#frame);
    if (!frozen && this.#walk) {
      this.#walk.last = 0;
      this.#requestFrame();
    }
  }

  #emit(type, detail) {
    this.#element.dispatchEvent(new CustomEvent(`pet:${type}`, { bubbles: true, detail }));
  }
}

/** Decides what the pet does by itself. Reached through `pet.autonomous`. */
class Autonomy {
  #host;
  #settings = AUTONOMOUS_DEFAULTS;
  #status = "off";
  #timer = new PausableTimer();
  #turn = 0; // changes whenever a plan is dropped; outdated steps compare it
  #lastManual = 0;

  constructor(host) {
    this.#host = host;
  }

  /** "off", "running" or "paused". */
  get status() { return this.#status; }
  get settings() { return this.#settings; }

  /** Turn on, or change settings while on. Unset settings keep their value. */
  start(settings = {}) {
    if (this.#host.pet.destroyed) return;
    this.configure(settings);
    this.#status = "running";
    this.#lastManual = performance.now();
    this.#plan();
  }

  configure(settings) {
    const next = {
      ...this.#settings,
      ...settings,
      weights: { ...this.#settings.weights, ...settings.weights },
    };
    for (const [name, weight] of Object.entries(next.weights)) {
      if (!(name in AUTONOMOUS_DEFAULTS.weights)) throw new RangeError(`Unknown autonomous action "${name}"`);
      finite(weight, `weights.${name}`);
    }
    for (const name of ["idleDelay", "walkDistance", "walkHeight", "sleepDuration"]) {
      const range = next[name];
      if (!Array.isArray(range) || range.length !== 2 || !(range[0] >= 0 && range[0] <= range[1])) {
        throw new RangeError(`${name} must be [min, max]`);
      }
    }
    finite(next.manualHold, "manualHold");
    if (next.sleepAfter !== Infinity) finite(next.sleepAfter, "sleepAfter");
    this.#settings = next;
  }

  /** Stop choosing new actions. The current one finishes. */
  pause() {
    if (this.#status !== "running") return;
    this.#status = "paused";
    this.#drop();
  }

  resume() {
    if (this.#status !== "paused") return;
    this.#status = "running";
    this.#lastManual = performance.now();
    this.#plan();
  }

  stop() {
    if (this.#status === "off") return;
    this.#status = "off";
    this.#drop();
    // Nobody would wake it otherwise.
    if (this.#host.pet.state === "sleep" && this.#host.isOwnState()) this.#host.run("idle");
  }

  /** Internal: a manual command came in, so drop the plan and step back. */
  noteManual() {
    this.#lastManual = performance.now();
    if (this.#status === "running") this.#plan(this.#settings.manualHold);
  }

  /** Internal: follows the pet's own pause state. */
  setFrozen(frozen) { this.#timer.setFrozen(frozen); }

  #drop() {
    this.#turn++;
    this.#timer.clear();
  }

  #between([min, max]) { return min + this.#host.random() * (max - min); }

  #plan(extra = 0) {
    this.#drop();
    this.#timer.start(extra + this.#between(this.#settings.idleDelay), () => this.#act());
  }

  async #act() {
    const { pet, run, face, isOwnState, random } = this.#host;
    const turn = this.#turn;

    if (pet.state === "sleep" && isOwnState()) {
      // Resumed after a pause while asleep.
      this.#wakeLater();
      return;
    }
    if (pet.state !== "idle") return this.#plan(); // busy with a manual command

    if (performance.now() - this.#lastManual >= this.#settings.sleepAfter) {
      run("sleep");
      this.#wakeLater();
      return;
    }

    switch (this.#choose(pet.prefersReducedMotion)) {
      case "look": {
        const away = pet.direction === "left" ? "right" : "left";
        const back = pet.direction;
        face(away);
        if (random() < 0.5) {
          this.#timer.start(500 + random() * 900, () => {
            face(back);
            this.#plan();
          });
          return;
        }
        break;
      }
      case "walk": {
        const { min, max } = pet.bounds;
        const distance = this.#between(this.#settings.walkDistance);
        const sign = random() < 0.5 ? -1 : 1;
        const target = pet.position + sign * distance;
        const climb = this.#between(this.#settings.walkHeight) * (random() < 0.5 ? -1 : 1);
        const y = climb && (pet.positionY + climb < 0 || pet.positionY + climb > pet.bounds.maxY) ? pet.positionY - climb : pet.positionY + climb;
        await run("walk", { x: target < min || target > max ? pet.position - sign * distance : target, y });
        break;
      }
      case "shake": await run("shake"); break;
      case "jump": await run("jump"); break;
      case "happy": await run("happy"); break;
      case "wave": await run("wave"); break;
      case "dance": await run("dance"); break;
      default: // idle: simply wait again
    }
    if (turn === this.#turn && this.#status === "running") this.#plan();
  }

  #wakeLater() {
    this.#timer.start(this.#between(this.#settings.sleepDuration), () => {
      this.#lastManual = performance.now();
      if (this.#host.pet.state === "sleep" && this.#host.isOwnState()) this.#host.run("idle");
      this.#plan();
    });
  }

  #choose(calm) {
    const entries = Object.entries(this.#settings.weights)
      .filter(([name]) => !calm || name === "idle" || name === "look")
      .filter(([name]) => name === "look" || this.#host.pet.can(name));
    let pick = this.#host.random() * entries.reduce((sum, [, weight]) => sum + weight, 0);
    for (const [name, weight] of entries) {
      pick -= weight;
      if (pick < 0) return name;
    }
    return "idle";
  }
}
