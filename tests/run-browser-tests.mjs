// Browser tests: node tests/run-browser-tests.mjs [group ...]
// Needs Node 22+ and Chrome or Edge (set CHROME to use another path). No packages.
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const wanted = process.argv.slice(2);
const parallel = ["states", "machine", "movement", "rig", "autonomous", "lifecycle", "reduced", "sandbox"];
const chrome = [
  process.env.CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].find((path) => path && existsSync(path));
if (!chrome) throw new Error("Chrome or Edge not found; set the CHROME environment variable to its path");

const work = await mkdtemp(join(tmpdir(), "pet-tests-"));
// "/alone" holds only dist/ and the tests: proof that dist needs nothing else.
await cp(join(root, "dist"), join(work, "site", "dist"), { recursive: true });
await cp(join(root, "tests", "browser-tests.js"), join(work, "site", "browser-tests.js"));

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".webp": "image/webp" };
const page = `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<link rel="stylesheet" href="/dist/pet-animations.css"><body><script type="module" src="/browser-tests.js"></script>`;
function serve(folder) {
  const server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url, "http://x").pathname));
    try {
      const body = path === normalize("/test.html") ? page
        : await readFile(join(folder, path.endsWith("\\") || path.endsWith("/") ? `${path}index.html` : path));
      const type = types[extname(path)] ?? "text/html";
      response.writeHead(200, { "content-type": type }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}
const alone = await serve(join(work, "site"));
const workshop = await serve(root);
const origin = (server) => `http://127.0.0.1:${server.address().port}`;

const browser = spawn(chrome, [
  "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${join(work, "profile")}`,
  "--no-first-run", "--disable-extensions", "--window-size=1280,900", "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
const endpoint = await new Promise((resolve, reject) => {
  let log = "";
  browser.stderr.on("data", (chunk) => {
    log += chunk;
    const match = log.match(/ws:\/\/\S+/);
    if (match) resolve(match[0]);
  });
  browser.on("exit", () => reject(new Error(`the browser did not start:\n${log}`)));
});

const socket = new WebSocket(endpoint);
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
let nextId = 0;
const pending = new Map();
const listeners = new Map();
socket.onmessage = ({ data }) => {
  const reply = JSON.parse(data);
  if (reply.id) {
    const { resolve, reject } = pending.get(reply.id);
    pending.delete(reply.id);
    if (reply.error) reject(new Error(reply.error.message));
    else resolve(reply.result);
  } else listeners.get(reply.sessionId)?.(reply);
};
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  pending.set(++nextId, { resolve, reject });
  socket.send(JSON.stringify({ id: nextId, method, params, sessionId }));
});

/** Drives the real sandbox by clicking it. */
const sandboxTest = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (s) => document.querySelector(s);
  const debug = (name) => $('[data-debug="' + name + '"]').textContent;
  const results = [];
  const test = async (name, run) => {
    try { await run(); results.push({ name }); } catch (e) { results.push({ name, error: e.message }); }
  };
  const is = (actual, expected, text) => { if (actual !== expected) throw new Error(text + ": expected " + expected + ", got " + actual); };
  while (!$('#pets [aria-pressed="true"]')) await sleep(50);
  const click = async (action) => { $('[data-action="' + action + '"]').click(); await sleep(150); };

  await test("thumbnails come from the manifest", async () => {
    const { pets } = await (await fetch("../dist/pets.json")).json();
    is($("#pets").children.length, pets.length, "thumbnails");
  });
  await test("every action button drives the debug panel", async () => {
    for (const [action, state] of [["walk-left", "walk"], ["walk-right", "walk"], ["idle", "idle"], ["jump", "jump"],
      ["shake", "shake"], ["happy", "happy"], ["fall", "fall"],
      ["wave", "wave"], ["shrug", "shrug"], ["dance", "dance"], ["sit", "sit"], ["sleep", "sleep"]]) {
      await click("reset");
      await click(action);
      is(debug("state"), state, action);
      is(debug("animation"), "rig-" + state, action);
    }
    is(debug("asset"), "heart-sleep.webp", "asset asleep");
    await click("jump");
    is(debug("state"), "sleep", "jump while asleep");
    if (!$("#message").textContent) throw new Error("no explanation for the refused jump");
    await click("wake");
    is(debug("state"), "idle", "wake");
  });
  await test("the pose editor moves limbs and explains flat pets", async () => {
    const slider = $("#pose-controls input");
    slider.value = 150; slider.dispatchEvent(new Event("input")); await sleep(150);
    is(debug("state"), "pose", "state");
    $("#pose-reset").click(); await sleep(150);
    is(debug("state"), "idle", "after standing normally");
  });
  await test("switching pets does not reload the page", async () => {
    window.marker = 1;
    for (const button of $("#pets").children) { button.click(); await sleep(60); }
    await sleep(200);
    is(window.marker, 1, "marker");
    is(debug("asset"), "whiteboard.webp", "asset");
    is($('[data-action="wave"]').disabled, true, "wave without arms");
    is($('[data-action="jump"]').disabled, false, "jump without legs");
    is($('#pets [aria-pressed="true"]'), $("#pets").lastElementChild, "selection");
  });
  await test("sliders and backgrounds apply live", async () => {
    const slider = $("#size");
    slider.value = 100; slider.dispatchEvent(new Event("input"));
    is($("#pet").offsetWidth, 100, "size");
    $("#defaults").click();
    is($("#pet").offsetWidth, 200, "restored size");
    for (const button of document.querySelectorAll(".backgrounds button")) {
      button.click();
      is($("#scene").dataset.background, button.dataset.background, "background");
    }
  });
  await test("autonomous controls", async () => {
    $("#auto").click(); await sleep(150);
    is(debug("autonomous"), "running", "on");
    $("#auto-pause").click(); await sleep(150);
    is(debug("autonomous"), "paused", "paused");
    $("#auto").click(); await sleep(150);
    is(debug("autonomous"), "off", "off");
  });
  await test("no sideways scrolling", async () => {
    is(document.documentElement.scrollWidth <= innerWidth, true, "fits");
  });
  return results;
})()`;

// The load event does not wait for a module that uses top-level await.
const waitForResults = `(async () => {
  for (let i = 0; i < 100 && !window.results; i++) await new Promise((r) => setTimeout(r, 100));
  return window.results ?? "the test module did not load";
})()`;

async function runGroup(group) {
  // Own window per group, so none is throttled as a background tab.
  const { browserContextId } = await send("Target.createBrowserContext");
  const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId, newWindow: true });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const problems = [];
  let loaded;
  const load = new Promise((resolve) => { loaded = resolve; });
  listeners.set(sessionId, ({ method, params }) => {
    if (method === "Runtime.exceptionThrown") problems.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    if (method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(params.type)) {
      problems.push(params.args.map((arg) => arg.value ?? arg.description).join(" "));
    }
    if (method === "Log.entryAdded" && params.entry.level === "error" && !params.entry.url?.endsWith("/missing.webp")) {
      problems.push(`${params.entry.text} ${params.entry.url ?? ""}`);
    }
    if (method === "Page.loadEventFired") loaded();
  });
  for (const domain of ["Runtime", "Log", "Page"]) await send(`${domain}.enable`, {}, sessionId);
  await send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: group === "reduced" ? "reduce" : "no-preference" }],
  }, sessionId);
  const url = group === "sandbox" ? `${origin(workshop)}/sandbox/` : `${origin(alone)}/test.html?group=${group}`;
  await send("Page.navigate", { url }, sessionId);
  await load;
  const { result, exceptionDetails } = await send("Runtime.evaluate", {
    expression: group === "sandbox" ? sandboxTest : waitForResults,
    awaitPromise: true, returnByValue: true,
  }, sessionId);
  await send("Target.closeTarget", { targetId });
  const results = Array.isArray(result.value) ? result.value
    : [{ name: "loads", error: exceptionDetails?.exception?.description ?? String(result.value) }];
  results.push({ name: "console stays clean", error: problems.length ? problems.join("; ") : undefined });
  return { group, results };
}

let failed = 0;
function report({ group, results }) {
  console.log(`\n${group}`);
  for (const { name, error, note } of results) {
    if (error) failed++;
    console.log(`  ${error ? "FAIL" : "ok  "} ${name}${note ? ` (${note})` : ""}${error ? `\n       ${error}` : ""}`);
  }
}

try {
  const chosen = parallel.filter((group) => !wanted.length || wanted.includes(group));
  (await Promise.all(chosen.map(runGroup))).forEach(report);
  if (!wanted.length || wanted.includes("performance")) report(await runGroup("performance"));
} finally {
  await send("Browser.close").catch(() => {});
  alone.close();
  workshop.close();
  await new Promise((resolve) => (browser.exitCode === null ? browser.once("exit", resolve) : resolve()));
  await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
}
console.log(failed ? `\n${failed} failed` : "\nAll passed");
process.exit(failed ? 1 : 0);
