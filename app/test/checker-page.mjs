// Both eyes of a checker at the rig's geometry on a real page, `node test/checker-page.mjs` from app/.
// Node builds the page and starts Electron on this same file, which runs it. No hardware.
// spec: docs/spec/application/mirror-link.md#checker-delivery
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
if (process.versions.electron) {
  const { app, BrowserWindow } = await import("electron");
  void app.whenReady().then(async () => {
    const window = new BrowserWindow({ show: false, width: 1100, height: 500, webPreferences: { offscreen: true, backgroundThrottling: false } });
    window.webContents.setFrameRate(60);
    window.webContents.on("console-message", ({ message, level }) => { if (level === "error") console.error(message); });
    await window.loadURL(process.env.CHECKER_PAGE);
    // Seconds the page's main thread was busy between the two marks, by its own account.
    const cdp = window.webContents.debugger;
    cdp.attach();
    await cdp.sendCommand("Performance.enable");
    await cdp.sendCommand("Runtime.addBinding", { name: "mark" });
    const marks = [];
    cdp.on("message", (_, method) => { if (method === "Runtime.bindingCalled") marks.push(busy()); });
    const busy = async () => (await cdp.sendCommand("Performance.getMetrics")).metrics.find(({ name }) => name === "TaskDuration").value;
    const result = await window.webContents.executeJavaScript("checkerPage.run('./session.js', () => mark(''))");
    const [from, to] = await Promise.all(marks);
    console.log(`RESULT ${JSON.stringify({ ...result, mainThreadMs: 1000 * (to - from) / result.results })}`);
    app.exit(0);
  }).catch((error) => { console.error(error); app.exit(1); });
} else {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const { createRequire } = await import("node:module");
  const { build } = await import("vite");
  const { default: vue } = await import("@vitejs/plugin-vue");
  const folder = mkdtempSync(join(tmpdir(), "fovea-checker-page-"));
  const at = (path) => resolve(HERE, "..", path);
  // What a page has not: the native addon, Node and the generated contracts, none of them used here.
  const absent = { name: "absent", enforce: "pre",
    resolveId: (id) => (/^(core|node:.*)(\/|$)|agent\/contracts/.test(id) ? { id: `\0absent:${id}`, syntheticNamedExports: "absent" } : null),
    load: (id) => (id.startsWith("\0absent:") ? "export const absent = {}; export default absent; export const agentContracts = () => ({});" : null) };
  const alias = { "@lib": at("lib"), "@src": at("src"), "@modules": at("modules"), "@orchestrator": at("orchestrator"), "@": at("src") };
  for (const [name, entry] of [["page", "checker-page.page.ts"], ["session", "checker-page.session.ts"]])
    await build({ configFile: false, root: HERE, logLevel: "error", plugins: [absent, vue()], resolve: { alias },
      define: { "process.env.NODE_ENV": '"production"' },
      build: { outDir: folder, emptyOutDir: false, target: "chrome140", minify: false, cssCodeSplit: false,
        lib: { entry: join(HERE, entry), formats: ["es"], fileName: () => `${name}.js`, cssFileName: name } } });
  const page = join(folder, "page.html");
  writeFileSync(page, `<!doctype html><link rel=stylesheet href=page.css><style>svg{background:#000}</style><script type=module src=page.js></script>`);
  const { status } = spawnSync(createRequire(import.meta.url)("electron"), [fileURLToPath(import.meta.url), `--user-data-dir=${folder}/profile`, "--allow-file-access-from-files"],
    { stdio: "inherit", timeout: 120_000, env: { ...process.env, CHECKER_PAGE: `file://${page}` } });
  rmSync(folder, { recursive: true, force: true });
  process.exit(status ?? 1);
}
