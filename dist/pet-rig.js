/*
 * PetRig: a jointed puppet drawn in one SVG. PetController uses it for pets
 * whose manifest entry has a `rig`; you normally never touch it directly.
 *
 * Every movement is a function from time to a pose, and a pose is plain data:
 *
 *   {
 *     body: { x, y, tilt, squash },       // x, y in % of the pet's height, up is +
 *     head,                               // degrees; only for pets with a neck
 *     look,                               // degrees the face turns before the body
 *     view,                               // 0 front, 90 side, 180 back
 *     leftArm: [upper, lower, hand, swing],   // degrees: 0 down, 90 outwards, 180 up;
 *     rightArm: [upper, lower, hand, swing],  // hand is relative to the forearm; swing is forwards
 *     leftFoot: [x, y, turn],             // % of height from standing; degrees
 *     rightFoot: [x, y, turn],
 *     knees,                              // 0 straight to 1 fully bent
 *     face, leftHand, rightHand,          // names of images in the rig
 *     legsInFront,                        // draw the legs over the body
 *     seat,                               // 0 standing to 1 sitting on a seat
 *     turn,                               // 0 legs to the front to 1 legs sideways
 *   }
 *
 * A rig may lack arms, legs or both. It then ignores those parts of a pose,
 * and without legs it hops instead of stepping.
 *
 * Limbs have no visible joints. Each is one flowing ribbon that is wide where
 * it grows out of the body and thins towards the end, and arms follow their
 * pose on springs, so they overshoot and settle like soft rubber.
 *
 * A pet turns like a solid thing: its features slide around the body, the near
 * arm comes to the front, and past the side its back shows.
 *
 * Left and right are as seen on screen while the pet faces right. Facing left
 * mirrors the pose, never the artwork. Anything left out keeps its standing value.
 */

const NUMBERS = {
  bodyX: 0, bodyY: 0, tilt: 0, squash: 0, head: 0, look: 0, view: 14,
  leftUpper: 34, leftLower: 4, leftWrist: 0, leftSwing: 0,
  rightUpper: 34, rightLower: 4, rightWrist: 0, rightSwing: 0,
  leftX: 0, leftY: 0, leftTurn: 0,
  rightX: 0, rightY: 0, rightTurn: 0,
  knees: 0.3, seat: 0, turn: 0,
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
      set(`${side}Upper`, value[0]); set(`${side}Lower`, value[1]); set(`${side}Wrist`, value[2]); set(`${side}Swing`, value[3]);
    } else if (key === "leftFoot" || key === "rightFoot") {
      const side = key.slice(0, -4);
      set(`${side}X`, value[0]); set(`${side}Y`, value[1]); set(`${side}Turn`, value[2]);
    } else if (["knees", "head", "look", "view", "seat", "turn"].includes(key)) set(key, value);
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

/** The same pose, facing the other way. */
function mirror(pose) {
  const out = { ...pose };
  for (const key of ["bodyX", "tilt", "head", "look", "view", "turn"]) out[key] = -pose[key];
  for (const part of ["Upper", "Lower", "Wrist", "Swing", "X", "Y", "Turn", "Hand"]) {
    const flip = part === "X" || part === "Turn" ? -1 : 1;
    out[`left${part}`] = part === "Hand" ? pose.rightHand : pose[`right${part}`] * flip;
    out[`right${part}`] = part === "Hand" ? pose.leftHand : pose[`left${part}`] * flip;
  }
  return out;
}

/** Go from one pose to the next the way a body does: one foot after the other. */
function shift(a, b, t) {
  // Turn the short way round.
  if (abs(b.view - a.view) > 180) b = { ...b, view: b.view + (b.view < a.view ? 360 : -360) };
  const pose = blend(a, b, smooth(t));
  const change = abs(b.seat - a.seat);
  if (change) {
    pose.tilt += sin(t * PI) * 5 * change; // lean forwards to sit down or get up
    pose.head += sin(t * PI) * 6 * change;
  } else {
    for (const [side, from] of [["left", 0], ["right", 0.35]]) {
      const [x, y] = [`${side}X`, `${side}Y`];
      const far = abs(a[x] - b[x]) + abs(a.turn - b.turn) * 6 + min(abs(a.view - b.view), 60) * 0.1;
      if (far < 3 || a[y] > 9 || b[y] > 9) continue;
      const k = clamp01((t - from) / 0.65);
      pose[x] = mix(a[x], b[x], smooth(k));
      pose[y] = mix(a[y], b[y], smooth(k)) + sin(k * PI) * min(far * 0.35, 3.5);
    }
  }
  return pose;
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
//
// What keeps them from looking mechanical: left and right never do quite the
// same thing at the same time, the body leads while head and arms follow, big
// movements are prepared by a small one the other way, and repeats fade.

const STEP = 13; // how far a foot reaches forwards, % of height
const STANCE = 0.6; // share of a stride that a foot is on the ground
const HOP = 44; // distance of two hops for pets without legs, % of height

/** Breathing, 0 to 1: in quicker than out. */
function breathe(t, length) {
  const p = (t / length) % 1;
  return p < 0.4 ? smooth(p / 0.4) : 1 - smooth((p - 0.4) / 0.6);
}
/** Slow, never quite repeating drift between about -1 and 1. */
const drift = (t) => (sin(t * 1.7) + sin(t * 2.9 + 1.3) * 0.6 + sin(t * 0.73 + 4) * 0.8) / 2.4;

const MOVES = {
  // Stand on one leg for a while, then on the other, and look around.
  idle: {
    still: 0,
    pose(t) {
      const breath = breathe(t, 3.8);
      const loop = t % 14;
      const weight = track(loop, [[0, 0], [1.3, 1], [5.2, 0.8], [6.7, -1], [11, -0.8], [12.6, 0]]);
      const glance = track(loop, [[2.2, 0], [2.8, 1], [4.1, 0.9], [4.9, -0.2], [7.6, -0.2], [8.3, -1], [9.7, -0.8], [10.5, 0]]);
      const tapping = clamp01(track(loop, [[8.6, 0], [8.9, 1], [10.1, 1], [10.4, 0]]));
      const tap = tapping * max(0, sin(loop * TAU * 1.5));
      return {
        body: { x: weight * 1.7, y: breath * 0.35 - 0.5 - abs(weight) * 0.3, tilt: weight * 1.7 + drift(t) * 0.5, squash: breath * 0.018 - 0.008 },
        leftArm: [34 + breath * 2 + drift(t * 0.8) * 2.4, 5 + breath * 2 + drift(t * 0.8 - 0.5) * 4],
        rightArm: [34 + breath * 2 + drift(t * 0.7 + 9) * 2.4, 1 + breath * 2 + drift(t * 0.7 + 8.5) * 4],
        rightFoot: [0, tap * 0.9, -tap * 9],
        look: glance * 17,
        head: glance * 3 + drift(t * 0.6 + 3) * 1.2,
        knees: 0.35,
      };
    },
  },

  // Driven by the distance covered, so a planted foot never slides. The heading
  // is where it goes on the floor: 0 ahead, 90 away from the viewer, -90 closer.
  walk: {
    still: 0,
    pose(t, { travel, heading = 0 }) {
      const [ahead, away] = [cos((heading * PI) / 180), sin((heading * PI) / 180)];
      // The floor is seen at a flat angle, so steps into it look shorter.
      const step = STEP * mix(1, 0.4, abs(away));
      const cycle = (travel * STANCE) / (step * 2);
      const foot = (offset) => {
        const p = (((cycle + offset) % 1) + 1) % 1;
        let [reach, height, roll] = [0, 0, 0];
        if (p < STANCE) {
          // Land on the heel, roll over the whole foot, push off with the toes.
          const k = p / STANCE;
          const heel = 1 - clamp01(k / 0.13);
          const push = clamp01((k - 0.7) / 0.3) ** 2;
          [reach, height, roll] = [step - step * 2 * k, heel * 0.7 + push * 3, push * 27 - heel * 13];
        } else {
          const s = (p - STANCE) / (1 - STANCE);
          [reach, height, roll] = [mix(-step, step, smooth(s)), mix(3, 0.7, s) + sin(s * PI) * 4.6, mix(27, -13, smooth(clamp01(s * 1.25)))];
        }
        return [reach * ahead, height + reach * away, roll * ahead];
      };
      // Lowest just after a foot lands, highest while the legs pass.
      const rise = (1 - cos((cycle - 0.04) * 2 * TAU)) / 2;
      const swing = cos((cycle - 0.03) * TAU); // 1: left leg and right arm in front
      const arm = (forwards) => [24 + abs(away) * forwards * 7, 12 + abs(away) * forwards * 9, 0, forwards * 27];
      return {
        body: {
          x: sin((cycle * 2 + 0.1) * TAU) * 0.5 + sin((cycle + 0.05) * TAU) * abs(away) * 1.6,
          y: -2.7 + rise * 2.3, tilt: 3.6 * ahead + sin((cycle + 0.05) * TAU) * 2.2, squash: (rise - 0.55) * 0.035,
        },
        leftArm: arm(-swing),
        rightArm: arm(swing),
        head: -1 + sin((cycle * 2 + 0.3) * TAU) * 1.4,
        leftFoot: foot(0),
        rightFoot: foot(0.5),
        knees: mix(0.6, 0.3, abs(away)),
        view: heading > 0 ? mix(52, 168, smooth(heading / 90)) : mix(52, 4, smooth(-heading / 90)),
      };
    },
  },

  // Swing down, push off through the toes, hang, and catch the landing.
  jump: {
    time: 1.3,
    still: 0.6,
    pose(t) {
      const air = hop(t, 0.38, 0.5, 42);
      const crouch = track(t, [[0, 0], [0.24, -8], [0.32, -8.8], [0.4, 1.5], [0.88, 0], [0.97, -9.5], [1.12, -1.5], [1.2, 0.5], [1.3, 0]]);
      const arm = (late) => {
        const upper = track(t - late, [[0, 34], [0.26, 60], [0.35, 62], [0.55, 152], [0.74, 136], [0.94, 66], [1.12, 26], [1.3, 34]]);
        return [upper, upper + track(t - late, [[0, -30], [0.26, 14], [0.36, -24], [0.58, 24], [0.76, 34], [0.96, -8], [1.3, -30]])];
      };
      const tuck = hop(t, 0.46, 0.38, 6);
      const toes = track(t, [[0.32, 0], [0.42, 26], [0.6, 20], [0.8, -8], [0.9, 0]]);
      const lifted = track(t, [[0.3, 0], [0.38, 2.6], [0.46, 0]]);
      return {
        body: {
          y: air + crouch,
          tilt: track(t, [[0, 0], [0.24, 5], [0.42, -4], [0.8, 2], [0.97, 4], [1.3, 0]]),
          squash: track(t, [[0, 0], [0.28, -0.06], [0.42, 0.06], [0.62, 0], [0.86, 0.035], [0.96, -0.085], [1.12, 0.02], [1.3, 0]]),
        },
        leftArm: arm(0.035),
        rightArm: arm(0),
        leftFoot: [-tuck * 0.4, air + tuck * 0.7 + lifted, -toes],
        rightFoot: [tuck * 0.5, air + tuck * 1.15 + lifted, toes],
        head: track(t, [[0, 0], [0.26, 6], [0.5, -6], [0.95, 8], [1.3, 0]]),
        knees: 0.5,
        face: t > 0.4 && t < 1 ? "joy" : "neutral",
        ...(t > 0.4 && t < 0.98 && { leftHand: "open", rightHand: "open" }),
      };
    },
  },

  fall: {
    time: 1.5,
    still: 1.4,
    entersFromAbove: true,
    pose(t) {
      const drop = t < 0.5 ? 125 * (1 - (t / 0.5) ** 2) : 0;
      const falling = 1 - clamp01((t - 0.42) / 0.12);
      const kick = (phase) => sin(t * TAU * 3.2 + phase) * falling;
      const settle = track(t, [[0.5, 0], [0.61, -12], [0.72, -11], [1, 1], [1.16, -1.2], [1.5, 0]]);
      const arm = (late, phase) => {
        const upper = track(t - late, [[0, 142], [0.5, 146], [0.64, 74], [0.8, 58], [1.05, 26], [1.5, 34]]);
        return [upper + kick(phase) * 22, upper + track(t - late, [[0, 24], [0.5, 30], [0.68, 40], [1.05, -14], [1.5, -30]]) + kick(phase - 0.8) * 26];
      };
      return {
        body: {
          y: drop + settle,
          tilt: track(t, [[0, -7], [0.5, 4], [0.66, 7], [1, -2], [1.5, 0]]),
          squash: track(t, [[0, 0.04], [0.5, 0.05], [0.6, -0.12], [0.74, -0.07], [0.98, 0.025], [1.5, 0]]),
        },
        leftArm: arm(0.03, 0),
        rightArm: arm(0, 2.2),
        leftFoot: [kick(0) * 2.5, drop + falling * (3 + kick(0) * 2.5), -16 * falling],
        rightFoot: [kick(2.6) * 2.5, drop + falling * (3 + kick(2.6) * 2.5), 16 * falling],
        head: track(t, [[0, -4], [0.5, -5], [0.68, 11], [1.05, -2], [1.5, 0]]),
        knees: 0.5,
        face: t < 1 ? "sad" : "neutral",
        ...(t < 0.8 && { leftHand: "open", rightHand: "open" }),
      };
    },
  },

  // A shiver that starts in the body and runs out through head and arms.
  shake: {
    time: 1.25,
    still: 0,
    pose(t) {
      const wave = (late) => {
        const at = max(0, t - late);
        return sin(TAU * (3.5 * at - 0.55 * at * at)) * track(at, [[0, 0], [0.18, 1], [0.6, 0.75], [1.15, 0]]);
      };
      const fade = track(t, [[0, 0], [0.15, 1], [0.8, 0.6], [1.25, 0]]);
      return {
        body: { x: wave(0) * 1.5, y: -1.8 * fade, tilt: wave(0.02) * 6.5, squash: -0.02 * fade },
        leftArm: [44 + wave(0.09) * 20, 18 + wave(0.16) * 40],
        rightArm: [44 - wave(0.1) * 20, 18 - wave(0.17) * 40],
        head: -wave(0.07) * 11,
        knees: 0.5,
      };
    },
  },

  // Three hops of joy, each smaller than the one before.
  happy: {
    time: 2.15,
    still: 0.42,
    pose(t) {
      const hops = [[0.2, 0.44, 14], [0.8, 0.4, 11], [1.36, 0.32, 6.5]];
      const lift = (at) => hops.reduce((sum, [start, length, height]) => sum + hop(at, start, length, height), 0);
      const air = lift(t);
      const crouch = track(t, [[0, 0], [0.13, -5], [0.22, 0], [0.64, 0], [0.72, -5], [0.82, 0], [1.2, 0], [1.28, -4], [1.38, 0], [1.68, 0], [1.76, -3.4], [1.95, 0.3], [2.15, 0]]);
      const side = track(t, [[0, 0], [0.4, -1], [0.72, 0], [1, 1], [1.28, 0], [1.52, -0.6], [1.8, 0]]);
      const arm = (late) => {
        const up = track(t - late, [[0, 0], [0.14, -0.12], [0.36, 1], [1.62, 0.9], [2.15, 0]]);
        const pump = (lift(t - late) / 14 - 0.4) * up;
        return [mix(34, 132, up) + pump * 22, mix(4, 158, up) + pump * 34];
      };
      return {
        body: { x: side * 1.2, y: air + crouch, tilt: side * 6, squash: crouch * 0.011 + (air / 14) * 0.02 },
        leftArm: arm(0.03),
        rightArm: arm(0),
        leftFoot: [min(0, side) * 5, air + max(0, -side) * (air / 14) * 5, min(0, side) * 24],
        rightFoot: [max(0, side) * 5, air + max(0, side) * (air / 14) * 5, max(0, side) * 24],
        head: -side * 6 + crouch * -0.8,
        knees: 0.5,
        face: "joy",
        ...(t > 0.15 && t < 1.95 && { leftHand: "open", rightHand: "open" }),
      };
    },
  },

  // Dozing on a seat: sinks to one side bit by bit, then catches itself.
  sleep: {
    still: 0,
    pose(t) {
      const breath = breathe(t, 4.8);
      const nod = track(t % 11, [[0, 0], [7.4, 1], [8.2, 1.15], [8.55, 0.1], [9.2, 0.25], [11, 0]]);
      return {
        body: { y: breath * 0.4 - 0.6, x: nod * 0.8, tilt: 2 + nod * 5, squash: breath * 0.026 - 0.018 },
        leftArm: [27 + breath * 1.5, -2 + nod * 3], rightArm: [25 + breath * 1.5, -6 - nod * 3],
        leftFoot: [0, 0, 0], rightFoot: [0, 0, 0],
        head: 5 + nod * 11 - breath * 1.6,
        seat: 1, legsInFront: true, face: "closed",
      };
    },
  },

  // On a seat, legs over the edge, swinging them now and then.
  sit: {
    still: 0,
    pose(t) {
      const breath = breathe(t, 3.9);
      const loop = t % 12;
      const lean = track(loop, [[0, 0], [2.4, 0], [3.4, 1], [6.2, 0.8], [7.4, -0.8], [10.4, -0.7], [11.6, 0]]);
      const swinging = track(loop, [[0, 0.25], [1, 1], [5, 1], [6.4, 0.2], [9, 0.2], [11, 0.5], [12, 0.25]]);
      const leg = (phase) => sin(t * 3.1 + phase) * swinging;
      return {
        body: { x: lean * 0.7, y: breath * 0.35, tilt: lean * 2.6 + drift(t * 0.7) * 0.5, squash: breath * 0.016 - 0.006 },
        leftArm: [28 + lean * 2 + breath, -3 + breath * 2], rightArm: [28 - lean * 2 + breath, -6 + breath * 2],
        leftFoot: [leg(0) * 1.6, max(0, leg(0.5)) * 1.4, leg(-0.4) * 11],
        rightFoot: [leg(2.5) * 1.6, max(0, leg(3)) * 1.4, leg(2.1) * 11],
        head: -lean * 4 + drift(t * 0.6 + 2) * 2,
        seat: 1, legsInFront: true,
      };
    },
  },

  wave: {
    time: 2.7,
    still: 0.75,
    pose(t) {
      const up = track(t, [[0, 0], [0.15, -0.1], [0.56, 1.05], [0.74, 1], [2.15, 1], [2.7, 0.05]]);
      const eager = track(t, [[0.42, 0], [0.7, 1], [1.4, 0.9], [2.05, 0.4], [2.25, 0]]);
      const swing = (late) => sin((t - 0.5 - late) * TAU * 1.6) * eager;
      const other = track(t, [[0, 0], [0.6, 1], [2.2, 1], [2.7, 0]]);
      return {
        body: { x: -1.4 * up, y: swing(0.1) * 0.25 - 0.4, tilt: -3 * up + swing(0.12) * 1.1, squash: up * 0.01 },
        rightArm: [mix(34, 116, up) + swing(0) * 5, mix(4, 170, up) + swing(0.03) * 23, swing(0.11) * 15],
        leftArm: [mix(34, 56, other), mix(4, -36, other)],
        head: 5 * up + swing(0.16) * 1.6,
        face: "joy", rightHand: t > 0.25 && t < 2.45 ? "open" : "fist",
      };
    },
  },

  shrug: {
    time: 2.1,
    still: 1,
    pose(t) {
      const lift = (late) => track(t - late, [[0, 0], [0.16, -0.18], [0.46, 1.08], [0.62, 0.95], [1.4, 0.9], [2.05, 0]]);
      const open = t > 0.25 && t < 1.8;
      return {
        body: { y: lift(0.05) * 1.3 - 0.3, tilt: track(t, [[0, 0], [0.5, -4.5], [1, -4], [1.45, 3], [2.1, 0]]), squash: lift(0) * 0.022 },
        leftArm: [mix(34, 27, lift(0.07)), mix(4, 138, lift(0.07)), lift(0.18) * 8],
        rightArm: [mix(34, 30, lift(0)), mix(4, 145, lift(0)), lift(0.12) * 8],
        head: lift(0.1) * 9,
        face: "sad", leftHand: open ? "palm" : "fist", rightHand: open ? "palm" : "fist",
      };
    },
  },

  // Four easy side steps with loose arms, then four with the arms in the air.
  dance: {
    time: 5.76,
    still: 0.4,
    pose(t) {
      const beat = (late) => ((t - late) / 1.44) * TAU; // a step to each side
      const sway = (late) => sin(beat(late));
      const ease = min(1, t / 0.5);
      const free = smooth(clamp01((t - 2.6) / 0.5)) * (1 - smooth(clamp01((t - 5.3) / 0.4)));
      const dip = (1 + cos(beat(0.05) * 2)) / 2;
      const arm = (sign, late) => {
        const s = sway(late) * sign;
        const loose = [46 + s * 16, 104 + s * 34];
        const high = [92 + s * 44, 118 + s * 58];
        return [mix(loose[0], high[0], free), mix(loose[1], high[1], free), sway(late + 0.1) * sign * 12];
      };
      const step = (sign) => max(0, -sway(0.08) * sign) ** 1.4;
      return {
        body: { x: sway(0) * 5 * ease, y: -1 - dip * 2.8, tilt: sway(0.11) * 5.5 * ease, squash: (0.45 - dip) * 0.04 },
        leftArm: arm(-1, 0.13),
        rightArm: arm(1, 0.17),
        leftFoot: [step(-1) * 3.5, step(-1) * 3.2, step(-1) * -16],
        rightFoot: [step(1) * -3.5, step(1) * 3.2, step(1) * 16],
        head: -sway(0.24) * 6 + dip * 2,
        knees: 0.5,
        face: "joy", ...(free > 0.4 && { leftHand: "open", rightHand: "open" }),
      };
    },
  },
};

/** Seconds to ease into a movement; the rest take 0.36. */
const EASE_IN = { jump: 0.16, fall: 0, walk: 0.34, sit: 0.7, sleep: 0.8, shake: 0.2, happy: 0.2, idle: 0.45 };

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
  #seed = Math.random() * 60; // so that several pets do not breathe in step
  #seat;
  #at = null; // where the body was drawn last, and how fast it moves
  #lag = { left: { angle: 0, value: 0 }, right: { angle: 0, value: 0 } };
  #blinkIn = 2;
  #frame = 0;
  #last = 0;
  #frozen = false;
  #still = false;
  #travel;
  #side = 1; // 1 facing right, -1 facing left
  #view = null; // view asked for with setView, in degrees
  /** Where the pet walks on the floor; see MOVES.walk. */
  heading = 0;

  /**
   * @param {HTMLElement} host Element the SVG is added to.
   * @param {object} rig `rig` of a manifest entry.
   * @param {() => number} travel Distance walked forwards, in % of height.
   * @param {1|-1} [side] 1 to face right, -1 for left.
   */
  constructor(host, rig, travel, side = 1) {
    this.#rig = rig;
    this.#host = host;
    this.#travel = travel;
    this.#side = side;
    this.#unit = rig.height / 100;
    // A stool as high as the lower legs, or lower for pets with long ones.
    this.#seat = rig.legs && { height: 120, drop: 58, dangle: 9, width: 235, ...rig.seat };
    this.#build();
    this.#pose = this.#from = side < 0 ? mirror(REST) : REST;
    this.#draw(this.#pose);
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
    this.#blendLength = this.#move.entersFromAbove ? 0 : max(EASE_IN[name] ?? 0.36, this.#from.seat > 0.5 ? 0.55 : 0);
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    if (still) {
      this.#pose = this.#sample(this.#move.still);
      this.#draw(this.#pose);
    } else {
      this.#request();
    }
  }

  /** Face right (1) or left (-1), turning through the front. */
  face(side) {
    if (side === this.#side) return;
    this.#side = side;
    this.#ease(0.32);
  }

  /** Show the pet from an angle while it is not walking; null for its own choice. */
  setView(degrees) {
    this.#view = degrees;
    this.#ease(0.45);
  }

  /** Go over from the pose as drawn to what the movement wants now. */
  #ease(length) {
    if (this.#still) {
      this.#pose = this.#sample(this.#move.still);
      this.#draw(this.#pose);
      return;
    }
    this.#from = this.#pose;
    this.#blendTime = 0;
    this.#blendLength = length;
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
      pose = shift(this.#from, pose, this.#blendTime / this.#blendLength);
    }
    this.#pose = pose;
    this.#clock += dt;
    this.#blinkIn -= dt;
    if (this.#blinkIn < -0.13) this.#blinkIn = 1.8 + Math.random() * 3.5;
    this.#draw(pose, dt);
  }

  #sample(time) {
    const travel = this.#travel();
    const pose = readPose(this.#move.pose(this.#name === "idle" && !this.#still ? time + this.#seed : time, { travel, heading: this.heading }));
    if (!this.#rig.legs && this.#name === "walk") Object.assign(pose, hopAlong(travel));
    if (this.#view !== null && this.#name !== "walk") pose.view = this.#view;
    if (this.#rig.arms?.elbows) {
      // Human proportions: arms swing less, wave beside the head, and rest on the thighs.
      if (this.#name === "walk") {
        for (const key of ["leftUpper", "leftLower", "rightUpper", "rightLower"]) pose[key] = pose[key] * 0.8;
        pose.leftSwing *= 0.8;
        pose.rightSwing *= 0.8;
      } else if (this.#name === "wave") {
        pose.rightLower -= 20 * clamp01((pose.rightLower - 60) / 100);
      } else if (this.#name === "sit" || this.#name === "sleep") {
        pose.leftLower -= 22;
        pose.rightLower -= 20;
      }
    }
    if (!FIXED.has(this.#name) && this.intensity !== 1) {
      for (const key of ["bodyX", "bodyY", "tilt", "squash", "head", "look", "leftY", "rightY", "leftTurn", "rightTurn"]) pose[key] *= this.intensity;
      // Arms already use most of their range, so they barely exaggerate.
      const reach = min(this.intensity, 1.1);
      for (const key of ["leftUpper", "leftLower", "leftWrist", "leftSwing", "rightUpper", "rightLower", "rightWrist", "rightSwing"]) {
        pose[key] = mix(REST[key], pose[key], reach);
      }
    }
    if (!this.#rig.legs && pose.bodyY < 0) {
      // No knees to bend: crouch by squashing instead of sinking into the floor.
      pose.squash = max(pose.squash + pose.bodyY * 0.01, -0.2);
      pose.bodyY = 0;
    }
    return this.#side < 0 ? mirror(pose) : pose;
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
    const seat = legs && makeSeat(this.#seat, svg);
    const legLayer = make("g", {}, svg);
    const leg = (side) => {
      const group = make("g", {}, legLayer);
      const { shoe } = legs[side];
      const foot = image(shoe, { class: "pet-rig-foot" }, group);
      const parts = limb(group, legs.tube);
      if (shoe.over) group.append(foot); // the leg goes into the shoe
      const place = (part) => `scale(${part.scale ?? 1}) translate(${-part.ankle[0]} ${-part.ankle[1]})`;
      foot.setAttribute("transform", place(shoe));
      const holder = make("g", {});
      foot.replaceWith(holder);
      holder.append(foot);
      const heel = shoe.back && image(shoe.back, { display: "none", transform: place(shoe.back) }, holder);
      return { holder, shoe: foot, heel, limb: parts };
    };
    const armLayer = make("g", {}, svg);
    const arm = () => limb(make("g", {}, armLayer), arms.tube);
    const nodes = { shadow, seat, legLayer, armLayer, shadowSize: legs ? height * 0.27 : across * 0.36 };
    if (legs) Object.assign(nodes, { leftLeg: leg("left"), rightLeg: leg("right") });
    if (arms) Object.assign(nodes, { leftArm: arm(), rightArm: arm() });

    nodes.body = make("g", {}, svg);
    // With a neck, the head turns on its own, behind the collar.
    nodes.head = make("g", {}, nodes.body);
    const layer = (part, parent) => image(part, { display: "none" }, parent);
    nodes.front = layer(body.bare, nodes.head);
    nodes.back = layer(body.back, nodes.head);
    const features = make("g", { transform: `translate(${body.x} ${body.y}) scale(${body.scale ?? 1})` }, nodes.head);
    const feature = (part) => ({ part, node: make("image", { href: part.src, width: part.w, height: part.h, preserveAspectRatio: "none", display: "none" }, features) });
    nodes.features = Object.fromEntries(Object.entries(body.face.parts).map(([name, part]) => [name, feature(part)]));
    for (const [name, part] of Object.entries(body.face.mouths)) nodes.features[name] = feature(part);
    if (body.torso) {
      nodes.torso = layer(body.torso, nodes.body);
      nodes.torsoBack = layer(body.torso.back, nodes.body);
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
    const view = ((((pose.view + 180) % 360) + 360) % 360) - 180;
    const [across, aside] = [cos((view * PI) / 180), sin((view * PI) / 180)];
    // Everything turns around this upright line.
    const axis = body.x + body.face.middle * (body.scale ?? 1);
    const edge = legs || !body.base ? 0 : sin(tilt) * (tilt > 0 ? body.base[1] : body.base[0]) * wide;
    const seat = legs ? clamp01(pose.seat) : 0;
    const moveY = py - pose.bodyY * unit - max(0, edge) + seat * (this.#seat?.drop ?? 0);
    nodes.body.setAttribute("transform",
      `translate(${n(moveX)} ${n(moveY)}) rotate(${n(pose.tilt)}) scale(${wide.toFixed(3)} ${tall.toFixed(3)}) translate(${-px} ${-py})`);
    const onBody = ([x, y]) => {
      const dx = (axis + (x - axis) * across - px) * wide;
      const dy = (y - py) * tall;
      return [moveX + dx * cos(tilt) - dy * sin(tilt), moveY + dx * sin(tilt) + dy * cos(tilt)];
    };

    // Loose arms lag behind the body, and float up while it drops.
    const last = this.#at;
    const now = { x: moveX / unit, y: moveY / unit, speedX: 0, speedY: 0 };
    if (dt && last) {
      const follow = min(1, dt * 16);
      now.speedX = mix(last.speedX, (now.x - last.x) / dt, follow);
      now.speedY = mix(last.speedY, (now.y - last.y) / dt, follow);
    }
    this.#at = now;
    const limit = (value, most) => min(max(value, -most), most);
    const float = limit(now.speedY * 0.09, 15);
    const trail = limit(now.speedX * 0.4, 11);

    if (body.neck) {
      // The head stays more upright than the body, and follows it a little late.
      const turn = this.#spring("head", pose.head - pose.tilt * 0.55, 13, dt);
      nodes.head.setAttribute("transform", `rotate(${n(turn)} ${body.neck[0]} ${body.neck[1]})`);
      this.#turn(nodes.torso, nodes.torsoBack, body.torso, axis, view, 0.66);
    }
    const looking = view + pose.look * (abs(view) < 60 ? 1 : 0);
    this.#turn(nodes.front, nodes.back, body, axis, body.neck ? looking : view, body.flat ?? 0.86);
    this.#drawFace(pose, looking, dt);

    const inFront = pose.legsInFront || seat > 0.5;
    let lowest = legs ? Infinity : pose.bodyY;
    for (const [side, sign] of [["left", -1], ["right", 1]]) {
      if (arms) {
        // Arm: two bones, each at its own angle.
        const shoulder = onBody(arms[side]);
        // Outwards and forwards, as far as this view shows them.
        const bone = ([x, y], degrees, forwards, length) => {
          const [a, f] = [(degrees * PI) / 180, (forwards * PI) / 180];
          const toSide = sign * sin(a) * across + cos(a) * sin(f) * aside;
          const down = cos(a) * cos(f);
          const seen = max(hypot(toSide, down), 0.01);
          const size = (length * max(seen, 0.5)) / seen;
          return [x + toSide * size, y + down * size];
        };
        // Slim bodies let their arms hang closer than round ones.
        const hang = (arms.relax ?? 0) * max(0, 1 - abs(pose[`${side}Upper`] - REST.leftUpper) / 60);
        const upper = this.#spring(`${side}Upper`, pose[`${side}Upper`] - hang - sign * pose.tilt + float - sign * trail, side === "left" ? 18 : 20, dt);
        const lower = this.#spring(`${side}Lower`, pose[`${side}Lower`] - sign * pose.tilt + (float - sign * trail) * 1.3, side === "left" ? 14.5 : 16, dt);
        const swing = this.#spring(`${side}Swing`, pose[`${side}Swing`], 17, dt);
        const elbow = bone(shoulder, upper, swing, arms.upper);
        const wrist = bone(elbow, lower, swing + max(0, swing) * 0.9, arms.lower);
        // Seen from behind, outwards is the other way.
        const outwards = sign * (across < 0 ? -1 : 1);
        const aim = (atan2(wrist[0] - elbow[0], wrist[1] - elbow[1]) * 180) / PI;
        // A hand pointing down rests on the ground rather than sinking into it.
        const part = hands[pose[`${side}Hand`]] ?? hands.fist;
        wrist[1] = min(wrist[1], -(part.reach ?? part.wrist[1] * part.scale * 0.92) * max(0, cos((aim * PI) / 180)));
        // Leave the body straight out of its side, then curve into the pose.
        const out = [shoulder[0] + sign * across * cos(tilt) * arms.upper * 0.7, shoulder[1] + sign * across * sin(tilt) * arms.upper * 0.7];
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
        const heading = 180 - aim - outwards * (pose[`${side}Wrist`] + lag.value);
        const hand = nodes[`${side}Hand`];
        hand.group.setAttribute("transform", `translate(${n(wrist[0])} ${n(wrist[1])}) rotate(${n(heading)}) scale(${outwards} 1)`);
        this.#show(hand.shapes, pose[`${side}Hand`], "fist");

        // Turned aside, one arm is in front of the body and the other behind it.
        const depth = -sign * aside;
        const place = depth > 0.5 ? "near" : depth < -0.5 ? (inFront || !legs ? "far" : "farthest") : "side";
        const arm = nodes[`${side}Arm`];
        if (arm.place !== place) {
          arm.place = place;
          const parts = [hand.group, ...(hand.sleeve ? [hand.sleeve.group] : [])];
          if (place === "near") nodes.body.after(arm.group, ...parts);
          else if (place === "farthest") nodes.legLayer.prepend(arm.group, ...parts); // behind the legs too
          else {
            nodes.armLayer.append(arm.group);
            if (place === "far") nodes.armLayer.append(...parts);
            else this.#svg.append(...parts);
          }
        }
      }
      if (legs) {
        // Leg: the foot has a place, and the knee bends to make it fit.
        const leg = legs[side];
        // Beyond a slight turn the legs swing round to point ahead.
        const turn = min(max(pose.turn + Math.sign(aside) * smooth(clamp01((abs(aside) - 0.34) / 0.36)), -1), 1);
        const base = onBody([leg.hip[0] * (1 - abs(pose.turn) * 0.5), leg.hip[1]]);
        // Seated, the thighs point at the viewer: what shows is the lower leg
        // hanging from the knee, in front of the seat.
        const { height, dangle } = this.#seat;
        const hip = [mix(base[0], leg.hip[0] * 1.12 * across + pose.bodyX * unit * 0.5, seat), mix(base[1], -height - 10, seat)];
        let ankle = [leg.ankle[0] * across * (1 - abs(turn) * 0.62) + pose[`${side}X`] * unit, leg.ankle[1] - pose[`${side}Y`] * unit - seat * dangle];
        let dx = ankle[0] - hip[0];
        let dy = ankle[1] - hip[1];
        let reach = hypot(dx, dy) || 1;
        if (reach > legs.length) {
          ankle = [hip[0] + (dx / reach) * legs.length, hip[1] + (dy / reach) * legs.length];
          dx *= legs.length / reach;
          dy *= legs.length / reach;
          reach = legs.length;
        }
        const stiff = pose.legsInFront ? 1 : mix(legs.knees ?? 1, 1, abs(turn));
        const bend = (sqrt(max(0, legs.length ** 2 - reach ** 2)) / 2) * pose.knees * stiff * (1 - seat);
        // Outwards, or forwards when walking; and upwards when the leg lies flat.
        const knee = [(hip[0] + ankle[0]) / 2 + (mix(sign * across, Math.sign(turn), abs(turn)) * abs(dy) * bend) / reach,
          (hip[1] + ankle[1]) / 2 - (mix(abs(dx), dx * Math.sign(turn), abs(turn)) * bend) / reach];
        const curve = [hip, [mix(hip[0], knee[0], 0.9), mix(hip[1], knee[1], 0.9)], [mix(ankle[0], knee[0], 0.8), mix(ankle[1], knee[1], 0.8)], ankle];
        const { limb, holder, shoe, heel } = nodes[`${side}Leg`];
        drawLimb(limb, legs.tube ?? tube, curve, this.#clock, inFront ? 0 : 1);
        // Both feet point where the pet walks. Heels show from behind.
        const behind = Boolean(heel) && across < -0.4;
        const flip = turn * sign < 0 ? mix(1, -1, abs(turn)) : 1;
        const toes = Math.sign(flip || 1) * max(abs(flip), 0.7); // seen from its tip a shoe is narrow, not flat
        holder.setAttribute("transform", `translate(${n(ankle[0])} ${n(ankle[1])}) rotate(${n(pose[`${side}Turn`])}) scale(${(behind ? 1 : toes).toFixed(2)} 1)`);
        shoe.setAttribute("display", behind ? "none" : "inline");
        heel?.setAttribute("display", behind ? "inline" : "none");
        lowest = min(lowest, (leg.ankle[1] - ankle[1]) / unit);
      }
    }

    if (nodes.legsInFront !== inFront) {
      nodes.legsInFront = inFront;
      if (inFront) nodes.body.after(nodes.legLayer);
      else (nodes.seat ?? nodes.shadow).after(nodes.legLayer);
    }

    if (nodes.seat) {
      nodes.seat.setAttribute("visibility", seat > 0.02 ? "inherit" : "hidden");
      nodes.seat.setAttribute("transform", `scale(${mix(0.6, 1, seat).toFixed(3)} ${seat.toFixed(3)})`);
    }

    // The shadow stays on the ground and shrinks as the feet leave it.
    const near = 1 - clamp01(lowest / 90) * 0.7;
    nodes.shadow.setAttribute("cx", n(pose.bodyX * unit));
    nodes.shadow.setAttribute("rx", n(nodes.shadowSize * near));
    nodes.shadow.setAttribute("opacity", near.toFixed(2));
  }

  /** Show the front or the back of a part, as wide as it looks from this angle. */
  #turn(front, back, part, axis, view, flat) {
    const [across, aside] = [cos((view * PI) / 180), sin((view * PI) / 180)];
    const behind = across < 0;
    const width = hypot(across, flat * aside) * (behind ? -1 : 1);
    const { x, y } = this.#rig.body;
    const scale = this.#rig.body.scale ?? 1;
    const node = behind ? back : front;
    node.setAttribute("transform", `translate(${n(axis - (axis - (part.x ?? x)) * width)} ${part.y ?? y}) scale(${(scale * width).toFixed(4)} ${scale})`);
    node.setAttribute("display", "inline");
    (behind ? front : back).setAttribute("display", "none");
  }

  /** Put every feature where this angle shows it, with the expression of the pose. */
  #drawFace(pose, view, dt) {
    const { face, flat = 0.86 } = this.#rig.body;
    const { features } = this.#nodes;
    const blinking = this.#blinkIn < 0 && !this.#still && pose.face !== "joy";
    const closed = blinking || pose.face === "closed";
    const mouth = face.mouths[pose.face] ? pose.face : "mouth";

    // Brows: up for joy, inner ends up for sorrow; they ease there by themselves.
    const raise = this.#spring("raise", pose.face === "joy" ? 0.2 : pose.face === "sad" ? 0.07 : 0, 16, dt) * face.lens;
    const worry = this.#spring("worry", pose.face === "sad" ? 1 : 0, 16, dt) * 17;

    const [across, aside] = [cos((view * PI) / 180), sin((view * PI) / 180)];
    // Features turn a little less than the body, so both eyes stay in view longer.
    const angle = (view * 0.68 * PI) / 180;
    const { middle } = face;
    // Flat things foreshorten evenly; round ones carry their face around the curve.
    const round = clamp01((flat - 0.3) / 0.5);
    const at = (x, radius, stiff) => {
      const away = x - middle;
      if (face.fixed) return middle + away * hypot(across, flat * aside);
      const curved = radius * sin(Math.asin(min(max(away / radius, -0.995), 0.995)) + angle);
      // Glasses are stiff: they turn as one piece in front of the face.
      const turned = stiff ? mix(curved, away * cos(angle) + face.radius * 0.45 * sin(angle), 0.65) : curved;
      return middle + mix(away * across + radius * 0.05 * aside, turned, round);
    };
    for (const [name, { part, node }] of Object.entries(features)) {
      const shown = name.startsWith("lens") ? !closed : name.startsWith("lid") ? closed : name in face.mouths || name === "mouth" ? name === mouth : true;
      const out = name === "nose" ? 0.07 : 0; // the nose sticks out
      const radius = min(part.radius ?? face.radius, face.radius);
      const stiff = /^(lens|lid|brow)/.test(name);
      const left = at(part.x, radius, stiff) + out * radius * aside;
      const right = at(part.x + part.w, radius, stiff) + out * radius * aside;
      const width = (right - left) / part.w;
      if (!shown || across < 0 || width < 0.04) {
        node.setAttribute("display", "none");
        continue;
      }
      let move = `translate(${left.toFixed(2)} ${part.y}) scale(${width.toFixed(4)} 1)`;
      if (name.startsWith("brow")) {
        move = `translate(0 ${n(-raise)}) ${move} rotate(${n(name.endsWith("left") ? -worry : worry)} ${part.w / 2} ${part.h / 2})`;
      }
      node.setAttribute("transform", move);
      node.setAttribute("display", "inline");
    }
  }
}

/** A round, padded stool standing on 0,0. Its color is the CSS color of the group. */
function makeSeat({ height, width }, parent) {
  const seat = make("g", { class: "pet-rig-seat", visibility: "hidden" }, parent);
  const [w, h, lid] = [width / 2, height, width * 0.085];
  const shape = (d, attributes) => make("path", { d, ...attributes }, seat);
  const side = `M${-w} ${-h + lid}C${-w * 1.09} ${-h * 0.55} ${-w * 1.05} ${-h * 0.2} ${-w * 0.88} ${-lid * 0.7}Q0 ${lid * 0.75} ${w * 0.88} ${-lid * 0.7}C${w * 1.05} ${-h * 0.2} ${w * 1.09} ${-h * 0.55} ${w} ${-h + lid}Z`;
  shape(side, { fill: "currentColor" });
  shape(`M${w * 0.35} ${-h + lid}L${w} ${-h + lid}C${w * 1.09} ${-h * 0.55} ${w * 1.05} ${-h * 0.2} ${w * 0.88} ${-lid * 0.7}Q${w * 0.6} ${-lid * 0.1} ${w * 0.32} ${lid * 0.02}Q${w * 0.62} ${-h * 0.5} ${w * 0.35} ${-h + lid}Z`, { fill: "#000", "fill-opacity": 0.13 });
  shape(`M${-w * 0.86} ${-h * 0.8}Q${-w * 0.98} ${-h * 0.5} ${-w * 0.84} ${-h * 0.2}`, { fill: "none", stroke: "#fff", "stroke-opacity": 0.28, "stroke-width": 9, "stroke-linecap": "round" });
  for (const x of [-0.5, 0, 0.5]) {
    shape(`M${w * x} ${-h + lid * 1.8}Q${w * x * 1.14} ${-h * 0.5} ${w * x * 0.92} ${-lid * 0.1}`, { fill: "none", stroke: "#000", "stroke-opacity": 0.16, "stroke-width": 2.5 });
  }
  make("ellipse", { cy: -h + lid + 4, rx: w * 1.01, ry: lid * 1.05, fill: "#000", "fill-opacity": 0.2 }, seat);
  make("ellipse", { cy: -h + lid, rx: w * 1.01, ry: lid, fill: "currentColor" }, seat);
  make("ellipse", { cy: -h + lid, rx: w * 1.01, ry: lid, fill: "#fff", "fill-opacity": 0.2 }, seat);
  return seat;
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
  if (tube.bone) return { group: parent, bones: [0, 1].map(() => image(tube.bone, {}, parent)) };
  const layers = (tube.soft ? SOFT_LAYERS : LAYERS).map(([, , tone, opacity]) => make("path", { fill: tube.colors[tone], "fill-opacity": opacity }, parent));
  const pattern = tube.accent && make("path", {
    fill: "none", stroke: tube.accent, "stroke-width": n(tube.width * (tube.look === "cloth" ? 0.07 : 0.2)), "stroke-linecap": "round", "stroke-opacity": tube.look === "cloth" ? 0.6 : 0.9,
  });
  if (pattern && !tube.soft) layers[1].after(pattern); // under the highlights
  return { group: parent, layers, pattern };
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
  const phase = (travel / HOP) * TAU;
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
  const last = poses[poses.length - 1];
  const time = last.at;
  return {
    time,
    still: time,
    pose(t) {
      const next = poses.findIndex((frame) => frame.at > t);
      if (next < 1) return unflatten((next === 0 ? poses[0] : last).pose);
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
  leftArm: [p.leftUpper, p.leftLower, p.leftWrist, p.leftSwing], rightArm: [p.rightUpper, p.rightLower, p.rightWrist, p.rightSwing],
  leftFoot: [p.leftX, p.leftY, p.leftTurn], rightFoot: [p.rightX, p.rightY, p.rightTurn],
  knees: p.knees, head: p.head, look: p.look, view: p.view, seat: p.seat, turn: p.turn, face: p.face, leftHand: p.leftHand, rightHand: p.rightHand, legsInFront: p.legsInFront,
});
