// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// node acceptance/run.mjs [script...]   every script of apps/, or those named; README.md says which.

import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { close, hold, ownerStore, picture, start } from "./lib.mjs";

const HERE = import.meta.dirname, NO_RIG = ["every-app-opens", "visits"], OWN = ["kills"]; // OWN: ends the app it starts
const all = readdirSync(join(HERE, "apps")).map((file) => file.replace(".mjs", "")), chosen = process.argv.slice(2);
const unknown = chosen.filter((name) => !all.includes(name));
if (unknown.length) { console.error(`No such script: ${unknown}. There are ${all.join(", ")}`); process.exit(2); }
const names = (chosen.length ? chosen : all).sort((a, b) => NO_RIG.includes(b) - NO_RIG.includes(a) || OWN.includes(a) - OWN.includes(b)); // before and after the shared rig app
const out = join(process.env.FOVEA_ACCEPTANCE_OUT ?? join(HERE, "../.worker-logs/acceptance"), new Date().toISOString().replace(/[:.]/g, "-"));
let release;
try { release = hold(); } catch (error) { console.error(`Not started: ${error.message}`); process.exit(2); }
mkdirSync(out, { recursive: true });

const lines = [];
const say = (line) => { console.log(line); lines.push(line); };
let failed = 0, rig;
const end = async () => { await rig?.end(); release?.(); release = null; };
const owner = names.some((name) => !NO_RIG.includes(name)) ? ownerStore() : null;
const from = Date.now();
say(`load ${loadavg()[0].toFixed(1)}`);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, async () => { await end(); process.exit(1); });
try {
  for (const name of names) {
    if (OWN.includes(name)) { await rig?.end(); rig = null; }
    else if (!NO_RIG.includes(name)) rig ??= await start(out);
    const t0 = Date.now(), before = failed;
    const row = (what, ok, detail = "") => { if (!ok) failed++; say(`${ok ? "PASS" : "FAIL"}  ${name}: ${what}  ${typeof detail === "string" ? detail : JSON.stringify(detail)}`); };
    const skip = (what, why) => say(`SKIP  ${name}: ${what}  ${why}`);
    /** A row that may fail on this head: its cause is known and a later head mends it. */
    const known = (what, ok, detail, why) => ok ? row(what, ok, detail) : say(`KNOWN ${name}: ${what}  ${why}  ${JSON.stringify(detail)}`);
    try {
      await (await import(`./apps/${name}.mjs`)).default({ row, skip, known, out, profile: rig?.profile, eye: (app, label = app) => picture(app, join(out, `${label}.jpg`)) });
    } catch (error) { row("ran to its end", false, String(error.message ?? error).slice(0, 300)); }
    if (rig) await close().catch((error) => row("closed", false, error.message));
    say(`----  ${name}: ${failed === before ? "PASS" : "FAIL"}, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  }
} catch (error) {
  failed++;
  say(`FAIL  stopped: ${error.message}`);
} finally {
  await end();
  if (owner && owner !== ownerStore()) { failed++; say("FAIL  the owner's store changed"); }
  say(`${failed ? `${failed} rows FAILED` : "all PASS"}, ${((Date.now() - from) / 1000).toFixed(0)} s, load ${loadavg()[0].toFixed(1)}; ${out}`);
  writeFileSync(join(out, "results.txt"), `${lines.join("\n")}\n`);
}
process.exit(failed ? 1 : 0);
