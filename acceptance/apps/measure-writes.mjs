// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Two measurements, not limits: what a drag sends for a patched and for a whole key, and what happens when two peers write at once or one of them dies.
import { spawn } from "node:child_process";
import { hub, open, page, sleep } from "../lib.mjs";

const DRAG_S = 7; // the Agent API answers within 10 s

/** Drags a control of the app's page for DRAG_S with one step a display frame; `begin`, `step(i)` and `finish` are page code. */
async function drag(app, id, { find, begin = "", step, finish = "" }) {
  await app.execute(`const meter = api.hub.controlMeter, record = meter.record;
    globalThis.writes = [];
    meter.record = function (direction, topic, payload) {
      if (direction === "in" && /^(set|patch):${id}$/.test(topic)) globalThis.writes.push([performance.now(), topic]);
      return record.apply(this, arguments);
    };
    globalThis.unwrap = () => { delete meter.record; return globalThis.writes; };`);
  const before = (await app.command("perfSnapshot", undefined, "system")).control.in;
  let steps, writes, after;
  try {
    steps = await page(id, `w.webContents.setBackgroundThrottling(false);
      return await w.webContents.executeJavaScript(${JSON.stringify(`(async () => {
        const frame = () => new Promise(requestAnimationFrame);
        const drawer = document.querySelector(".drawer-button");
        if (drawer?.getAttribute("aria-expanded") === "false") drawer.click();
        let el;
        for (let k = 0; k < 120 && !(el = ${find}); k++) await frame();
        if (!el) throw new Error("the control is not on the page");
        el.scrollIntoView({ block: "center" });
        await new Promise((settled) => setTimeout(settled, 600)); // the drawer slides in
        ${begin}
        let i = 0;
        for (const end = performance.now() + ${DRAG_S * 1000}; performance.now() < end; i++) { await frame(); ${step} }
        ${finish}
        return i;
      })()`)}, true)`);
  } finally {
    await sleep(300);
    after = (await app.command("perfSnapshot", undefined, "system")).control.in;
    writes = await app.execute("return globalThis.unwrap()");
  }
  const topics = {};
  for (const [at, topic] of writes) (topics[topic] ??= []).push(at);
  const [topic, times] = Object.entries(topics).sort(([, a], [, b]) => b.length - a.length)[0] ?? ["none", []];
  const gaps = times.slice(1).map((at, i) => at - times[i]).sort((a, b) => a - b);
  const bytes = (after[topic]?.bytes ?? 0) - (before[topic]?.bytes ?? 0);
  return { topic, steps, messages: times.length, perS: +(times.length / DRAG_S).toFixed(1), medianGapMs: Math.round(gaps[gaps.length >> 1] ?? 0), worstGapMs: Math.round(gaps.at(-1) ?? 0), bytesEach: Math.round(bytes / Math.max(times.length, 1)) };
}

/** A connected accessory; `call` answers each of its messages up to `done` or `error`. */
async function peer(name) {
  const socket = new WebSocket(hub()), waiting = new Map();
  let id = 0;
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data), call = waiting.get(message.id);
    if (message.type === "done" || message.type === "error") { waiting.delete(message.id); call?.(message.type === "done" ? "done" : message.code); }
  });
  await new Promise((done, failed) => { socket.addEventListener("open", done); socket.addEventListener("error", () => failed(new Error("the hub took no peer"))); });
  socket.send(JSON.stringify({ type: "hello", name, kind: "acceptance" }));
  return {
    call: (command, args) => new Promise((done) => { waiting.set(++id, done); setTimeout(() => done("no answer"), 5000); socket.send(JSON.stringify({ type: "invoke", id, command, args })); }),
    close: () => socket.close(),
  };
}

/** Claims `gains.kp` from a process of its own, which prints what the hub answers. */
const CLAIMER = `const socket = new WebSocket(process.argv[1]);
  socket.onopen = () => {
    socket.send(JSON.stringify({ type: "hello", name: "claimer", kind: "acceptance" }));
    socket.send(JSON.stringify({ type: "invoke", id: 1, command: "split-tracking.claim", args: { paths: ["gains.kp"] } }));
  };
  socket.onmessage = ({ data }) => console.log(data);`;

export async function peers({ row, app }) {
  const { state: { gains }, revision: first } = await app.snapshot(), [a, b] = [await peer("peer-a"), await peer("peer-b")];
  const answers = {};
  try {
    for (let k = 0, base = first; k < 50; k++, base = (await app.snapshot()).revision) {
      const pair = await Promise.all([a.call("split-tracking.patch", { set: { "gains.kp": 0.1 + k / 100 }, base }), b.call("split-tracking.patch", { set: { "gains.ki": 0.1 + k / 100 }, base })]);
      answers[pair.join(" + ")] = (answers[pair.join(" + ")] ?? 0) + 1;
    }
  } finally { a.close(); b.close(); }
  row("two peers patch different gains at once, 50 times (measured)", Object.keys(answers).every((pair) => !pair.includes("no answer")), answers);

  const child = spawn(process.execPath, ["-e", CLAIMER, hub()], { stdio: ["ignore", "ignore", "inherit"] });
  try {
    const claimed = await app.until("status.claims", (claims) => claims?.["gains.kp"] !== undefined), by = (await app.snapshot()).status.claims;
    const refusal = await app.patchOnce({ "gains.kp": 1 }).then(() => "taken", ({ message }) => message);
    child.kill("SIGKILL");
    const released = await app.until("status.claims", (claims) => claims?.["gains.kp"] === undefined, 30_000);
    const next = await app.patchOnce({ "gains.kp": gains.kp }).then(() => "taken", ({ message }) => message);
    row("a killed peer's claim ends", claimed !== null && /409/.test(refusal) && released !== null && next === "taken", { claims: by, meanwhile: refusal, endedMs: released, afterwards: next });
  } finally { child.kill("SIGKILL"); }
  await app.patch({ gains });
}

/** Drags the slider `find` to and fro between two shares of its width. */
function slide(find, low, high) {
  const pointer = (type, share) => `el.dispatchEvent(new PointerEvent("${type}", { pointerId: 77, pointerType: "mouse", isPrimary: true, button: 0, buttons: ${type === "pointerup" ? 0 : 1}, bubbles: true, cancelable: true, clientX: box.left + box.width * (${share}), clientY: box.top + box.height / 2 }));`;
  return { find, begin: `const box = el.getBoundingClientRect(); ${pointer("pointerdown", high)}`, step: pointer("pointermove", `${low} + ${high - low} * Math.abs((i % 240) / 120 - 1)`), finish: pointer("pointerup", (low + high) / 2) };
}

export default async function ({ row }) {
  const split = await open("split-tracking"), { gains } = (await split.snapshot()).state;
  const kp = await drag(split, "split-tracking", {
    find: `document.querySelector('input[aria-label="Kp"]')`, begin: "el.focus();",
    step: `el.dispatchEvent(new KeyboardEvent("keydown", { key: i % 200 < 100 ? "ArrowUp" : "ArrowDown", bubbles: true, cancelable: true }));`,
  });
  row("a held arrow key on Kp, a patched key (measured)", kp.messages > 100, kp);
  await split.patch({ gains });
  await peers({ row, app: split });

  const app = await open("mirror-link"), { scan_profiles } = (await app.snapshot()).state;
  await app.output(true);
  await app.patch({ scan_profiles: Object.fromEntries(["L", "R"].map((side) => [side, { ...scan_profiles[side], scan_mode: "ellipse", scan_hz: 50, scan_amp: 0.8 }])) });
  if (await app.command("startScan") !== true) throw new Error(`the scan did not start: ${JSON.stringify((await app.telemetry()).scan_blocked)}`);
  await sleep(1000);
  const amplitude = await drag(app, "mirror-link", slide(`document.querySelector('[role="slider"][aria-label="Scan amplitude"]')`, 0.15, 0.45));
  const { faults, underruns } = await app.motion();
  row("a drag of MirrorLink's amplitude, a whole key (measured)", amplitude.messages > 100, { ...amplitude, faults, underruns });
  await app.command("stopScan");
  await app.patch({ scan_profiles });

  const manual = await open("manual-control"), { verge } = (await manual.snapshot()).state;
  await manual.output(true);
  await manual.command("steer", { mode: "pixel", value: { x: 840, y: 575 } });
  const distance = await drag(manual, "manual-control", slide(`[...document.querySelectorAll('[role="slider"]')].find((s) => /^Verge Distance/.test(s.textContent.trim()))`, 0.3, 0.6));
  row("a drag of Manual Control's Verge, mirrors on (measured)", distance.messages > 100, distance);
  await manual.patch({ verge });
}
