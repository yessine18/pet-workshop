/*
 * PetRig: a jointed puppet drawn in one SVG. PetController uses it for pets
 * whose manifest entry has a `rig`; you normally never touch it directly.
 *
 * Every movement is a function from time to a pose, and a pose is plain data:
 *
 *   {
 *     body: { x, y, tilt, squash },       // x, y in % of the pet's height, up is +
 *     head,                               // degrees; only for pets with a neck
 *     leftArm: [upper, lower, hand],      // degrees: 0 down, 90 outwards, 180 up;
 *     rightArm: [upper, lower, hand],     // hand is relative to the forearm
 *     leftFoot: [x, y, turn],             // % of height from standing; degrees
 *     rightFoot: [x, y, turn],
 *     knees,                              // 0 straight to 1 fully bent
 *     face, leftHand, rightHand,          // names of images in the rig
 *     legsInFront,                        // draw the legs over the body
 *   }
 *
 * A rig may lack arms, legs or both. It then ignores those parts of a pose,
 * and without legs it hops instead of stepping.
 *
 * Limbs have no visible joints. Each is one flowing ribbon that is wide where
 * it grows out of the body and thins towards the end, and arms follow their
 * pose on springs, so they overshoot and settle like soft rubber.
 *
 * Left and right are as seen on screen while the pet faces right. Anything
 * left out keeps its standing value.
 */

const NUMBERS = {
  bodyX: 0, bodyY: 0, tilt: 0, squash: 0, head: 0,
  leftUpper: 34, leftLower: 4, leftWrist: 0,
  rightUpper: 34, rightLower: 4, rightWrist: 0,
  leftX: 0, leftY: 0, leftTurn: 0,
  rightX: 0, rightY: 0, rightTurn: 0,
  knees: 0.3,
};
const NAMES = { face: "neutral", leftHand: "fist", rightHand: "fist", legsInFront: false };
const REST = Object.freeze({ ...NUMBERS, ...NAMES });

const { sin, cos, PI, min, max, abs, hypot, atan2, sqrt } = Math;
const TAU = PI * 2;
const mix = (a, b, t) => a + (b - a) * t;
const clamp01 = (t) => min(max(t, 0), 1);
const smooth = (t) => t * t * (3 - 2 * t);

/** Turn a public pose into the flat form used internally, checking it. */
export function readPose(pose = {}, base = REST) {
  const flat = { ...base };
  const set = (key, value) => {
    if (value === undefined) return;
    if (typeof value !== "number" || !Number.isFinite(value)) throw new RangeError(`Pose value ${key} must be a number, got ${value}`);
    flat[key] = value;
  };
  for (const [key, value] of Object.entries(pose)) {
    if (key === "body") {
      set("bodyX", value.x); set("bodyY", value.y); set("tilt", value.tilt); set("squash", value.squash);
    } else if (key === "leftArm" || key === "rightArm") {
      const side = key.slice(0, -3);
      set(`${side}Upper`, value[0]); set(`${side}Lower`, value[1]); set(`${side}Wrist`, value[2]);
    } else if (key === "leftFoot" || key === "rightFoot") {
      const side = key.slice(0, -4);
      set(`${side}X`, value[0]); set(`${side}Y`, value[1]); set(`${side}Turn`, value[2]);
    } else if (key === "knees" || key === "head") set(key, value);
    else if (key in NAMES) flat[key] = value;
    else throw new RangeError(`Unknown pose part "${key}"`);
  }
  return flat;
}

function blend(a, b, t) {
  const out = {};
  for (const key in NUMBERS) out[key] = mix(a[key], b[key], t);
  // Images cannot be mixed; swap them early, while the limb is still moving.
  for (const key in NAMES) out[key] = (t > 0.35 ? b : a)[key];
  return out;
}

/** Value at time t of [[time, value], ...], easing between the points. */
function track(t, points) {
  let previous = points[0];
  if (t <= previous[0]) return previous[1];
  for (const point of points) {
    if (t < point[0]) return mix(previous[1], point[1], smooth((t - previous[0]) / (point[0] - previous[0])));
    previous = point;
  }
  return previous[1];
}

/** Height of a ballistic hop at time t. */
const hop = (t, start, length, height) => {
  const k = (t - start) / length;
  return k <= 0 || k >= 1 ? 0 : 4 * height * k * (1 - k);
};

// ---- Movements ---------------------------------------------------------------
// time: seconds one play lasts; absent for movements that go on until changed.
// still: the moment that represents the movement when motion is reduced.

const STEP = 11; // how far a foot reaches forwards, % of height

const MOVES = {
  idle: {
    still: 0,
    pose(t) {
      const breath = sin((t / 3.2) * TAU);
      const shift = sin((t / 7.4) * TAU);
      // Now and then, tap a foot.
      const tapping = t % 11 - 8;
      const tap = tapping > 0 && tapping < 1.8 ? max(0, sin(tapping * TAU * 1.67)) : 0;
      return {
        body: { x: shift * 0.7, y: breath * 0.25 - 0.4, tilt: shift * 1.3, squash: breath * 0.01 },
        leftArm: [34 + breath * 2.5 + shift * 2, 4 + breath * 3],
        rightArm: [34 + breath * 2.5 - shift * 2, 4 + breath * 3],
        rightFoot: [0, tap * 1.1, tap * 9],
        head: sin((t / 5.3) * TAU) * 2.6 + tap * 2,
      };
    },
  },

  // Driven by the distance covered, so a planted foot never slides.
  walk: {
    still: 0,
    pose(t, { travel }) {
      const cycle = travel / (STEP * 4);
      const foot = (offset) => {
        const p = (((cycle + offset) % 1) + 1) % 1;
        if (p < 0.5) return [STEP - STEP * 4 * p, 0, 0];
        const s = (p - 0.5) * 2;
        return [mix(-STEP, STEP, smooth(s)), sin(s * PI) * 6.5, sin(s * TAU) * 16];
      };
      const swing = sin((cycle + 0.25) * TAU);
      const rise = (1 - cos(cycle * 2 * TAU)) / 2;
      return {
        body: { x: 0, y: -2.6 + rise * 2.4, tilt: 3 + swing * 3.2, squash: (rise - 0.5) * 0.03 },
        leftArm: [38 + swing * 26, 2 + swing * 40],
        rightArm: [38 - swing * 26, 2 - swing * 40],
        head: sin((cycle * 2 + 0.1) * TAU) * 1.6,
        leftFoot: foot(0),
        rightFoot: foot(0.5),
      };
    },
  },

  jump: {
    time: 1.1,
    still: 0.5,
    pose(t) {
      const air = hop(t, 0.26, 0.5, 42);
      const crouch = track(t, [[0, 0], [0.18, -7], [0.27, 1], [0.76, 0], [0.84, -7.5], [1.1, 0]]);
      const tuck = hop(t, 0.3, 0.44, 5);
      const arms = track(t, [[0, 34], [0.18, 12], [0.36, 150], [0.66, 128], [0.84, 48], [1.1, 34]]);
      return {
        body: {
          y: air + crouch,
          tilt: track(t, [[0, 0], [0.18, 4], [0.4, -3], [0.76, 2], [1.1, 0]]),
          squash: track(t, [[0, 0], [0.18, -0.06], [0.3, 0.06], [0.5, 0], [0.76, 0.03], [0.84, -0.08], [0.97, 0.02], [1.1, 0]]),
        },
        leftArm: [arms, arms + track(t, [[0, -30], [0.36, 20], [0.84, -10], [1.1, -30]])],
        rightArm: [arms, arms + track(t, [[0, -30], [0.36, 20], [0.84, -10], [1.1, -30]])],
        leftFoot: [-tuck * 0.5, air + tuck, -tuck * 4],
        rightFoot: [tuck * 0.5, air + tuck, tuck * 4],
        face: t > 0.26 && t < 0.86 ? "joy" : "neutral",
        ...(t > 0.26 && t < 0.86 && { leftHand: "open", rightHand: "open" }),
      };
    },
  },

  fall: {
    time: 1.35,
    still: 1.3,
    entersFromAbove: true,
    pose(t) {
      const drop = t < 0.5 ? 125 * (1 - (t / 0.5) ** 2) : 0;
      const falling = t < 0.5;
      const flail = falling ? sin(t * TAU * 4.5) * 22 : 0;
      const settle = track(t, [[0.5, 0], [0.6, -11], [0.82, 1], [0.98, -2], [1.35, 0]]);
      const arms = track(t, [[0, 142], [0.5, 142], [0.62, 62], [0.95, 38], [1.35, 34]]);
      const lower = track(t, [[0, 165], [0.5, 165], [0.62, 95], [0.95, 14], [1.35, 4]]);
      return {
        body: {
          y: drop + settle,
          tilt: track(t, [[0, -7], [0.5, 4], [0.8, -2], [1.35, 0]]),
          squash: track(t, [[0, 0.04], [0.5, 0.05], [0.6, -0.12], [0.82, 0.03], [1.35, 0]]),
        },
        leftArm: [arms + flail, lower + flail],
        rightArm: [arms - flail, lower - flail],
        leftFoot: [falling ? -2 : 0, drop + (falling ? 3 + flail * 0.12 : 0), falling ? -14 : 0],
        rightFoot: [falling ? 2 : 0, drop + (falling ? 3 - flail * 0.12 : 0), falling ? 14 : 0],
        face: t < 0.95 ? "sad" : "neutral",
        ...(t < 0.75 && { leftHand: "open", rightHand: "open" }),
      };
    },
  },

  // Feet stay planted; the arms trail behind the body.
  shake: {
    time: 1,
    still: 0,
    pose(t) {
      const fade = track(t, [[0, 0], [0.12, 1], [0.6, 0.8], [1, 0]]);
      const body = sin(t * TAU * 3.5) * fade;
      const late = sin(t * TAU * 3.5 - 1.1) * fade;
      return {
        body: { x: body * 1.6, y: -1.2 * fade, tilt: body * 8 },
        leftArm: [44 + late * 24, 20 + late * 42],
        rightArm: [44 - late * 24, 20 - late * 42],
      };
    },
  },

  happy: {
    time: 1.9,
    still: 0.4,
    pose(t) {
      const air = hop(t, 0.18, 0.38, 13) + hop(t, 0.72, 0.38, 13) + hop(t, 1.26, 0.38, 13);
      const crouch = -3.5 * max(0, cos(((t - 0.1) / 0.54) * TAU)) * (t < 1.75 ? 1 : 0);
      const side = t < 0.64 ? -1 : t < 1.18 ? 1 : -1;
      const kick = air / 13;
      const pump = sin(t * TAU * 3.7) * 14;
      return {
        body: { y: air + crouch, tilt: side * kick * 7, squash: crouch * 0.012 + kick * 0.02 },
        leftArm: [142 + pump, 172 + pump],
        rightArm: [142 - pump, 172 - pump],
        leftFoot: side < 0 ? [-6 * kick, air + 4 * kick, -24 * kick] : [0, air, 0],
        rightFoot: side > 0 ? [6 * kick, air + 4 * kick, 24 * kick] : [0, air, 0],
        face: "joy", leftHand: "open", rightHand: "open",
      };
    },
  },

  // Settles onto the ground and dozes, nodding slowly.
  sleep: {
    still: 0,
    pose(t, { sitDepth }) {
      const breath = sin((t / 4.6) * TAU);
      return {
        body: { y: -sitDepth + breath * 0.35, tilt: 3.5 + breath * 1.4, squash: -0.015 + breath * 0.02 },
        leftArm: [30 + breath * 2, 2], rightArm: [24 + breath * 2, -4],
        leftFoot: [-14, 0, -24], rightFoot: [14, 0, 24],
        knees: 0.55, legsInFront: true, face: "closed", head: 9 + breath * 2.5,
      };
    },
  },

  sit: {
    still: 0,
    pose(t, { sitDepth }) {
      const breath = sin((t / 3.4) * TAU);
      // Feet sway from the heels, out of step with each other.
      return {
        body: { y: -sitDepth + breath * 0.25, tilt: sin((t / 5.2) * TAU) * 2, squash: breath * 0.01 },
        leftArm: [48, 8 + breath * 2], rightArm: [48, 8 + breath * 2],
        leftFoot: [-14, 0, -16 + sin(t * 2.6) * 12], rightFoot: [14, 0, 16 + sin(t * 2.6 + 1.4) * 12],
        knees: 0.55, legsInFront: true, head: sin((t / 4.1) * TAU) * 4,
      };
    },
  },

  wave: {
    time: 2.5,
    still: 0.4,
    pose(t) {
      const beat = sin(t * TAU * 2.1);
      const lag = sin(t * TAU * 2.1 - 0.9);
      return {
        body: { x: -0.8, y: beat * 0.3, tilt: -3.5 + lag * 1.2 },
        rightArm: [112 + beat * 5, 172 + beat * 25, lag * 16],
        leftArm: [58, -38],
        head: 5 + lag * 2,
        face: "joy", rightHand: "open",
      };
    },
  },

  shrug: {
    time: 2,
    still: 1,
    pose(t) {
      const lift = track(t, [[0, 0], [0.15, -0.4], [0.4, 1], [0.6, 0.85], [1.5, 0.9], [2, 0]]);
      return {
        body: { y: lift * 1.2, tilt: track(t, [[0, 0], [0.5, -6], [1, -5], [1.4, 5], [2, 0]]), squash: lift * 0.02 },
        leftArm: [mix(34, 28, lift), mix(4, 142, lift)],
        rightArm: [mix(34, 28, lift), mix(4, 142, lift)],
        face: "sad", leftHand: "palm", rightHand: "palm", head: lift * 8,
      };
    },
  },

  dance: {
    time: 3.84,
    still: 0.4,
    pose(t) {
      const beat = (t / 0.96) * TAU; // one sway left and right
      const sway = sin(beat);
      const bounce = abs(cos(beat));
      const up = (value) => clamp01(value * 1.4 * 0.5 + 0.5);
      const left = smooth(up(-sway));
      const right = smooth(up(sway));
      return {
        body: { x: sway * 4.5, y: -1 - bounce * 2.6, tilt: sway * 8, squash: (0.5 - bounce) * 0.04 },
        leftArm: [mix(40, 140, left), mix(-30, 176, left)],
        rightArm: [mix(40, 140, right), mix(-30, 176, right)],
        head: -sway * 7,
        leftFoot: [0, max(0, sway) * 4, -max(0, sway) * 18],
        rightFoot: [0, max(0, -sway) * 4, max(0, -sway) * 18],
        face: "joy", leftHand: "open", rightHand: "open",
      };
    },
  },
};

/** Body and feet follow intensity; these states are positions, not motions. */
const FIXED = new Set(["sit", "sleep", "pose", "play", "fall"]);

const SVG = "http://www.w3.org/2000/svg";
function make(tag, attributes, parent) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  parent?.append(node);
  return node;
}
const n = (value) => value.toFixed(1);

export class PetRig {
  intensity = 1;
  duration = 1;

  #rig;
  #host;
  #svg;
  #nodes;
  #unit; // rig units in 1% of the pet's height
  #move = MOVES.idle;
  #name = "idle";
  #time = 0;
  #onEnd = null;
  #pose = REST;
  #from = REST;
  #blendTime = 0;
  #blendLength = 0;
  #springs = {}; // the arm angles as drawn, chasing the ones in the pose
  #clock = 0;
  #lag = { left: { angle: 0, value: 0 }, right: { angle: 0, value: 0 } };
  #blinkIn = 2;
  #frame = 0;
  #last = 0;
  #frozen = false;
  #still = false;
  #travel;

  /**
   * @param {HTMLElement} host Element the SVG is added to.
   * @param {object} rig `rig` of a manifest entry.
   * @param {() => number} travel Distance walked forwards, in % of height.
   */
  constructor(host, rig, travel) {
    this.#rig = rig;
    this.#host = host;
    this.#travel = travel;
    this.#unit = rig.height / 100;
    this.#build();
    this.#draw(REST);
  }

  /** Whether this puppet has the limbs a movement is about. */
  can(name) {
    if (name === "wave" || name === "shrug") return Boolean(this.#rig.arms);
    if (name === "sit") return Boolean(this.#rig.legs);
    return true;
  }

  /**
   * Begin a movement, easing over from the current pose.
   * @param {string} name A key of MOVES, or "pose" / "play" with `data`.
   * @param {object} [options]
   * @param {object|Array} [options.data] A pose, or keyframes for "play".
   * @param {boolean} [options.still] Show one representative pose only.
   * @param {() => void} [options.onEnd] Called when a timed movement is over.
   */
  start(name, { data, still = false, onEnd } = {}) {
    this.#move = name === "pose" ? holdMove(data) : name === "play" ? keyframeMove(data) : MOVES[name];
    this.#name = name;
    this.#time = 0;
    this.#onEnd = onEnd;
    this.#still = still;
    this.#from = this.#pose;
    this.#blendTime = 0;
    this.#blendLength = this.#move.entersFromAbove ? 0 : ["sit", "sleep"].includes(name) || this.#from.legsInFront ? 0.45 : 0.22;
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    if (still) {
      this.#pose = this.#sample(this.#move.still);
      this.#draw(this.#pose);
    } else {
      this.#request();
    }
  }

  setFrozen(frozen) {
    if (frozen === this.#frozen) return;
    this.#frozen = frozen;
    this.#last = 0;
    if (frozen) {
      cancelAnimationFrame(this.#frame);
      this.#frame = 0;
    } else if (!this.#still) this.#request();
  }

  destroy() {
    cancelAnimationFrame(this.#frame);
    this.#frozen = true;
    this.#onEnd = null;
    this.#svg.remove();
  }

  // ---- Time -------------------------------------------------------------------

  #request() {
    if (this.#frozen || this.#frame) return;
    this.#frame = requestAnimationFrame((now) => {
      this.#frame = 0;
      const dt = this.#last ? min((now - this.#last) / 1000, 0.05) : 0;
      this.#last = now;
      this.#advance(dt);
      this.#request();
    });
  }

  #advance(dt) {
    this.#time += dt / this.duration;
    this.#blendTime += dt;
    if (this.#move.time && this.#time >= this.#move.time) {
      const onEnd = this.#onEnd;
      this.#onEnd = null;
      this.#time = this.#move.time;
      if (onEnd) return onEnd(); // starts the next movement
    }
    let pose = this.#sample(this.#time);
    if (this.#blendTime < this.#blendLength) {
      pose = blend(this.#from, pose, smooth(this.#blendTime / this.#blendLength));
    }
    this.#pose = pose;
    this.#clock += dt;
    this.#blinkIn -= dt;
    if (this.#blinkIn < -0.13) this.#blinkIn = 1.8 + Math.random() * 3.5;
    this.#draw(pose, dt);
  }

  #sample(time) {
    const travel = this.#travel();
    const pose = readPose(this.#move.pose(time, { travel, sitDepth: this.#rig.sitDepth }));
    if (!this.#rig.legs && this.#name === "walk") Object.assign(pose, hopAlong(travel));
    if (this.#rig.arms?.elbows) {
      // People swing their arms less, and wave beside the head, not in front of it.
      if (this.#name === "walk") {
        for (const key of ["leftUpper", "leftLower", "rightUpper", "rightLower"]) pose[key] = mix(REST[key], pose[key], 0.42);
      } else if (this.#name === "wave") {
        pose.rightLower -= 20;
      } else if (this.#name === "sit") { // hands on the knees
        Object.assign(pose, { leftUpper: 52, rightUpper: 52, leftLower: pose.leftLower - 38, rightLower: pose.rightLower - 38 });
      }
    }
    if (!FIXED.has(this.#name) && this.intensity !== 1) {
      for (const key of ["bodyX", "bodyY", "tilt", "squash", "head", "leftY", "rightY", "leftTurn", "rightTurn"]) pose[key] *= this.intensity;
      // Arms already use most of their range, so they barely exaggerate.
      const reach = min(this.intensity, 1.1);
      for (const key of ["leftUpper", "leftLower", "leftWrist", "rightUpper", "rightLower", "rightWrist"]) {
        pose[key] = mix(REST[key], pose[key], reach);
      }
    }
    if (!this.#rig.legs && pose.bodyY < 0) {
      // No knees to bend: crouch by squashing instead of sinking into the floor.
      pose.squash = max(pose.squash + pose.bodyY * 0.01, -0.2);
      pose.bodyY = 0;
    }
    return pose;
  }

  // ---- Drawing ------------------------------------------------------------------

  #build() {
    const { height, width: across, tube, body, arms, legs, hands } = this.#rig;
    const svg = make("svg", {
      class: "pet-rig", viewBox: `${-height / 2} ${-height} ${height} ${height}`, "aria-hidden": "true",
    });
    const image = ({ src, width, height: tall }, attributes, parent) =>
      make("image", { href: src, width, height: tall, ...attributes }, parent);

    const limb = (parent, own) => makeLimb(parent, own ?? tube, image);

    const shadow = make("ellipse", { class: "pet-rig-shadow", cy: -4, ry: height * 0.028 }, svg);
    const legLayer = make("g", {}, svg);
    const leg = (side) => {
      const group = make("g", {}, legLayer);
      const { shoe } = legs[side];
      const foot = image(shoe, { class: "pet-rig-foot" }, group);
      const parts = limb(group, legs.tube);
      if (shoe.over) group.append(foot); // the leg goes into the shoe
      return { shoe: foot, limb: parts, place: ` scale(${shoe.scale ?? 1}) translate(${-shoe.ankle[0]} ${-shoe.ankle[1]})` };
    };
    const armLayer = make("g", {}, svg);
    const arm = () => limb(make("g", {}, armLayer), arms.tube);
    const nodes = { shadow, legLayer, armLayer, shadowSize: legs ? height * 0.27 : across * 0.36 };
    if (legs) Object.assign(nodes, { leftLeg: leg("left"), rightLeg: leg("right") });
    if (arms) Object.assign(nodes, { leftArm: arm(), rightArm: arm() });

    nodes.body = make("g", {}, svg);
    // With a neck, the faces are heads that turn on their own, behind the collar.
    nodes.head = body.neck ? make("g", {}, nodes.body) : nodes.body;
    nodes.faces = Object.fromEntries(Object.entries(body.faces).map(([name, face]) =>
      [name, image(face, {
        visibility: "hidden", transform: `translate(${body.x} ${body.y}) scale(${body.scale ?? 1})`,
      }, nodes.head)]));
    if (body.torso) {
      image(body.torso, { transform: `translate(${body.torso.x} ${body.torso.y}) scale(${body.scale ?? 1})` }, nodes.body);
    }

    const hand = () => {
      const group = make("g", {}, svg);
      const shapes = Object.fromEntries(Object.entries(hands).map(([name, part]) => {
        const node = image(part, {
          visibility: "hidden",
          transform: `scale(${part.scale}) rotate(${-part.angle}) translate(${-part.wrist[0]} ${-part.wrist[1]})`,
        }, group);
        return [name, node];
      }));
      return { group, shapes, sleeve: arms.tube?.overHand || tube.overHand ? makeLimb(make("g", {}, svg), arms.tube ?? tube, image) : null };
    };
    if (arms) {
      Object.assign(nodes, { leftHand: hand(), rightHand: hand() });
      for (const side of ["left", "right"]) nodes[`${side}Arm`].end = nodes[`${side}Hand`].sleeve;
    }
    this.#svg = svg;
    this.#nodes = nodes;
    this.#host.append(svg);
  }

  #show(images, name, fallback) {
    const wanted = images[name] ? name : fallback;
    if (images.shown === wanted) return;
    if (images.shown) images[images.shown].setAttribute("visibility", "hidden");
    images[wanted].setAttribute("visibility", "inherit");
    Object.defineProperty(images, "shown", { value: wanted, writable: true, configurable: true });
  }

  /** Chase a value like a soft spring; without time passing, jump to it. */
  #spring(key, target, speed, dt) {
    const spring = (this.#springs[key] ??= { at: target, velocity: 0 });
    if (!dt) Object.assign(spring, { at: target, velocity: 0 });
    for (let left = dt; left > 1e-6; left -= 0.008) {
      const step = min(left, 0.008);
      spring.velocity += ((target - spring.at) * speed * speed - spring.velocity * speed * 1.1) * step;
      spring.at += spring.velocity * step;
    }
    return spring.at;
  }

  #draw(pose, dt = 0) {
    const { arms, legs, body, hands, tube } = this.#rig;
    const nodes = this.#nodes;
    const unit = this.#unit;

    // Body: squash from the pivot, tilt around it, then move.
    const [px, py] = body.pivot;
    const tilt = (pose.tilt * PI) / 180;
    const wide = 1 - pose.squash * 0.7;
    const tall = 1 + pose.squash;
    const moveX = px + pose.bodyX * unit;
    // A body without legs rocks on the edge it leans to, not through the floor.
    const edge = legs || !body.base ? 0 : sin(tilt) * (tilt > 0 ? body.base[1] : body.base[0]) * wide;
    const moveY = py - pose.bodyY * unit - max(0, edge);
    nodes.body.setAttribute("transform",
      `translate(${n(moveX)} ${n(moveY)}) rotate(${n(pose.tilt)}) scale(${wide.toFixed(3)} ${tall.toFixed(3)}) translate(${-px} ${-py})`);
    const onBody = ([x, y]) => {
      const dx = (x - px) * wide;
      const dy = (y - py) * tall;
      return [moveX + dx * cos(tilt) - dy * sin(tilt), moveY + dx * sin(tilt) + dy * cos(tilt)];
    };

    if (body.neck) {
      // The head stays more upright than the body, and follows it a little late.
      const turn = this.#spring("head", pose.head - pose.tilt * 0.55, 13, dt);
      nodes.head.setAttribute("transform", `rotate(${n(turn)} ${body.neck[0]} ${body.neck[1]})`);
    }

    const blinking = this.#blinkIn < 0 && !this.#still && pose.face !== "joy";
    this.#show(nodes.faces, blinking ? "closed" : pose.face, "neutral");

    let lowest = legs ? Infinity : pose.bodyY;
    for (const [side, sign] of [["left", -1], ["right", 1]]) {
      if (arms) {
        // Arm: two bones, each at its own angle.
        const shoulder = onBody(arms[side]);
        const bone = ([x, y], degrees, length) => {
          const a = (degrees * PI) / 180;
          return [x + sign * sin(a) * length, y + cos(a) * length];
        };
        // Slim bodies let their arms hang closer than round ones.
        const hang = (arms.relax ?? 0) * max(0, 1 - abs(pose[`${side}Upper`] - REST.leftUpper) / 60);
        const upper = this.#spring(`${side}Upper`, pose[`${side}Upper`] - hang - sign * pose.tilt, 27, dt);
        const lower = this.#spring(`${side}Lower`, pose[`${side}Lower`] - sign * pose.tilt, 21, dt);
        const elbow = bone(shoulder, upper, arms.upper);
        const wrist = bone(elbow, lower, arms.lower);
        // A hand pointing down rests on the ground rather than sinking into it.
        const part = hands[pose[`${side}Hand`]] ?? hands.fist;
        wrist[1] = min(wrist[1], -(part.reach ?? part.wrist[1] * part.scale * 0.92) * max(0, cos((lower * PI) / 180)));
        // Leave the body straight out of its side, then curve into the pose.
        const out = [shoulder[0] + sign * cos(tilt) * arms.upper * 0.7, shoulder[1] + sign * sin(tilt) * arms.upper * 0.7];
        let first = [mix(elbow[0], out[0], 0.22), mix(elbow[1], out[1], 0.22)];
        let second = [mix(wrist[0], elbow[0], 0.8), mix(wrist[1], elbow[1], 0.8)];
        if (arms.elbows) {
          // A real elbow: pull the curve out until it passes close to the joint.
          const push = (k) => elbow[k] + (elbow[k] - (shoulder[k] + wrist[k]) / 2) * arms.elbows;
          first = second = [push(0), push(1)];
        }
        drawLimb(nodes[`${side}Arm`], arms.tube ?? tube, [shoulder, first, second, wrist], this.#clock, 0.5);

        // The hand trails the forearm a little, like a real wrist.
        const lag = this.#lag[side];
        if (dt) {
          const speed = (lower - lag.angle) / dt;
          lag.value += (min(max(-speed * 0.035, -26), 26) - lag.value) * min(1, dt * 14);
        }
        lag.angle = lower;
        const heading = 180 - sign * (lower + pose[`${side}Wrist`] + lag.value);
        const hand = nodes[`${side}Hand`];
        hand.group.setAttribute("transform", `translate(${n(wrist[0])} ${n(wrist[1])}) rotate(${n(heading)}) scale(${sign} 1)`);
        this.#show(hand.shapes, pose[`${side}Hand`], "fist");
      }
      if (legs) {
        // Leg: the foot has a place, and the knee bends to make it fit.
        const leg = legs[side];
        const hip = onBody(leg.hip);
        let ankle = [leg.ankle[0] + pose[`${side}X`] * unit, leg.ankle[1] - pose[`${side}Y`] * unit];
        let dx = ankle[0] - hip[0];
        let dy = ankle[1] - hip[1];
        let reach = hypot(dx, dy) || 1;
        if (reach > legs.length) {
          ankle = [hip[0] + (dx / reach) * legs.length, hip[1] + (dy / reach) * legs.length];
          dx *= legs.length / reach;
          dy *= legs.length / reach;
          reach = legs.length;
        }
        const bend = (sqrt(max(0, legs.length ** 2 - reach ** 2)) / 2) * pose.knees * (pose.legsInFront ? 1 : legs.knees ?? 1);
        // Outwards, and upwards when the leg lies flat.
        const knee = [(hip[0] + ankle[0]) / 2 + (sign * abs(dy) * bend) / reach, (hip[1] + ankle[1]) / 2 - (abs(dx) * bend) / reach];
        const curve = [hip, [mix(hip[0], knee[0], 0.9), mix(hip[1], knee[1], 0.9)], [mix(ankle[0], knee[0], 0.8), mix(ankle[1], knee[1], 0.8)], ankle];
        const { limb, shoe, place } = nodes[`${side}Leg`];
        drawLimb(limb, legs.tube ?? tube, curve, this.#clock, pose.legsInFront ? 0 : 1);
        shoe.setAttribute("transform", `translate(${n(ankle[0])} ${n(ankle[1])}) rotate(${n(pose[`${side}Turn`])})${place}`);
        lowest = min(lowest, (leg.ankle[1] - ankle[1]) / unit);
      }
    }

    if (nodes.legsInFront !== pose.legsInFront) {
      nodes.legsInFront = pose.legsInFront;
      if (pose.legsInFront) nodes.body.after(nodes.legLayer);
      else nodes.shadow.after(nodes.legLayer);
    }

    // The shadow stays on the ground and shrinks as the feet leave it.
    const near = 1 - clamp01(lowest / 90) * 0.7;
    nodes.shadow.setAttribute("cx", n(pose.bodyX * unit));
    nodes.shadow.setAttribute("rx", n(nodes.shadowSize * near));
    nodes.shadow.setAttribute("opacity", near.toFixed(2));
  }
}

// ---- Limbs --------------------------------------------------------------------------

const SAMPLES = 16;
// Ribbons stacked from shade to highlight: [share of the width, shift to the light, tone, opacity].
const LAYERS = [[1, 0, 0, 1], [0.84, 0.05, 1, 1], [0.46, 0.13, 2, 0.32], [0.15, 0.2, 2, 0.6]];
// Cloth: many faint layers that add up to a smooth gradient without shine.
const SOFT_LAYERS = [[1, 0, 0, 1],
  ...[0.96, 0.9, 0.83, 0.75, 0.66].map((share) => [share, (1 - share) * 0.12, 1, 0.36]),
  ...[0.54, 0.44, 0.34, 0.24, 0.15].map((share) => [share, (1 - share) * 0.18, 2, 0.055])];

function makeLimb(parent, tube, image) {
  if (tube.bone) return { bones: [0, 1].map(() => image(tube.bone, {}, parent)) };
  const layers = (tube.soft ? SOFT_LAYERS : LAYERS).map(([, , tone, opacity]) => make("path", { fill: tube.colors[tone], "fill-opacity": opacity }, parent));
  const pattern = tube.accent && make("path", {
    fill: "none", stroke: tube.accent, "stroke-width": n(tube.width * (tube.look === "cloth" ? 0.07 : 0.2)), "stroke-linecap": "round", "stroke-opacity": tube.look === "cloth" ? 0.6 : 0.9,
  });
  if (pattern && !tube.soft) layers[1].after(pattern); // under the highlights
  return { layers, pattern };
}

/** Draw a limb along a cubic curve [start, control, control, end]; flare says how much it widens at the body. */
function drawLimb(limb, tube, [a, b, c, d], clock, flare) {
  if (limb.bones) {
    // Bones do not bend: two of them, meeting where the curve is widest.
    const joint = [(a[0] + 3 * b[0] + 3 * c[0] + d[0]) / 8, (a[1] + 3 * b[1] + 3 * c[1] + d[1]) / 8];
    [[a, joint], [joint, d]].forEach(([from, to], i) => {
      const { scale, top } = tube.bone;
      const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
      limb.bones[i].setAttribute("transform", `translate(${n(from[0])} ${n(from[1])}) rotate(${n((atan2(-dx, dy) * 180) / PI)}) `
        + `scale(1 ${(hypot(dx, dy) / 100).toFixed(3)}) scale(${scale}) translate(${-top[0]} ${-top[1]})`);
    });
    return;
  }

  const points = [];
  let length = 0;
  for (let i = 0; i <= SAMPLES; i++) {
    const t = i / SAMPLES;
    const u = 1 - t;
    const at = (k) => u * u * u * a[k] + 3 * u * u * t * b[k] + 3 * u * t * t * c[k] + t * t * t * d[k];
    const slope = (k) => u * u * (b[k] - a[k]) + 2 * u * t * (c[k] - b[k]) + t * t * (d[k] - c[k]);
    const [x, y, sx, sy] = [at(0), at(1), slope(0), slope(1)];
    const size = hypot(sx, sy) || 1;
    if (i) length += hypot(x - points[i - 1].x, y - points[i - 1].y);
    points.push({ x, y, tx: sx / size, ty: sy / size, s: length });
  }
  const surge = tube.flow ? ((clock * 0.55) % 1.5) - 0.25 : 0;
  for (const point of points) {
    const t = point.s / (length || 1);
    let width = mix(tube.top ?? tube.width * 1.12, tube.width, t);
    if (tube.flow) width *= 1 + tube.flow * Math.exp(-(((t - surge) / 0.13) ** 2));
    if (tube.look === "beads") width *= 0.86 + 0.3 * sqrt(abs(sin(t * PI * 4)));
    point.core = width / 2; // highlights ignore the flare
    point.half = point.core + (flare * (tube.root - tube.width) * Math.exp(-((point.s / 42) ** 2))) / 2;
  }

  drawRibbon(limb.layers, tube, points);
  // The end of a sleeve once more, over the hand's cuff.
  if (limb.end) drawRibbon(limb.end.layers, tube, points.slice(-4), true);

  if (limb.pattern) {
    if (tube.look === "cloth") return limb.pattern.setAttribute("d", folds(points, a, d));
    // Rings and twists wrap around the limb, so they bow along it.
    let marks = "";
    const twist = tube.look === "twist";
    for (let s = 34; s < length - 6; s += tube.width * (twist ? 0.95 : 0.62)) {
      const { x, y, tx, ty, half } = points[points.findIndex((point) => point.s >= s)];
      const w = half * 0.8;
      const lean = twist ? half * 0.62 : 0;
      const bow = half * (twist ? 0.25 : 0.5);
      marks += `M${n(x - ty * w - tx * lean)} ${n(y + tx * w - ty * lean)}Q${n(x + tx * bow)} ${n(y + ty * bow)} ${n(x + ty * w + tx * lean)} ${n(y - tx * w + ty * lean)}`;
    }
    limb.pattern.setAttribute("d", marks);
  }
}

/** Fill the layers along the points, wide as each point says. */
function drawRibbon(layers, tube, points, cut = false) {
  const last = points.length - 1;
  (tube.soft ? SOFT_LAYERS : LAYERS).forEach(([share, shift, tone], layer) => {
    let there = "";
    let back = "";
    for (const { x, y, tx, ty, ...point } of points) {
      const half = tone < 2 ? point.half : point.core;
      // Shift along the width only, so the light stays inside the ribbon.
      const across = half * share;
      const off = shift * 2 * half * (ty * -0.6 + tx * 0.8);
      const cx = x - ty * -off;
      const cy = y - tx * off;
      there += `${there ? "L" : "M"}${n(cx - ty * across)} ${n(cy + tx * across)}`;
      back = `L${n(cx + ty * across)} ${n(cy - tx * across)}${back}`;
    }
    const cap = n(points[last].half * share);
    const root = n((tone < 2 ? points[0].half : points[0].core) * share);
    // Sleeves and trouser legs end in a hem instead of a round tip.
    const [tip, end] = tube.soft ? [n(points[last].half * share * 1.9), n(points[0].half * share)] : [cap, root];
    layers[layer].setAttribute("d", `${there}A${tip} ${tip} 0 0 0 ${back.slice(1)}${cut ? "" : `A${end} ${end} 0 0 0 ${there.slice(1, there.indexOf("L"))}`}Z`);
  });
}

/** Creases on the inside of a bent sleeve or trouser leg, longer the more it bends. */
function folds(points, from, to) {
  const middle = points[SAMPLES / 2];
  const bend = hypot(middle.x - (from[0] + to[0]) / 2, middle.y - (from[1] + to[1]) / 2);
  const depth = clamp01((bend - 12) / 18);
  if (!depth) return "";
  const inside = -Math.sign((to[0] - from[0]) * (middle.y - from[1]) - (to[1] - from[1]) * (middle.x - from[0]));
  return [-2, 0, 2].map((offset) => {
    const { x, y, tx, ty, half } = points[SAMPLES / 2 + offset];
    const at = (across, along) => `${n(x - ty * inside * half * across + tx * along)} ${n(y + tx * inside * half * across + ty * along)}`;
    return `M${at(0.86, offset * 1.5)}Q${at(0.5, offset * 0.6)} ${at(0.86 - depth * (offset ? 0.7 : 1), offset * -0.4)}`;
  }).join("");
}

/** Two hops per walking cycle, rocking from side to side. */
function hopAlong(travel) {
  const phase = (travel / (STEP * 4)) * TAU;
  const height = abs(sin(phase));
  return { bodyY: height * 6, tilt: 3 + cos(phase) * 5, squash: (height - 0.55) * 0.09 };
}

/** Hold a pose, still breathing slightly. */
function holdMove(pose) {
  const target = readPose(pose);
  return {
    still: 0,
    pose: (t) => ({ ...pose, body: { ...pose.body, squash: target.squash + sin((t / 3.2) * TAU) * 0.008 } }),
  };
}

/** Play [{ at: seconds, ...pose }, ...], easing from each pose to the next. */
function keyframeMove(frames) {
  const poses = readFrames(frames);
  const time = poses.at(-1).at;
  return {
    time,
    still: time,
    pose(t) {
      const next = poses.findIndex((frame) => frame.at > t);
      if (next < 1) return unflatten(poses.at(next === 0 ? 0 : -1).pose);
      const [a, b] = [poses[next - 1], poses[next]];
      return unflatten(blend(a.pose, b.pose, smooth((t - a.at) / (b.at - a.at))));
    },
  };
}

/** Check keyframes; throws a RangeError that says what is wrong. */
export function readFrames(frames) {
  if (!Array.isArray(frames) || !frames.length) throw new RangeError("play() needs an array of poses");
  let last = 0;
  return frames.map(({ at, ...pose }, i) => {
    if (typeof at !== "number" || !(at >= last) || (i && at === last)) throw new RangeError(`Frame ${i}: "at" must be a time in seconds, later than the frame before`);
    last = at;
    return { at, pose: readPose(pose) };
  });
}

const unflatten = (p) => ({
  body: { x: p.bodyX, y: p.bodyY, tilt: p.tilt, squash: p.squash },
  leftArm: [p.leftUpper, p.leftLower, p.leftWrist], rightArm: [p.rightUpper, p.rightLower, p.rightWrist],
  leftFoot: [p.leftX, p.leftY, p.leftTurn], rightFoot: [p.rightX, p.rightY, p.rightTurn],
  knees: p.knees, head: p.head, face: p.face, leftHand: p.leftHand, rightHand: p.rightHand, legsInFront: p.legsInFront,
});
