// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Multi-Fovea tours fixed objects and a ring, takes an edit, and moves nothing while the output is off.
import { open, seconds, sleep } from "../lib.mjs";

const target = (id, x, y, program = { kind: "object", exposureUs: 2000 }) =>
  ({ id, label: id, enabled: true, eyes: "stereo", distanceMm: null, location: { kind: "fixed", angle: { x, y } }, program });
const RING = { kind: "ring", profile: { scan_mode: "ellipse", scan_hz: 50, scan_phase: 0, scan_axis_deg: 0, scan_amp: 0.5, scan_ratio: 1, scan_invert: false, scan_window: [0, 1] } };

export default async function ({ row, eye }) {
  const app = await open("multi-fovea"), rolling = async () => (await app.telemetry()).rolling;
  const start = async (targets) => { const reply = await app.command("startRolling", { targets }).catch((error) => ({ ok: false, error: error.message })); await sleep(2000); return reply; };
  /** Visits, bad exposures and faults over `s` seconds, and whether every target was exposed. */
  const tour = async (s, targets) => {
    const from = await rolling(), motion = await app.motion(), status = new Map(), seen = new Set();
    let to;
    await seconds(s, async () => { to = await rolling(); for (const { id, record } of to.exposures) { seen.add(id); status.set(`${id} ${JSON.stringify(record.id)}`, record.status); } });
    const now = await app.motion(), bad = [...status.values()].filter((value) => value !== "Ok").length;
    const detail = { visits: to.visits - from.visits, exposures: status.size, bad, underruns: now.underruns - motion.underruns, faults: now.faults - motion.faults, fault: to.fault };
    return { ok: detail.visits > s * 5 && targets.every(({ id }) => seen.has(id)) && !bad && !detail.underruns && !detail.faults && !to.fault, detail };
  };
  await app.output(true);
  await app.until("telemetry.rolling.phase", (phase) => phase === "running", 3000); // the window tours its own target first
  await app.command("stopRolling");
  await sleep(500);
  const two = [target("a", 0.03, 0.02), target("b", -0.03, 0.02)], three = [...two, target("ring", 0, 0.012, RING)];
  const first = await start(two);
  row("tour of two objects starts", first.ok === true, first);
  const objects = await tour(10, two);
  row("10 s of two objects", objects.ok, objects.detail);
  await app.command("stopRolling");
  await sleep(500);
  const second = await start(three);
  row("tour with a ring starts", second.ok === true, second);
  const ring = await tour(10, three);
  row("10 s of two objects and a ring", ring.ok, ring.detail);
  await eye("multi-fovea", "multi-fovea-tour");
  const moved = structuredClone(three);
  moved[1].location.angle.x = -0.04;
  await app.command("updateRolling", { targets: moved });
  const edited = await tour(3, moved);
  row("a target moved while touring", edited.ok, edited.detail);
  await app.output(false);
  await sleep(600);
  const refused = await start(three);
  row("Start is refused while the output is off", refused.ok !== true, refused);
}
