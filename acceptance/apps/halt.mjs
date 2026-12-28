// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// After the output was off, an eye stands until a command names it: in each app that steers, and through what an app sends by itself.
import { apart, has, liveObjects, open, sleep } from "../lib.mjs";

const STILL_V = 0.05, STRIP = { x: 840, y: 575 };
const L = [0, 1], R = [2, 3], of = (volts, eye) => eye.map((i) => volts[i]);
const shown = (volts) => volts.map((v) => +v.toFixed(2)).join(", ");
const APPS = {
  "manual-control": [(app) => app.command("steer", { mode: "pixel", value: STRIP }), (app, eye, volt) => app.command("splitEye", { side: eye.toLowerCase(), volt })],
  "split-tracking": [(app) => Promise.all(["L", "R"].map((eye) => app.command("steerEye", { eye, volt: { x: 20, y: 12 } }))), (app, eye, volt) => app.command("steerEye", { eye, volt })],
  "mirror-link": [(app) => app.command("steer", STRIP), (app, side, pos) => app.command("steerEye", { side, pos })],
};

/** A standing eye refuses a scan since this commit of step6/halt-once. */
const GUARD = "ac213c29";
/** Makes the foveas answer as cameras without TriggerWidth do, so that an edit of the pulse arms them, and keeps the motion stream. */
const TIMED = `const cameras = await (async () => { ${liveObjects("Aravis.Camera")} return found; })(), streams = await (async () => { ${liveObjects("Motion.Motion")} return found; })();
  const { serials } = api.session("mirror-link").agentSnapshot().state;
  const undo = [], timed = {};
  globalThis.haltRow = { timed, undo: () => { for (const each of undo) each(); delete globalThis.haltRow; } };
  for (const side of ["L", "R"]) {
    const own = cameras.filter((each) => { try { return each.serial === serials[side]; } catch { return false; } });
    if (!own.length) throw new Error("no camera " + side);
    for (const camera of own) {
      const set = camera.setExposureMode;
      Object.defineProperty(camera, "setExposureMode", { configurable: true, value: (mode) => { if (mode !== "TriggerWidth") return set.call(camera, mode); timed[side]?.(); return false; } });
      undo.push(() => { delete camera.setExposureMode; });
    }
  }
  globalThis.haltRow.stream = streams.find((motion) => { try { return motion.poseAt(process.hrtime.bigint()); } catch { return false; } });
  if (!globalThis.haltRow.stream) throw new Error("no motion stream");`;
/** The farthest the right eye's command was from where it stood, over 2.5 s, and what its lane plays. */
const RIGHT = `const { stream } = globalThis.haltRow, at = () => stream.poseAt(process.hrtime.bigint())?.right?.volts, from = at(); let most = 0;
  for (const t0 = performance.now(); performance.now() - t0 < 2500; await new Promise((next) => setTimeout(next, 2))) { const now = at(); if (from && now) most = Math.max(most, Math.abs(now.x - from.x), Math.abs(now.y - from.y)); }
  const { state, program } = stream.probe().lanes[1]; // an idle lane still names its last program
  return { from, movedV: most, plays: state === "idle" ? "nothing" : program.kind };`;

export default async function ({ row, skip, known }) {
  const halt = async (app) => { await app.output(false); await sleep(500); await app.output(true); await sleep(500); return app.volts(); };
  for (const [id, [steer, one]] of Object.entries(APPS)) {
    const app = await open(id);
    await app.output(true);
    for (const [first, second, moves, stands] of [["L", "R", L, R], ["R", "L", R, L]]) {
      await steer(app);
      await sleep(1000);
      const rest = await halt(app), volt = (eye) => ({ x: of(rest, eye)[0] + 20, y: of(rest, eye)[1] + 8 });
      const idle = await app.moved(rest, () => sleep(1000));
      let other = 0;
      await app.moved(rest, async () => {
        await one(app, first, volt(moves));
        for (let k = 0; k < 40; k++) { other = Math.max(other, apart(of(await app.volts(), stands), of(rest, stands))); await sleep(20); }
      });
      const named = await app.volts();
      row(`${id}: after a halt nothing moves by itself, and ${first} alone moves when named`, idle < STILL_V && other < STILL_V && Math.abs(of(named, moves)[0] - of(rest, moves)[0]) > 15, { rest: shown(rest), after: shown(named), idleV: idle, otherV: +other.toFixed(3) });
      await one(app, second, volt(stands));
      await sleep(800);
      const both = await app.volts();
      row(`${id}: ${second} moves once it is named too`, Math.abs(of(both, stands)[0] - of(rest, stands)[0]) > 15, shown(both));
    }
  }
  await scans({ row, skip, known, halt });

  const scope = await open("disparity-scope");
  await scope.patch({ "tuning.timeout": 0 });
  await scope.output(true);
  await scope.patch({ target: STRIP });
  await scope.until("telemetry.vergence_lock", (lock) => lock === "locked", 6000);
  const rest = await halt(scope), idle = await scope.moved(rest, () => sleep(3000)); // its pairs go on, and each one sends
  row("disparity-scope: the loop's own aim after a halt wakes nothing", idle < STILL_V, { rest: shown(rest), movedV: idle, status: (await scope.telemetry()).status });
  for (const phase of ["down", "up"]) await scope.command("pointer", { p: { x: 600, y: 480 }, buttons: phase === "up" ? 0 : 1, phase });
  await sleep(1000);
  const steered = await scope.volts();
  row("disparity-scope: a click wakes both", apart(of(steered, L), of(rest, L)) > 1 && apart(of(steered, R), of(rest, R)) > 1, shown(steered));
}

/** MirrorLink's scan and calibration against an eye that stands. */
async function scans({ row, skip, known, halt }) {
  const app = await open("mirror-link"), { scan_profiles } = (await app.snapshot()).state;
  const scan = (scan_hz) => app.patch({ scan_profiles: Object.fromEntries(["L", "R"].map((side) => [side, { ...scan_profiles[side], scan_mode: "ellipse", scan_hz, scan_amp: 1 }])) });
  const start = async () => await app.command("startScan") === true && await app.until("telemetry.perf.motion.running", Boolean) !== null;
  const trimL = async () => { const [x, y] = await app.volts(); await app.command("steerEye", { side: "L", pos: { x: x + 10, y: y + 4 } }); };
  try {
    await app.output(true);
    await app.command("steer", STRIP);
    await scan(50);
    await sleep(1000);

    await app.execute(TIMED);
    try {
      if (!await start()) throw new Error(`the scan did not start: ${JSON.stringify((await app.telemetry()).scan_blocked)}`);
      await sleep(1500);
      const modes = Object.values((await app.telemetry()).scan_eyes).map((eye) => eye?.exposure_mode), what = "mirror-link: output off while a pulse edit arms the left camera, on again, L trimmed: R neither moves nor scans";
      if (modes.some((mode) => mode !== "Timed")) skip(what, `the foveas expose ${modes.join(" and ")}, and only a Timed one is armed for an edit`);
      else {
        await app.execute(`const { timed } = globalThis.haltRow; globalThis.haltRow.hit = false;
          timed.L = () => { delete timed.L; globalThis.haltRow.hit = true; void api.session("controller").agentCommand("disable"); };`);
        await scan(42);
        await app.until("telemetry.enabled", (on) => on === false, 3000, "controller");
        await sleep(500);
        const hit = await app.execute("return globalThis.haltRow.hit");
        await app.output(true);
        await sleep(300);
        const before = await app.volts(), right = app.execute(RIGHT);
        await sleep(200);
        await trimL();
        const seen = await right, leftV = +apart(of(await app.volts(), L), of(before, L)).toFixed(2);
        const ok = hit && leftV > 5 && !!seen.from && seen.movedV < STILL_V && seen.plays !== "scan", detail = { offWhileArming: hit, leftV, right: seen };
        // Only a right eye that moved or scans is the known hole.
        if (ok || !hit || has(GUARD) || leftV <= 5) row(what, ok, detail); else known(what, ok, detail, "known on heads before halt-once");
      }
    } finally {
      await app.output(false);
      await app.command("stopScan");
      await app.execute("globalThis.haltRow?.undo()");
    }

    await app.output(true);
    await app.command("steer", STRIP);
    await scan(50);
    await sleep(1000);
    await app.output(false);
    await sleep(300);
    await app.command("disconnect", undefined, "controller");
    await app.command("connect", undefined, "controller");
    const back = await app.until("telemetry.connected", Boolean, 8000, "controller");
    await app.output(true);
    const rest = await app.volts();
    await trimL(); // its link is new, so its calibration loads again while R stands
    let rightV = 0;
    for (const t0 = performance.now(); performance.now() - t0 < 3000; await sleep(10)) rightV = Math.max(rightV, apart(of(await app.volts(), R), of(rest, R)));
    const leftV = apart(of(await app.volts(), L), of(rest, L)), { calibrationId } = await app.motion() ?? {};
    row("mirror-link: the calibration loads again while R stands: R stays", back !== null && !!calibrationId && leftV > 5 && rightV < STILL_V, { leftV: +leftV.toFixed(2), rightV: +rightV.toFixed(3), calibrationId });

    await app.command("steer", STRIP);
    await halt(app);
    const started = await start(); // its counts begin at 0
    await sleep(2500);
    const { perf, scan_blocked } = await app.telemetry(), exposures = perf.motion.exposures.ok;
    row("mirror-link: Start after a halt starts the scan", started && perf.motion.running && exposures > 100, { exposures, scan_blocked });
  } finally {
    await app.command("stopScan");
    await app.output(false);
    await app.patch({ scan_profiles });
  }
}
