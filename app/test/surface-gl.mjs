// The display shader against its CPU reference, on this machine's GPU: `npm run test:surface`.
// Node builds the page and starts Electron on this same file, which runs it.
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
if (process.versions.electron) {
  const { app, BrowserWindow } = await import("electron");
  // Not awaited at the top level: Electron is ready only once this module has run.
  void app.whenReady().then(async () => {
    const window = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
    await window.loadFile(process.env.SURFACE_PAGE);
    const { failed, rows } = await window.webContents.executeJavaScript("surfaceCases.run()");
    for (const { name, worst, off, tolerance } of rows)
      console.log(`${worst > tolerance ? "FAIL" : "  ok"}  ${name} · worst ${worst}/${tolerance}, ${(off * 100).toFixed(1)} % of samples differ`);
    for (const line of failed) console.error("FAIL ", line);
    app.exit(failed.length ? 1 : 0);
  }).catch((error) => { console.error(error); app.exit(1); });
} else {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const { createRequire } = await import("node:module");
  const { build } = await import("esbuild");
  const { outputFiles } = await build({
    entryPoints: [join(HERE, "surface-gl.cases.ts")], bundle: true, write: false, format: "iife", globalName: "surfaceCases",
    alias: { "@lib": resolve(HERE, "../lib") }, target: "chrome140",
  });
  const folder = mkdtempSync(join(tmpdir(), "fovea-surface-"));
  const page = join(folder, "page.html");
  writeFileSync(page, `<!doctype html><script>${outputFiles[0].text.replaceAll("</script", "<\\/script")}</script>`);
  const { status } = spawnSync(createRequire(import.meta.url)("electron"), [fileURLToPath(import.meta.url), `--user-data-dir=${folder}/profile`],
    { stdio: "inherit", env: { ...process.env, SURFACE_PAGE: page } });
  rmSync(folder, { recursive: true, force: true });
  process.exit(status ?? 1);
}
