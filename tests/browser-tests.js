// Runs inside the browser, against a copy of dist/ and nothing else.
import { PetController, loadPets, RIG_STATES, STATES, TRANSITIONS } from "/dist/pet-controller.js";

/** The drawing's layers without the seat: legs, arms, body, hands. */
const layers = (element) => [...element.querySelectorAll(".pet-rig > g:not(.pet-rig-seat)")];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const pets = await loadPets("/dist/pets.json");
const puppet = pets.find((pet) => pet.id === "heart");
const flat = (pet) => ({ ...pet, rig: undefined }); // the same pet as one image
const heart = flat(puppet);
const FLAT_STATES = STATES.filter((state) => !RIG_STATES.includes(state));
const show = (pet, state) => (state === "pose" ? pet.pose({}) : state === "play" ? pet.play([{ at: 1 }]) : pet.setState(state));

function assert(value, text) { if (!value) throw new Error(text); }
function equal(actual, expected, text = "") {
  if (!Object.is(actual, expected)) throw new Error(`${text} expected ${expected}, got ${actual}`);
}
function throws(run, text) {
  try { run(); } catch { return; }
  throw new Error(`should throw: ${text}`);
}

async function make(options = {}, width = 600) {
  const stage = document.createElement("div");
  stage.className = "pet-stage";
  stage.style.cssText = `width:${width}px;height:300px`;
  const element = document.createElement("div");
  stage.append(element);
  document.body.append(stage);
  const pet = new PetController(element, { pet: heart, size: 100, ...options });
  await pet.ready;
  return { pet, element, stage, sprite: element.querySelector(".pet-sprite"), motion: element.querySelector(".pet-motion") };
}
const matrix = (node) => new DOMMatrix(getComputedStyle(node).transform);
const lift = (node) => matrix(node).f;

export const groups = {
  states: {
    async "manifest assets load with the recorded dimensions"() {
      await Promise.all(pets.flatMap((pet) => [pet, ...Object.values(pet.variants)]).map(async (asset) => {
        const image = new Image();
        image.src = asset.src;
        await image.decode();
        equal(image.naturalWidth, asset.width, asset.src);
        equal(image.naturalHeight, asset.height, asset.src);
        const blob = await (await fetch(asset.src)).blob();
        equal(blob.size, asset.bytes, asset.src);
      }));
    },
    async "every state plays its own animation"() {
      const { pet, element } = await make();
      for (const state of FLAT_STATES) {
        pet.reset(200);
        pet.setState(state);
        equal(element.dataset.state, state);
        equal(pet.animation, `pet-${state}`);
      }
    },
    async "one-shot states move, finish and return to idle"() {
      await Promise.all(["jump", "shake", "happy", "fall"].map(async (state) => {
        const { pet, sprite, motion } = await make();
        let highest = 0;
        let bent = 0;
        const done = pet[state]();
        while (pet.state === state) {
          highest = Math.min(highest, lift(motion));
          const m = matrix(sprite);
          bent = Math.max(bent, Math.abs(m.a - 1), Math.abs(m.b), Math.abs(m.d - 1));
          await frame();
        }
        equal(await done, true, state);
        equal(pet.state, "idle", state);
        assert(bent > 0.05, `${state} should deform the body, got ${bent}`);
        assert(bent < 0.3, `${state} distorts too much: ${bent}`);
        if (state === "jump") assert(highest < -50 && highest > -70, `jump height ${highest}`);
        if (state === "fall") assert(highest < -90, `fall height ${highest}`);
        if (state === "shake") equal(highest, 0, "shake stays on the ground");
      }));
    },
    async "sleep shows the sleeping sprite, waking restores it"() {
      const { pet, sprite, element } = await make();
      await pet.sleep();
      assert(sprite.src.endsWith("heart-sleep.webp"), sprite.src);
      equal(getComputedStyle(element, "::after").content, '"Z"');
      equal(await pet.wake(), true);
      assert(sprite.src.endsWith("heart.webp"), sprite.src);
      equal(await pet.wake(), false, "waking an awake pet");
    },
    async "intensity 0 is still and duration scales time"() {
      const { pet, sprite } = await make({ intensity: 0, duration: 0.3 });
      const started = performance.now();
      const done = pet.shake();
      await sleep(100);
      assert(Math.abs(matrix(sprite).b) < 0.001, "no rotation at intensity 0");
      await done;
      const took = performance.now() - started;
      assert(took > 180 && took < 500, `shake at 0.3x took ${took} ms`);
    },
    async "the visible feet touch the ground"() {
      const { stage, sprite } = await make();
      const gap = stage.getBoundingClientRect().bottom - sprite.getBoundingClientRect().bottom;
      assert(Math.abs(gap + heart.groundInset * 100) < 1.5, `gap ${gap}`);
    },
  },

  machine: {
    async "transition table is enforced"() {
      for (const entry of [heart, puppet]) {
        const { pet } = await make({ pet: entry });
        const possible = entry.rig ? STATES : FLAT_STATES;
        for (const from of possible) {
          for (const to of STATES) {
            pet.reset(200);
            if (from !== "idle") show(pet, from);
            equal(pet.state, from);
            const allowed = possible.includes(to) && (TRANSITIONS[from].includes(to) || (from === "idle" && to === "idle"));
            equal(pet.canEnter(to), allowed, `canEnter ${from}->${to}`);
            show(pet, to);
            equal(pet.state, allowed ? to : from, `${from}->${to}`);
          }
        }
      }
    },
    async "no walking while asleep"() {
      const { pet } = await make({ position: 100 });
      await pet.sleep();
      equal(await pet.walkTo(400), false);
      equal(pet.state, "sleep");
      equal(pet.position, 100);
    },
    async "repeated jumps do not overlap"() {
      const { pet } = await make();
      const results = await Promise.all(Array.from({ length: 10 }, () => pet.jump()));
      equal(results.filter(Boolean).length, 1);
      equal(pet.state, "idle");
    },
    async "an interrupted action resolves false and cannot end its successor"() {
      const { pet } = await make();
      const shake = pet.shake();
      await sleep(600); // shake would have ended at 750 ms
      const happy = pet.happy();
      equal(await shake, false);
      await sleep(400);
      equal(pet.state, "happy", "the old callback must not end happy");
      equal(await happy, true);
    },
    async "rapid random commands always settle"() {
      const { pet, element } = await make();
      const commands = ["jump", "shake", "happy", "fall", "walk", "sleep", "wake", "stop"];
      const all = [];
      for (let i = 0; i < 300; i++) {
        all.push(pet[commands[(i * 7 + (i >> 3)) % commands.length]]());
        if (i % 25 === 0) await frame();
        equal(element.dataset.state, pet.state);
      }
      pet.wake();
      await sleep(0);
      pet.stop();
      await Promise.all(all);
      await sleep(1700);
      equal(pet.state, "idle");
      equal(element.getAnimations({ subtree: true }).filter((a) => !a.animationName).length, 0, "leftover blends");
    },
    async "interrupting blends instead of snapping"() {
      const { pet, sprite } = await make();
      pet.shake();
      let before;
      do { await frame(); before = matrix(sprite).b; } while (Math.abs(before) < 0.1);
      pet.stop();
      const after = matrix(sprite).b;
      assert(Math.abs(after - before) < 0.03, `pose snapped from ${before} to ${after}`);
      await sleep(250);
      assert(Math.abs(matrix(sprite).b) < 0.02, "blend should end in idle");
    },
    async "invalid input is rejected"() {
      const { pet } = await make();
      throws(() => pet.setState("fly"), "unknown state");
      throws(() => pet.setState("toString"), "inherited name");
      throws(() => pet.setDirection("up"), "unknown direction");
      throws(() => pet.walkTo("3"), "text position");
      throws(() => pet.walkTo(NaN), "NaN position");
      throws(() => pet.setSpeed(-1), "negative speed");
      throws(() => pet.autonomous.start({ idleDelay: 5 }), "bad range");
      throws(() => new PetController(null), "no element");
    },
    async "events report real changes only"() {
      const { pet, stage } = await make();
      const seen = [];
      stage.addEventListener("pet:statechange", (e) => seen.push(`${e.detail.previous}>${e.detail.state}`));
      await pet.shake();
      await pet.stop();
      equal(seen.join(), "idle>shake,shake>idle");
    },
  },

  movement: {
    async "walkTo arrives exactly, at the configured speed"() {
      const { pet } = await make({ speed: 300 });
      const started = performance.now();
      equal(await pet.walkTo(300), true);
      const took = performance.now() - started;
      equal(pet.position, 300);
      equal(pet.direction, "right");
      assert(took > 950 && took < 1700, `300 px at 300 px/s took ${took} ms`);
      const back = pet.walkTo(250);
      equal(pet.direction, "left");
      await back;
      equal(pet.position, 250);
    },
    async "boundaries hold, and visible edges reach them"() {
      const { pet, stage, sprite } = await make({ speed: 2000 });
      const inset = () => {
        const s = stage.getBoundingClientRect();
        const box = sprite.parentElement.getBoundingClientRect();
        const gap = (box.width * (1 - heart.visibleWidth)) / 2;
        return [box.left + gap - s.left, s.right - (box.right - gap)];
      };
      await pet.walkTo(99999);
      equal(pet.position, pet.bounds.max);
      assert(Math.abs(inset()[1]) < 1, `right gap ${inset()[1]}`);
      await pet.walk("left");
      equal(pet.position, 0);
      assert(Math.abs(inset()[0]) < 1, `left gap ${inset()[0]}`);
      equal(await pet.walk("left"), true, "already there");
      equal(pet.direction, "left");
    },
    async "shrinking the container keeps the pet inside, even mid-walk"() {
      const { pet, stage } = await make({ speed: 400, position: 400 });
      const walk = pet.walkTo(500);
      stage.style.width = "300px";
      await walk;
      assert(pet.position <= pet.bounds.max && pet.bounds.max < 230, `${pet.position} of ${pet.bounds.max}`);
    },
    async "walks up and down the floor, within its depth"() {
      const { pet, element } = await make({ pet: puppet, speed: 400 });
      const { maxY } = pet.bounds;
      assert(maxY > 150 && maxY <= 200, `depth ${maxY}`);
      equal(await pet.walkTo(120, 90), true);
      equal([pet.position, pet.positionY].join(), "120,90");
      equal(matrix(element).f, -90);
      equal(await pet.walkTo(60), true);
      equal([pet.position, pet.positionY].join(), "60,90", "keeps its height");
      equal(await pet.walk("up"), true);
      equal(pet.positionY, maxY);
      const nearer = await make({ speed: 400 });
      nearer.stage.append(element);
      equal(await pet.walk("down"), true);
      equal([pet.position, pet.positionY, matrix(element).f].join(), "60,0,0");
      pet.setPosition(10, 9999);
      equal(pet.positionY, maxY);
      const flatFloor = await make({ depth: 0 });
      equal(await flatFloor.pet.walkTo(50, 80), true);
      equal(flatFloor.pet.positionY, 0);
    },
    async "gets smaller further back, standing on the same spot"() {
      const { pet, element, stage } = await make({ pet: puppet, size: 100 });
      const feet = () => stage.getBoundingClientRect().bottom - element.getBoundingClientRect().bottom;
      const size = () => element.getBoundingClientRect().height;
      pet.setPosition(60, 0);
      equal(size(), 100);
      pet.setPosition(60, 100);
      assert(Math.abs(size() - 80) < 0.1, `height ${size()}`);
      assert(Math.abs(feet() - 100) < 1, `feet at ${feet()}`);
      const plain = await make({ size: 100, perspective: 0 });
      plain.pet.setPosition(0, 100);
      equal(plain.element.getBoundingClientRect().height, 100);
    },
    async "an animated picture rests while the pet is paused"() {
      const moving = { ...heart, animated: { src: pets.find((p) => p.id === "brain").src, frames: 2 } };
      const { pet, sprite } = await make({ pet: moving });
      equal(sprite.src, moving.animated.src);
      pet.pause();
      equal(sprite.src, moving.src);
      pet.resume();
      equal(sprite.src, moving.animated.src);
    },
    async "redirecting a walk cancels the first one"() {
      const { pet } = await make({ speed: 400 });
      const first = pet.walkTo(500);
      await sleep(300);
      const second = pet.walkTo(20);
      equal(await first, false);
      equal(await second, true);
      equal(pet.position, 20);
    },
    async "turning never disturbs the running animation"() {
      const { pet, element, sprite, motion } = await make();
      const jump = pet.jump();
      const animation = sprite.getAnimations().find((a) => a.animationName === "pet-jump");
      for (let i = 0; i < 12; i++) {
        pet.setDirection(i % 2 ? "right" : "left");
        await sleep(30);
      }
      equal(sprite.getAnimations().find((a) => a.animationName === "pet-jump"), animation, "same animation object");
      equal(pet.state, "jump");
      pet.setDirection("left");
      equal(await jump, true);
      await sleep(250);
      equal(matrix(motion).a, -1);
      element.dataset.facing = "left";
      await sleep(250);
      equal(matrix(motion).a, 1, "left-facing art is not mirrored");
    },
    async "switching pets quickly keeps the last one"() {
      const { pet, sprite } = await make();
      const [a, b] = pets.filter((p) => p.id === "teddy" || p.id === "brain");
      const results = await Promise.all([pet.setPet(a), pet.setPet(heart), pet.setPet(b)]);
      equal(results.join(), "false,false,true");
      equal(sprite.src, b.src);
      equal(await pet.setPet({ src: "/missing.webp" }).catch(() => "rejected"), "rejected");
      equal(sprite.src, b.src, "a failed switch keeps the old pet");
    },
    async "several pets are independent"() {
      const many = await Promise.all(Array.from({ length: 6 }, (_, i) => make({ pet: flat(pets[i]), speed: 400 })));
      many[0].pet.sleep();
      many[1].pet.jump();
      const walk = many[2].pet.walkTo(200);
      equal(many.map((m) => m.pet.state).join(), "sleep,jump,walk,idle,idle,idle");
      await walk;
      equal(many.map((m) => Math.round(m.pet.position)).join(), "0,0,200,0,0,0");
    },
  },

  rig: {
    async "limbs move separately while the body stays put"() {
      const { pet, element } = await make({ pet: puppet });
      const parts = () => {
        const [legs, arms, body] = layers(element);
        return {
          feet: [...legs.querySelectorAll("image")].map((n) => n.getAttribute("transform")).join(),
          arms: [...arms.children].map((g) => g.firstChild.getAttribute("d")),
          body: body.getCTM().f,
        };
      };
      pet.wave();
      await sleep(500);
      const before = parts();
      await sleep(120);
      const after = parts();
      assert(before.arms[1] !== after.arms[1], "the waving arm moves");
      equal(before.feet, after.feet, "feet while waving");
      assert(Math.abs(before.body - after.body) < 1.5, `body moved ${after.body - before.body}`);
    },
    async "every movement of every puppet ends in idle without errors"() {
      const riggedPets = pets.filter((pet) => pet.rig);
      assert(riggedPets.length >= 22, `${riggedPets.length} puppets`);
      // Every movement on two pets, and one each on the rest.
      const all = ["jump", "fall", "shake", "happy", "wave", "shrug", "dance"];
      await Promise.all(riggedPets.flatMap((entry, i) =>
        (["heart", "bladder", "couch"].includes(entry.id) ? all : [all[i % all.length]]).map(async (state) => {
          const { pet } = await make({ pet: entry, duration: 0.5 });
          if (!pet.can(state)) return equal(await pet[state](), false, `${entry.id} ${state}`);
          equal(await pet[state](), true, state);
          equal(pet.state, "idle", state);
        })));
    },
    async "every puppet stands on the ground, inside its frame"() {
      for (const entry of pets.filter((pet) => pet.rig)) {
        const { pet, element, stage } = await make({ pet: entry, size: 200 });
        const ground = element.getBoundingClientRect().bottom;
        for (const shoe of element.querySelectorAll(".pet-rig-foot")) {
          const gap = ground - shoe.getBoundingClientRect().bottom;
          assert(gap > -5 && gap < 4, `${entry.id}: shoe ${gap} px above ground`);
        }
        assert(pet.bounds.max > 300, `${entry.id}: room to walk ${pet.bounds.max}`);
        const { face, back } = entry.rig.body;
        assert(face.parts["lid-left"] && face.mouths.joy && face.mouths.sad && back, `${entry.id} has every expression and a back`);
        pet.destroy();
        stage.remove();
      }
    },
    async "limbs are optional, and moves that need them are refused"() {
      const abilities = async (id) => {
        const { pet, element } = await make({ pet: pets.find((p) => p.id === id) });
        const parts = layers(element).slice(0, 2).map((g) => g.children.length);
        return [...parts, pet.canEnter("wave"), pet.canEnter("sit"), pet.canEnter("dance")].join();
      };
      equal(await abilities("heart"), "2,2,true,true,true");
      equal(await abilities("bladder"), "2,0,false,true,true");
      equal(await abilities("couch"), "0,0,false,false,true");
    },
    async "sitting is on a seat, which goes away on standing up"() {
      const { pet, element } = await make({ pet: puppet, size: 200 });
      const seat = element.querySelector(".pet-rig-seat");
      const body = layers(element)[2];
      equal(getComputedStyle(seat).visibility, "hidden");
      const standing = body.getBoundingClientRect().bottom;
      await pet.sit();
      await sleep(1000);
      equal(getComputedStyle(seat).visibility, "visible");
      const sitting = body.getBoundingClientRect().bottom;
      const { top, bottom } = seat.getBoundingClientRect();
      assert(sitting > standing + 5, `lowers from ${standing} to ${sitting}`);
      assert(sitting > top && sitting < (top + bottom) / 2, `rests at ${sitting} on a seat from ${top} to ${bottom}`);
      await pet.stop();
      await sleep(800);
      equal(getComputedStyle(seat).visibility, "hidden");
    },
    async "walking feet pass each other, both pointing ahead"() {
      const { pet, element } = await make({ pet: puppet, size: 200, speed: 100 });
      const shoes = [...element.querySelectorAll(".pet-rig-foot")];
      pet.walkTo(300);
      await sleep(600);
      const order = new Set();
      while (pet.state === "walk" && pet.position < 280) {
        await frame();
        const [left, right] = shoes.map((shoe) => shoe.getBoundingClientRect().x);
        order.add(Math.sign(left - right));
      }
      assert(order.has(1) && order.has(-1), `order ${[...order]}`);
    },
    async "turning shows the side and the back, and never mirrors the artwork"() {
      const { pet, element, motion } = await make({ pet: puppet, size: 200 });
      const seen = (src) => [...element.querySelectorAll(".pet-rig image")]
        .filter((node) => node.getAttribute("href").includes(src) && node.getAttribute("display") === "inline");
      const middle = () => { const box = seen("heart-nose")[0].getBoundingClientRect(); return box.x + box.width / 2 - element.getBoundingClientRect().x; };
      pet.setView("side"); // standing freely, it glances around at random
      await sleep(700);
      const right = middle();
      pet.setDirection("left");
      await sleep(600);
      assert(right - middle() > 15, `the nose moves from ${right} to ${middle()}`);
      equal(getComputedStyle(motion).transform, "none");
      assert(seen("heart-bare").length === 1 && seen("heart-back").length === 0, "front");
      pet.setView("back");
      await sleep(700);
      assert(seen("heart-back").length === 1 && seen("heart-bare").length === 0, "back");
      equal(seen("heart-nose").length + seen("heart-lens").length, 0, "no face behind");
      pet.setView("auto");
      await sleep(700);
      equal(seen("heart-lens").length, 2, "both eyes");
      for (const bad of ["top", 200, NaN]) {
        let refused = false;
        try { pet.setView(bad); } catch { refused = true; }
        assert(refused, `refuses ${bad}`);
      }
    },
    async "a chosen view survives a walk and a change of pet"() {
      const { pet, element } = await make({ pet: puppet, size: 200, speed: 400 });
      const showing = (id) => ["bare", "back"].filter((side) =>
        element.querySelector(`.pet-rig image[href*="${id}-${side}"]`).getAttribute("display") === "inline").join();
      pet.setView("back");
      await sleep(700);
      equal(showing("heart"), "back");
      const arrived = pet.walkTo(pet.position + 150);
      await sleep(250);
      equal(showing("heart"), "bare", "walks facing ahead");
      equal(await arrived, true);
      await sleep(700);
      equal(showing("heart"), "back", "after the walk");
      await pet.setPet(pets.find((entry) => entry.id === "avatar"));
      await sleep(700);
      equal(showing("avatar"), "back", "after a change of pet");
      pet.setView("front");
      await sleep(700);
      equal(showing("avatar"), "bare");
    },
    async "every pet can look happy and sad"() {
      for (const entry of pets.filter((p) => p.rig)) {
        const { pet, element, stage } = await make({ pet: entry });
        const shown = () => [...element.querySelectorAll(".pet-rig image[display=inline]")].map((node) => node.getAttribute("href"));
        const { joy, sad } = entry.rig.body.face.mouths;
        await pet.pose({ face: "joy" });
        await sleep(250);
        assert(shown().includes(joy.src) && !shown().includes(sad.src), `${entry.id} smiles`);
        await pet.pose({ face: "sad" });
        await sleep(250);
        assert(shown().includes(sad.src) && !shown().includes(joy.src), `${entry.id} is sad`);
        pet.destroy();
        stage.remove();
      }
    },
    async "a pet without legs hops and never sinks into the ground"() {
      const { pet, element } = await make({ pet: pets.find((p) => p.id === "couch"), size: 200, speed: 150 });
      const body = layers(element)[2];
      pet.walkTo(300);
      const heights = [];
      while (pet.state === "walk") { await frame(); heights.push(new DOMMatrix(getComputedStyle(body).transform).f); }
      assert(Math.min(...heights) < -15, `hops up to ${Math.min(...heights)}`);
      assert(Math.max(...heights) <= 0.1, `sinks to ${Math.max(...heights)}`);
      pet.pose({ body: { tilt: 12 } });
      await sleep(400);
      const raised = -new DOMMatrix(getComputedStyle(body).transform).f;
      assert(raised > 20, `leans on its edge, raised ${raised}`);
      pet.jump();
      while (pet.state === "jump") { await frame(); assert(new DOMMatrix(getComputedStyle(body).transform).f <= 0.1, "sinks while crouching"); }
    },
    async "a planted foot does not slide while walking"() {
      const { pet, element } = await make({ pet: puppet, speed: 100, size: 200 });
      pet.walkTo(400);
      await sleep(400);
      const shoes = [...element.querySelectorAll(".pet-rig-foot")];
      const read = () => shoes.map((shoe) => {
        const { x, bottom } = shoe.getBoundingClientRect();
        return { x, bottom };
      });
      let slid = 0;
      let planted = 0;
      let last = read();
      const ground = element.getBoundingClientRect().bottom;
      for (let i = 0; i < 60; i++) {
        await frame();
        const now = read();
        now.forEach((shoe, side) => {
          if (Math.abs(shoe.bottom - last[side].bottom) < 0.01 && ground - shoe.bottom < 2) {
            planted++;
            slid += shoe.x - last[side].x;
          }
        });
        last = now;
      }
      assert(planted > 30, `planted in ${planted} samples`);
      assert(Math.abs(slid / planted) < 0.35, `slides ${slid / planted} px a frame at 1.7 px a frame`);
    },
    async "pose holds any position and rejects mistakes"() {
      const { pet, element } = await make({ pet: puppet });
      const hand = () => element.querySelector(".pet-rig > g:last-of-type").getCTM();
      const low = hand().f;
      equal(await pet.pose({ rightArm: [150, 178], rightHand: "open" }), true);
      await sleep(500);
      assert(hand().f < low - 40, `hand should rise from ${low}, is at ${hand().f}`);
      equal(pet.state, "pose");
      throws(() => pet.pose({ tail: 1 }), "unknown part");
      throws(() => pet.pose({ leftArm: ["up"] }), "text angle");
      throws(() => pet.play([]), "no frames");
      throws(() => pet.play([{ at: 1 }, { at: 1 }]), "same time twice");
      throws(() => pet.setState("pose"), "pose without a pose");
      equal(pet.state, "pose", "mistakes change nothing");
    },
    async "arms overshoot a little, then settle"() {
      const { pet, element } = await make({ pet: puppet });
      const hand = () => element.querySelector(".pet-rig > g:last-of-type").getCTM().f;
      pet.pose({ rightArm: [90, 90] });
      let highest = Infinity;
      for (const end = performance.now() + 1200; performance.now() < end;) { await frame(); highest = Math.min(highest, hand()); }
      const settled = hand();
      assert(settled - highest > 0.3, `overshoots by ${settled - highest}`);
      await sleep(150);
      assert(Math.abs(hand() - settled) < 1.5, `still moving by ${hand() - settled}`);
    },
    async "the avatar turns its head apart from its body, and its hands end the sleeves"() {
      const { pet, element } = await make({ pet: pets.find((p) => p.id === "avatar"), size: 200 });
      const angle = (node) => { const m = node.getCTM(); return (Math.atan2(m.b, m.a) * 180) / Math.PI; };
      const body = layers(element)[2];
      await pet.pose({ head: 12 });
      await sleep(900);
      assert(Math.abs(angle(body)) < 0.5, `body at ${angle(body)}`);
      assert(Math.abs(angle(body.firstElementChild) - 12) < 0.7, `head at ${angle(body.firstElementChild)}`);
      for (const move of ["wave", "sit", "shrug", "walk", "dance"]) equal(pet.can(move), true, move);
    },
    async "every limb is drawn, in every pose"() {
      for (const entry of pets.filter((p) => p.rig?.arms || p.rig?.legs)) {
        const { pet, element, stage } = await make({ pet: entry });
        for (const pose of [{}, { leftArm: [0, 0], rightArm: [180, 180] }, { leftArm: [90, -90], leftFoot: [0, 60, 0], body: { y: -20 }, legsInFront: true }]) {
          await pet.pose(pose);
          await sleep(60);
          const drawing = element.querySelector(".pet-rig").innerHTML;
          assert(!/NaN|undefined|Infinity/.test(drawing), `${entry.id} has a broken drawing`);
        }
        pet.destroy();
        stage.remove();
      }
    },
    async "play runs keyframes for their length"() {
      const { pet } = await make({ pet: puppet });
      const started = performance.now();
      equal(await pet.play([{ at: 0.2, leftArm: [90, 90] }, { at: 0.6, leftArm: [20, 0], face: "joy" }]), true);
      const took = performance.now() - started;
      assert(took > 560 && took < 800, `took ${took}`);
      equal(pet.state, "idle");
    },
    async "flat pets refuse limb movements"() {
      const { pet } = await make();
      equal(pet.hasRig, false);
      equal(await pet.wave(), false);
      equal(await pet.pose({}), false);
      equal(pet.state, "idle");
    },
    async "switching between puppet and flat pets leaves nothing behind"() {
      const { pet, element } = await make({ pet: puppet });
      const wave = pet.wave();
      await pet.setPet(flat(pets.find((p) => p.id === "teddy")));
      equal(await wave, false);
      equal(element.querySelectorAll("svg").length, 0);
      equal(pet.animation, "pet-idle");
      const jump = pet.jump();
      await pet.setPet(puppet);
      equal(await jump, false);
      equal(element.querySelectorAll("svg").length, 1);
      equal(await pet.shake(), true);
      pet.destroy();
      equal(element.children.length, 0);
    },
    async "pausing freezes the puppet"() {
      const { pet, element } = await make({ pet: puppet });
      pet.dance();
      await sleep(300);
      pet.pause();
      const before = element.querySelector(".pet-rig").innerHTML;
      await sleep(200);
      equal(element.querySelector(".pet-rig").innerHTML === before, true, "frozen");
      pet.resume();
      await sleep(100);
      assert(element.querySelector(".pet-rig").innerHTML !== before, "continues");
    },
  },

  autonomous: {
    async "performs each kind of action"() {
      const none = { idle: 0, look: 0, walk: 0, shake: 0, jump: 0, happy: 0, wave: 0, dance: 0 };
      await Promise.all(["look", "walk", "shake", "jump", "happy", "wave", "dance"].map(async (action) => {
        const { pet, element } = await make({ position: 200, pet: puppet });
        const seen = new Set();
        element.addEventListener("pet:statechange", (e) => seen.add(e.detail.state));
        element.addEventListener("pet:directionchange", () => seen.add("look"));
        pet.autonomous.start({ idleDelay: [20, 40], weights: { ...none, [action]: 1 } });
        await sleep(400);
        assert(seen.has(action), `never did "${action}"; saw ${[...seen]}`);
        for (const other of ["shake", "jump", "happy"]) {
          assert(other === action || !seen.has(other), `did "${other}" at weight 0`);
        }
        pet.destroy();
      }));
    },
    async "falls asleep when inactive, wakes by itself and carries on"() {
      const { pet, element } = await make();
      const seen = [];
      element.addEventListener("pet:statechange", (e) => seen.push(e.detail.state));
      pet.autonomous.start({
        idleDelay: [20, 40], sleepAfter: 300, sleepDuration: [200, 200],
        weights: { idle: 1, look: 0, walk: 0, shake: 0, jump: 0, happy: 0 },
      });
      await sleep(200);
      equal(pet.state, "idle", "not yet inactive for long enough");
      await sleep(1300);
      assert(seen.join().startsWith("sleep,idle,sleep"), seen.join());
    },
    async "manual commands win, even against autonomous sleep and jumps"() {
      for (const [settings, state] of [
        [{ sleepAfter: 0 }, "sleep"],
        [{ sleepAfter: Infinity, weights: { idle: 0, look: 0, walk: 0, shake: 0, happy: 0, jump: 1 } }, "jump"],
      ]) {
        const { pet } = await make({ speed: 900 });
        pet.autonomous.start({ idleDelay: [10, 10], manualHold: 5000, ...settings });
        await sleep(100);
        equal(pet.state, state);
        equal(await pet.walkTo(200), true, `walk over ${state}`);
        equal(pet.position, 200);
        await sleep(300);
        equal(pet.state, "idle", "holds back after a manual command");
      }
    },
    async "a manual sleep is not ended by autonomous mode"() {
      const { pet } = await make();
      pet.autonomous.start({ idleDelay: [5, 5], manualHold: 0, sleepAfter: 0, sleepDuration: [20, 20] });
      pet.sleep();
      await sleep(400);
      equal(pet.state, "sleep");
    },
    async "pause, resume and stop"() {
      const { pet, element } = await make();
      let changes = 0;
      element.addEventListener("pet:statechange", () => changes++);
      const only = { idle: 0, look: 0, walk: 0, shake: 0, jump: 0, happy: 1 };
      pet.autonomous.start({ idleDelay: [50, 50], weights: only });
      pet.autonomous.pause();
      equal(pet.autonomous.status, "paused");
      await sleep(250);
      equal(changes, 0, "changes while paused");
      pet.autonomous.resume();
      await sleep(150);
      equal(pet.state, "happy");
      pet.autonomous.stop();
      await sleep(1700);
      equal(changes, 2, "one action, then nothing");
      equal(pet.autonomous.status, "off");
    },
    async "stopping while it naps wakes the pet"() {
      const { pet } = await make();
      pet.autonomous.start({ idleDelay: [5, 5], sleepAfter: 0 });
      await sleep(80);
      equal(pet.state, "sleep");
      pet.autonomous.stop();
      equal(pet.state, "idle");
    },
  },

  lifecycle: {
    async "a hidden document freezes everything, then continues"() {
      const { pet, sprite } = await make({ speed: 200 });
      const { pet: jumper } = await make();
      const walk = pet.walkTo(300);
      const jump = jumper.jump();
      await sleep(200);
      let hidden = true;
      Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
      document.dispatchEvent(new Event("visibilitychange"));
      const at = pet.position;
      equal(getComputedStyle(sprite).animationPlayState, "paused");
      await sleep(1500);
      equal(pet.position, at, "position while hidden");
      equal(jumper.state, "jump", "jump while hidden");
      hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
      delete document.hidden;
      await frame();
      await frame();
      assert(pet.position - at < 15, "no leap after returning");
      equal(await walk, true);
      equal(await jump, true);
    },
    async "destroy releases listeners, timers and DOM"() {
      const { pet, element, stage } = await make({ autonomous: { idleDelay: [5, 5] } });
      const { add, remove } = { add: document.addEventListener, remove: document.removeEventListener };
      const walk = pet.walkTo(300);
      pet.destroy();
      pet.destroy();
      equal(await walk, false);
      equal(element.children.length, 0);
      equal(element.getAttribute("style") || null, null);
      equal(await pet.jump(), false);
      pet.setDirection("left");
      pet.reset(10);
      await sleep(200);
      equal(element.dataset.state, "idle");
      const again = new PetController(element, { pet: heart });
      await again.ready;
      equal(element.querySelectorAll(".pet-sprite").length, 1);
      again.destroy();
      stage.remove();
      assert(add === document.addEventListener && remove === document.removeEventListener, "document untouched");
    },
    async "existing markup is reused and survives destroy"() {
      const stage = document.createElement("div");
      stage.innerHTML = `<div class="pet" data-state="idle" data-direction="left"><div class="pet-motion">
        <img class="pet-sprite" src="${heart.src}" alt="Heart"></div><div class="pet-effects"></div></div>`;
      document.body.append(stage);
      const pet = new PetController(stage.firstChild);
      equal(pet.direction, "left");
      equal(await pet.shake(), true);
      pet.destroy();
      equal(stage.querySelectorAll(".pet-sprite").length, 1);
    },
    async "actions finish even when the pet is not displayed"() {
      const { pet, element } = await make();
      element.style.display = "none";
      equal(await pet.jump(), true);
      equal(pet.state, "idle");
    },
    async "host page styles do not leak in or out"() {
      const style = document.createElement("style");
      style.textContent = "img { max-width: 20px; height: auto; border: 5px solid red; margin: 9px } div { box-sizing: content-box }";
      document.head.append(style);
      const { sprite, stage } = await make();
      equal(sprite.offsetWidth, 100);
      equal(sprite.offsetHeight, 100);
      const outside = document.createElement("p");
      stage.after(outside);
      equal(getComputedStyle(outside).animationName, "none");
      style.remove();
    },
  },

  reduced: { // run with prefers-reduced-motion: reduce
    async "nothing animates, but commands still work"() {
      const { pet, element, sprite, motion } = await make({ position: 50 });
      equal(pet.prefersReducedMotion, true);
      equal(getComputedStyle(sprite).animationName, "none");
      equal(await pet.walkTo(300), true);
      equal(pet.position, 300);
      const jump = pet.jump();
      equal(pet.state, "jump");
      equal(lift(motion), 0);
      equal(await jump, true);
      equal(pet.state, "idle");
      await pet.sleep();
      equal(getComputedStyle(element, "::after").content, '"Z"');
      equal(getComputedStyle(element, "::after").animationName, "none");
      equal(element.getAnimations({ subtree: true }).length, 0);
    },
    async "a puppet shows one still pose per state"() {
      const { pet, element } = await make({ pet: puppet });
      const drawing = () => element.querySelector(".pet-rig").innerHTML;
      const standing = drawing();
      const wave = pet.wave();
      const waving = drawing();
      assert(waving !== standing, "shows the wave");
      await sleep(200);
      equal(drawing() === waving, true, "without moving");
      equal(await wave, true);
      equal(pet.state, "idle");
    },
    async "autonomous mode only looks around"() {
      const { pet, element } = await make({ position: 200 });
      const seen = new Set();
      element.addEventListener("pet:statechange", (e) => seen.add(e.detail.state));
      pet.autonomous.start({ idleDelay: [2, 5] });
      await sleep(1500);
      equal([...seen].join(), "");
      equal(pet.position, 200);
    },
    async "reducedMotion: never overrides the system"() {
      const { pet } = await make({ reducedMotion: "never" });
      equal(pet.animation, "pet-idle");
    },
  },

  performance: { // run alone, so other groups do not skew it
    async "ten different walking puppets hold the frame rate"() {
      const many = await Promise.all(Array.from({ length: 10 }, (_, i) => make({ pet: pets.filter((pet) => pet.rig)[i], speed: 100 })));
      for (const { pet } of many) pet.walk("right");
      await sleep(300);
      const times = [];
      let last = await frame();
      while (times.length < 180) {
        const now = await frame();
        times.push(now - last);
        last = now;
      }
      times.sort((a, b) => a - b);
      const average = times.reduce((a, b) => a + b) / times.length;
      window.note = `average ${(1000 / average).toFixed(1)} fps, 95th percentile frame ${times[171].toFixed(1)} ms`;
      assert(average < 18.5, window.note);
    },
  },
};

const group = new URLSearchParams(location.search).get("group");
window.results = (async () => {
  const results = [];
  for (const [name, run] of Object.entries(groups[group])) {
    try {
      await run();
      results.push({ name, note: window.note });
    } catch (error) {
      results.push({ name, error: error.message });
    }
    document.body.replaceChildren();
  }
  return results;
})();
