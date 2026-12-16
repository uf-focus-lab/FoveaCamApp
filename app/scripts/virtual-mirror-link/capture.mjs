// From the workspace root, after render-virtual-mirror-link.py and
// verify-virtual-mirror-link.mjs have populated the replay directory:
// node app/scripts/virtual-mirror-link/capture.mjs <replay-dir> <screenshots-dir> [--inspectors|--layout]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";
import { build, preview } from "vite";

const [replayDir, screenshotDir, check] = process.argv.slice(2);
assert(replayDir && screenshotDir, "Pass the replay directory and the screenshot destination");
assert(check === undefined || check === "--inspectors" || check === "--layout", "Unknown verification selection");
const root = fileURLToPath(new URL(".", import.meta.url));
const compiled = await mkdtemp(join(tmpdir(), "mirror-link-capture-"));
let server;
try {
  await build({ configFile: join(root, "vite.config.mjs"), build: { outDir: compiled, emptyOutDir: true } });
  const inputs = ["readouts.json", ...["blank", "checker", "wide", "tall", "ring", "partial-ring"].map(scene => scene + ".gray")];
  await Promise.all(inputs.map(file => copyFile(resolve(replayDir, file), join(compiled, file))));
  ({ httpServer: server } = await preview({
    configFile: false,
    root,
    build: { outDir: compiled },
    preview: { host: "127.0.0.1", port: 0, strictPort: true },
  }));
  const { port } = server.address();
  const child = spawn(electron, [join(root, "screenshot.cjs"), `http://127.0.0.1:${port}/`, resolve(screenshotDir), compiled, ...(check ? [check] : [])], {
    stdio: "inherit",
  });
  const [code, signal] = await once(child, "exit");
  assert.equal(code, 0, `Offscreen capture failed (${signal ?? code})`);
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await rm(compiled, { force: true, recursive: true });
}
