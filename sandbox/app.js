import { PetController, STATES, loadPets } from "../dist/pet-controller.js";

const $ = (selector) => document.querySelector(selector);
const element = $("#pet");
const scene = $("#scene");
const message = $("#message");
const sliders = ["size", "speed", "intensity", "duration"].map((id) => $(`#${id}`));

const say = (text) => { message.textContent = text; };

function press(buttons, active) {
  for (const button of buttons) button.setAttribute("aria-pressed", String(button === active));
}

const pet = new PetController(element, { depth: 130, autonomous: false });
pet.autonomous.configure({ walkHeight: [0, 60] });
const center = () => (pet.bounds.min + pet.bounds.max) / 2;

// ---- Actions ----------------------------------------------------------------

const actions = {
  "walk-left": ["walk", () => pet.walk("left")],
  "walk-right": ["walk", () => pet.walk("right")],
  "walk-up": ["walk", () => pet.walk("up")],
  "walk-down": ["walk", () => pet.walk("down")],
  idle: ["idle", () => pet.stop()],
  jump: ["jump", () => pet.jump()],
  shake: ["shake", () => pet.shake()],
  happy: ["happy", () => pet.happy()],
  fall: ["fall", () => pet.fall()],
  wave: ["wave", () => pet.wave()],
  shrug: ["shrug", () => pet.shrug()],
  dance: ["dance", () => pet.dance()],
  sit: ["sit", () => pet.sit()],
  sleep: ["sleep", () => pet.sleep()],
  wake: [null, () => pet.wake()],
  reset: [null, () => pet.reset(center(), 0)],
};

document.querySelector(".panel").addEventListener("click", (event) => {
  const name = event.target.closest("[data-action]")?.dataset.action;
  if (!name) return;
  const [state, run] = actions[name];
  if (name === "wake" && pet.state !== "sleep") say("Already awake.");
  else if (name === "idle" && pet.state === "sleep") say("Asleep: use Wake up.");
  else if (state && !pet.canEnter(state)) {
    say(pet.state === "sleep" ? `Asleep: wake the pet before "${state}".`
      : `"${state}" was ignored while "${pet.state}" is playing.`);
  } else say("");
  run();
});

const views = [...document.querySelectorAll("[data-view]")];
function view(name) {
  pet.setView(name);
  press(views, views.find((button) => button.dataset.view === name));
}
for (const button of views) button.addEventListener("click", () => view(button.dataset.view));
view("auto");

// ---- Pose editor ----------------------------------------------------------------

const arm = (side, label) => [
  [`${label} upper arm`, -40, 180, 34, `${side}Arm`, 0],
  [`${label} forearm`, -60, 200, 4, `${side}Arm`, 1],
  [`${label} wrist`, -60, 60, 0, `${side}Arm`, 2],
  [`${label} arm forwards`, -60, 90, 0, `${side}Arm`, 3],
];
const foot = (side, label) => [
  [`${label} foot sideways`, -16, 16, 0, `${side}Foot`, 0],
  [`${label} foot height`, 0, 20, 0, `${side}Foot`, 1],
  [`${label} foot turn`, -40, 40, 0, `${side}Foot`, 2],
];
const poseSliders = [
  ...arm("left", "Left"), ...arm("right", "Right"), ...foot("left", "Left"), ...foot("right", "Right"),
  ["Turn (0 front, 180 back)", -180, 180, 14, "view"],
  ["Look aside", -45, 45, 0, "look"],
  ["Head tilt", -25, 25, 0, "head"],
  ["Body tilt", -25, 25, 0, "body", "tilt"],
  ["Body height", -25, 10, 0, "body", "y"],
].map(([label, low, high, value, part, key]) => {
  const row = document.createElement("label");
  row.className = "slider";
  const input = Object.assign(document.createElement("input"), { type: "range", min: low, max: high });
  input.defaultValue = value;
  const output = document.createElement("output");
  output.textContent = value;
  row.append(Object.assign(document.createElement("span"), { textContent: label }), output, input);
  input.addEventListener("input", showPose);
  return { row, input, output, part, key };
});
const poseChoices = [
  ["Left hand", "leftHand", ["fist", "open", "palm"]],
  ["Right hand", "rightHand", ["fist", "open", "palm"]],
  ["Face", "face", ["neutral", "joy", "sad", "closed"]],
].map(([label, part, names]) => {
  const row = document.createElement("label");
  row.className = "choice";
  const select = document.createElement("select");
  select.append(...names.map((name) => new Option(name)));
  select.addEventListener("change", showPose);
  row.append(label, select);
  return { row, select, part };
});
$("#pose-controls").append(...poseChoices.map((c) => c.row), ...poseSliders.map((s) => s.row));

function readEditor() {
  const pose = { body: {}, leftArm: [], rightArm: [], leftFoot: [], rightFoot: [] };
  for (const { input, part, key } of poseSliders) {
    if (key === undefined) pose[part] = input.valueAsNumber;
    else pose[part][key] = input.valueAsNumber;
  }
  for (const { select, part } of poseChoices) pose[part] = select.value;
  return pose;
}
function showPose() {
  for (const { input, output } of poseSliders) output.textContent = input.value;
  if (!pet.canEnter("pose")) say(pet.state === "sleep" ? "Asleep: wake the pet first." : `Wait until "${pet.state}" is over.`);
  else {
    say("");
    view("auto"); // the pose has its own
    pet.pose(readEditor());
  }
}
$("#pose-reset").addEventListener("click", () => {
  for (const { input } of poseSliders) input.value = input.defaultValue;
  for (const { select } of poseChoices) select.selectedIndex = 0;
  for (const { input, output } of poseSliders) output.textContent = input.value;
  if (pet.state === "pose") pet.stop();
});
$("#pose-copy").addEventListener("click", async () => {
  const code = `pet.pose(${JSON.stringify(readEditor())});`;
  try {
    await navigator.clipboard.writeText(code);
    say("Pose code copied.");
  } catch {
    say(code);
  }
});

function showAbilities() {
  for (const button of document.querySelectorAll("[data-action]")) {
    if (STATES.includes(button.dataset.action)) button.disabled = !pet.can(button.dataset.action);
  }
  const rig = pet.pet.rig;
  const has = (part) => Boolean(rig) && (/Arm|Hand/.test(part) ? rig.arms : /Foot/.test(part) ? rig.legs : part === "head" ? rig.body.neck : true);
  for (const { row, part } of [...poseSliders, ...poseChoices]) row.hidden = !has(part);
  for (const button of views) button.disabled = !rig;
  $("#poser-hint").textContent = rig
    ? "Move a slider and the pet takes that position."
    : "This is one flat picture, so it cannot be posed.";
}
element.addEventListener("pet:petchange", showAbilities);

// ---- Autonomous mode ----------------------------------------------------------

const auto = $("#auto");
const autoPause = $("#auto-pause");
const drowsy = $("#drowsy");

function showAutonomous() {
  autoPause.disabled = !auto.checked;
  autoPause.textContent = pet.autonomous.status === "paused" ? "Resume" : "Pause";
}
auto.addEventListener("change", () => {
  if (auto.checked) pet.autonomous.start();
  else pet.autonomous.stop();
  showAutonomous();
});
autoPause.addEventListener("click", () => {
  if (pet.autonomous.status === "paused") pet.autonomous.resume();
  else pet.autonomous.pause();
  showAutonomous();
});
drowsy.addEventListener("change", () => {
  pet.autonomous.configure({ sleepAfter: drowsy.checked ? 6000 : 45000 });
});

// ---- Settings -----------------------------------------------------------------

const apply = {
  size: (value) => pet.setSize(value),
  speed: (value) => pet.setSpeed(value),
  intensity: (value) => pet.setIntensity(value),
  duration: (value) => pet.setDuration(value),
};
function applySlider(slider) {
  apply[slider.id](slider.valueAsNumber);
  slider.parentElement.querySelector("output").textContent = slider.value + slider.dataset.unit;
}
for (const slider of sliders) {
  slider.addEventListener("input", () => applySlider(slider));
  applySlider(slider);
}
$("#defaults").addEventListener("click", () => {
  for (const slider of sliders) {
    slider.value = slider.defaultValue;
    applySlider(slider);
  }
});

const backgrounds = [...document.querySelectorAll(".backgrounds button")];
for (const button of backgrounds) {
  button.addEventListener("click", () => {
    scene.dataset.background = button.dataset.background;
    press(backgrounds, button);
  });
}
press(backgrounds, backgrounds.find((b) => b.dataset.background === scene.dataset.background));

// ---- Debug panel ----------------------------------------------------------------

const fields = Object.fromEntries([...document.querySelectorAll("[data-debug]")].map((n) => [n.dataset.debug, n]));

function updateDebug() {
  if (document.hidden) return;
  const asset = pet.pet && (pet.pet.variants[pet.state] ?? pet.pet);
  const values = {
    state: pet.state,
    direction: pet.direction,
    position: `${Math.round(pet.position)} of ${Math.round(pet.bounds.max)} px, ${Math.round(pet.positionY)} px back`,
    animation: pet.animation,
    autonomous: pet.autonomous.status,
    asset: asset ? asset.src.split("/").pop() : "none",
    dimensions: asset ? `${asset.width} × ${asset.height} px` : "none",
    bytes: asset ? `${(asset.bytes / 1024).toFixed(1)} KB` : "none",
  };
  for (const [name, value] of Object.entries(values)) {
    if (fields[name].textContent !== value) fields[name].textContent = value;
  }
}
setInterval(updateDebug, 100);

// ---- Pets -----------------------------------------------------------------------

async function choose(entry, button) {
  try {
    if (await pet.setPet(entry)) press($("#pets").children, button);
  } catch (error) {
    say(`${error.message}. Run the image pipeline again.`);
  }
}

try {
  const pets = await loadPets("../dist/pets.json");
  if (!pets.length) throw new Error("the manifest is empty");
  const buttons = pets.map((entry) => {
    const button = document.createElement("button");
    button.type = "button";
    const image = new Image(52, 52);
    image.src = entry.src;
    image.alt = "";
    image.loading = "lazy";
    button.append(image, entry.name);
    button.addEventListener("click", () => choose(entry, button));
    return button;
  });
  $("#pets").append(...buttons);
  const first = Math.max(0, pets.findIndex((entry) => entry.id === "heart"));
  await choose(pets[first], buttons[first]);
  pet.reset(center());
} catch (error) {
  say(`No pets loaded: ${error.message}. Add images to raw/ and run scripts/process_pets.py.`);
}

window.pet = pet; // for experiments in the browser console
