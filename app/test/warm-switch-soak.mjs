// Switches through every app in one process and says what each leaves behind. No hardware.
//   node test/warm-switch-soak.mjs [visits, else every app once] [out.jsonl]      from app/
//   BRIEF=1 opens, uses and leaves each app, and measures nothing (acceptance/apps/every-app-opens.mjs); NO_CONTROLLER=1 only opens
//   FOUND=armed  every open finds the foveas as a killed scan left them; FOUND=stuck: and they stay so;
//   FOUND=refusing: only the right one, and it stays so; FOUND=held: another program holds the right one;  ONLY=<app>,<app>  those apps
//   KEEP=1  holds the camera open over the switches
// spec: docs/proposals/warm-host.md#soak

import { build } from "esbuild";
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { generateAgentContracts } from "../scripts/generate-agent-contracts.mjs";

const app = resolve(import.meta.dirname, ".."), dir = join(app, "node_modules/.cache/warm-switch-soak");
const [visits = "", file] = process.argv.slice(2);
const read = (path) => JSON.parse(readFileSync(join(app, path), "utf8"));
const external = Object.keys({ ...read("../package.json").dependencies, ...read("package.json").dependencies }).flatMap((id) => [id, `${id}/*`]);
const alias = { "@": "src", "@lib": "lib", "@src": "src", "@modules": "modules", "@orchestrator": "orchestrator" };

const { orchestrator, "capture-worker": capture, "vision-worker": vision, "calibrate-dynamics-frame-worker": frames, "calibrate-rig-solver-worker": solver } =
  read("electron/node-entries.json").main;
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "package.json"), '{"type":"module"}');
await build({
  entryPoints: { orchestrator, "capture-worker": capture, "vision-worker": vision, "calibrate-dynamics-frame-worker": frames, "calibrate-rig-solver-worker": solver, host: "test/warm-host/host.ts" },
  absWorkingDir: app, outdir: dir, bundle: true, platform: "node", format: "esm", external, logLevel: "error",
  alias: Object.fromEntries(Object.entries(alias).map(([name, path]) => [name, join(app, path)])),
});

writeFileSync(join(dir, "agent-contracts.json"), JSON.stringify(generateAgentContracts()));

const data = mkdtempSync(join(tmpdir(), "fovea-warm-"));
const host = spawn(process.execPath, ["--expose-gc", join(dir, "host.js")], {
  env: { ...process.env, BUNDLE: join(dir, "orchestrator.js"), CYCLES: visits, FOVEA_DATA_PATH: data, FOVEA_FORK_TS: "" },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true, // its own group, with the simulated controller it starts
});
// Not asked: a host that hangs answers nothing.
const stop = () => { try { process.kill(-host.pid, "SIGKILL"); } catch { /* gone */ } };
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, stop);
const rows = file ? createWriteStream(file) : null;
for (const stream of [host.stdout, host.stderr])
  createInterface({ input: stream }).on("line", (line) => {
    if (line.startsWith("@")) (rows ? rows.write(`${line.slice(1)}\n`) : console.log(line.slice(1)));
    else if (process.env.VERBOSE) console.error(line);
  });
const code = await new Promise((done) => host.on("exit", (exit, signal) => done(exit ?? signal)));
stop();
rmSync(data, { recursive: true, force: true });
console.log(`host ended with ${code}`);
process.exit(code === 0 ? 0 : 1);
