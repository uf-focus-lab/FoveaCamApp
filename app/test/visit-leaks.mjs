// A leak detector: opens, uses and ends apps, each in a process of its own, and says what each
// leaves behind before that process ends. No hardware.
//   node test/visit-leaks.mjs [<app>,<app>...]      from app/; every app without a list
//   BRIEF=1 measures nothing (acceptance/apps/every-app-opens.mjs); NO_CONTROLLER=1 only opens
//   FOUND=armed  every open finds the foveas as a killed scan left them; FOUND=stuck: and they stay so;
//   FOUND=refusing: only the right one, and it stays so; FOUND=held: another program holds the right one
//   JOBS=<n>  processes at a time, 3
// spec: docs/spec/orchestration/sessions.md#visit

import { build } from "esbuild";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { generateAgentContracts } from "../scripts/generate-agent-contracts.mjs";

const app = resolve(import.meta.dirname, ".."), dir = join(app, "node_modules/.cache/visit-leaks");
/** Calibrate Dynamics opens no camera before its rig checks are done. */
const APPS = ["single-capture", "manage-cameras", "manual-control", "mirror-link", "multi-fovea", "disparity-scope", "split-tracking",
  "calibrate-intrinsic", "calibrate-drift", ...(process.env.BRIEF ? [] : ["calibrate-dynamics"]), "calibrate-distortion", "calibrate-extrinsic", "calibrate-rig"];
const [chosen] = process.argv.slice(2), waiting = chosen ? chosen.split(",") : APPS;
const read = (path) => JSON.parse(readFileSync(join(app, path), "utf8"));
const external = Object.keys({ ...read("../package.json").dependencies, ...read("package.json").dependencies }).flatMap((id) => [id, `${id}/*`]);
const alias = { "@": "src", "@lib": "lib", "@src": "src", "@modules": "modules", "@orchestrator": "orchestrator" };

const { orchestrator, "capture-worker": capture, "vision-worker": vision, "calibrate-dynamics-frame-worker": frames, "calibrate-rig-solver-worker": solver } =
  read("electron/node-entries.json").main;
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "package.json"), '{"type":"module"}');
await build({
  entryPoints: { orchestrator, "capture-worker": capture, "vision-worker": vision, "calibrate-dynamics-frame-worker": frames, "calibrate-rig-solver-worker": solver, host: "test/visit-leaks/host.ts" },
  absWorkingDir: app, outdir: dir, bundle: true, platform: "node", format: "esm", external, logLevel: "error",
  alias: Object.fromEntries(Object.entries(alias).map(([name, path]) => [name, join(app, path)])),
});

writeFileSync(join(dir, "agent-contracts.json"), JSON.stringify(generateAgentContracts()));

const running = new Set();
/** Each in its own group, with the simulated controller it starts. One that hangs answers nothing. */
const stop = ({ pid }) => { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } };
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => { running.forEach(stop); process.exit(1); });

async function fly(id) {
  const data = mkdtempSync(join(tmpdir(), "fovea-visit-"));
  const host = spawn(process.execPath, ["--expose-gc", join(dir, "host.js")], {
    env: { ...process.env, BUNDLE: join(dir, "orchestrator.js"), FOVEA_APP: id, FOVEA_DATA_PATH: data, FOVEA_FORK_TS: "" },
    stdio: ["ignore", "pipe", "pipe"], detached: true,
  });
  running.add(host);
  for (const stream of [host.stdout, host.stderr])
    createInterface({ input: stream }).on("line", (line) => {
      if (line.startsWith("@")) console.log(line.slice(1));
      else if (process.env.VERBOSE) console.error(`${id}: ${line}`);
    });
  const code = await new Promise((done) => host.on("exit", (exit, signal) => done(exit ?? signal)));
  stop(host);
  running.delete(host);
  rmSync(data, { recursive: true, force: true });
  if (code !== 0) console.log(`${id} ended with ${code}`);
  return code === 0;
}
let ok = true;
await Promise.all(Array.from({ length: Number(process.env.JOBS ?? 3) }, async () => {
  for (let id; (id = waiting.shift());) ok = await fly(id) && ok;
}));
process.exit(ok ? 0 : 1);
