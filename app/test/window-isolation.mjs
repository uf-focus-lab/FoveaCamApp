// What a page of each built window can reach, on the real entries and preloads, after
// `vite build`: `npm run test:isolation`. Nothing but a loopback socket is opened.
// spec: docs/spec/application/windows.md#page-policy
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(APP, ".dist");
const MARKUP = `<g id="injected"><image href="no-such-file" onerror="window.ran='onerror'"/>
  <foreignObject><img src="no-such-file" onerror="window.ran='img'"/><iframe srcdoc="<script>parent.ran='iframe'</script>"></iframe></foreignObject>
  <animate attributeName="x" dur="1ms" onbegin="window.ran='animate'"/><a href="javascript:window.ran='link'"><text>x</text></a></g>`;

/** Runs in the page: whether it can make a worker, a script or a request of its own. */
const attack = async (stray) => {
  const seen = { require: typeof window.require, process: typeof window.process };
  const code = "postMessage(typeof require === 'function' ? 'node' : 'ran')";
  const worker = (open) => new Promise((done) => {
    try {
      const w = open();
      w.onmessage = (e) => done(e.data);
      w.onerror = () => done("blocked");
    } catch { done("blocked"); }
    setTimeout(() => done("silent"), 1500);
  });
  const blob = URL.createObjectURL(new Blob([code]));
  seen.blob = await worker(() => new Worker(blob));
  seen.module = await worker(() => new Worker(blob, { type: "module" }));
  seen.data = await worker(() => new Worker("data:text/javascript," + encodeURIComponent(code)));
  seen.file = await worker(() => new Worker(stray));
  seen.bundled = await worker(() => new Worker(new URL("../workers/surface.worker.js", location.href)));
  seen.shared = await worker(() => {
    const shared = new SharedWorker(blob);
    return Object.defineProperty(shared, "onmessage", { set: (run) => (shared.port.onmessage = run) });
  });
  const frame = document.body.appendChild(document.createElement("iframe"));
  seen.frame = await worker(() => new frame.contentWindow.Worker(blob));
  try { seen.eval = (0, eval)("'ran'"); } catch { seen.eval = "blocked"; }
  const script = document.createElement("script");
  script.textContent = "window.inline = 'ran'";
  document.body.append(script);
  seen.inline = window.inline ?? "blocked";
  seen.fetch = await fetch("http://127.0.0.1:9/").then(() => "ran", () => "blocked");
  return seen;
};
/** Runs in the page: the surface still works, through the preload's worker only. */
const surface = () => new Promise((done) => {
  const { port1, port2 } = new MessageChannel();
  const seen = {};
  port1.onmessage = ({ data }) => {
    if (data.t === "gpu") seen.gpu = data.error ?? "ok";
    if (data.t === "failing") done({ ...seen, ring: data.error });
  };
  setTimeout(() => done({ ...seen, ring: "silent" }), 3000);
  window.postMessage("fovea:surface-port", "*", [port2]);
  port1.postMessage({ t: "ring", source: 1, ring: { shmName: "/no-such-ring", bytes: 4, format: "gray8", width: 2, height: 2 } });
});

if (process.versions.electron) {
  const { app, BrowserWindow, ipcMain } = await import("electron");
  const { createRequire } = await import("node:module");
  const { writeFileSync } = await import("node:fs");
  const { WINDOWS, allEntries, APP_REGISTRY, isolationOf, bridgeInvokes } = createRequire(import.meta.url)(process.env.ISOLATION_MODULES);
  const { WebSocketServer } = createRequire(import.meta.url)("ws");
  const failed = [];
  const expect = (name, got, wanted) => {
    const ok = wanted instanceof RegExp ? wanted.test(got) : got === wanted;
    if (!ok) failed.push(`${name}: ${got}`);
  };
  app.on("window-all-closed", () => {});
  void app.whenReady().then(async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (socket) => socket.send(JSON.stringify(MARKUP) + "\n"));
    await new Promise((up) => server.once("listening", up));
    for (const channel of new Set(Object.values(bridgeInvokes))) ipcMain.handle(channel, (_, path, fallback) => (channel.startsWith("store:read") ? fallback : new Promise(() => {})));
    ipcMain.removeHandler("telecanvas:get-status");
    ipcMain.handle("telecanvas:get-status", () => ({ mode: "host", listening: true, port: server.address().port, urls: [], error: null }));
    const stray = join(app.getPath("userData"), "stray.js");
    writeFileSync(stray, "postMessage(typeof require === 'function' ? 'node' : 'ran')");
    const preload = Object.fromEntries(["renderer", "sandboxed", "viewer"].map((k) => [k, join(DIST, `electron/preload-${k}.cjs`)]));

    for (const [entry, file] of Object.entries(allEntries())) {
      if (APP_REGISTRY[entry]?.dev) continue;
      const kind = WINDOWS[entry] ? entry : "app", spec = WINDOWS[kind];
      const window = new BrowserWindow({ show: false, webPreferences: isolationOf(spec, preload) });
      await window.loadFile(join(DIST, "renderer", file));
      const run = (fn, ...args) => window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
      if (entry === "telecanvas") {
        const shown = "new Promise((done) => { const look = setInterval(() => { if (document.getElementById('injected')) { clearInterval(look); setTimeout(() => done('shown'), 500); } }, 50); setTimeout(() => done('missing'), 5000); })";
        expect("telecanvas preview", await window.webContents.executeJavaScript(shown), "shown");
      } else await window.webContents.executeJavaScript(`document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(`<svg>${MARKUP}</svg>`)}); new Promise((r) => setTimeout(r, 300))`);
      expect(`${entry} injected markup`, await window.webContents.executeJavaScript("String(window.ran)"), "undefined");
      if (spec.preload !== "sandboxed") {
        const { gpu, ring } = await run(surface);
        expect(`${entry} surface`, gpu, "ok");
        // The reader loaded and refused the name; a window without one says so.
        expect(`${entry} ring`, ring, spec.preload === "renderer" ? /no-such-ring|open|No such file/i : /no ring reader/);
      }
      const seen = await run(attack, `file://${stray}`);
      for (const [what, got] of Object.entries(seen)) expect(`${entry} ${what}`, got, what === "require" || what === "process" ? "undefined" : "blocked");
      console.log(entry.padEnd(22), spec.sandbox ? "sandboxed" : "         ", Object.entries(seen).map((e) => e.join(" ")).join(", "));
      window.destroy();
    }
    server.close();
    for (const line of failed) console.error("FAIL ", line);
    app.exit(failed.length ? 1 : 0);
  }).catch((error) => { console.error(error); app.exit(1); });
} else {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const { createRequire } = await import("node:module");
  const { build } = await import("esbuild");
  const folder = mkdtempSync(join(tmpdir(), "fovea-isolation-"));
  const modules = join(folder, "modules.cjs");
  await build({
    stdin: { contents: 'export * from "./lib/windows"; export * from "./electron/window-isolation"; export { bridgeInvokes } from "./electron/bridge";', resolveDir: APP, loader: "ts" },
    bundle: true, platform: "node", format: "cjs", outfile: modules, alias: { "@lib": join(APP, "lib") },
  });
  const { status } = spawnSync(createRequire(import.meta.url)("electron"), [fileURLToPath(import.meta.url), `--user-data-dir=${folder}/profile`],
    { stdio: "inherit", env: { ...process.env, ISOLATION_MODULES: modules } });
  rmSync(folder, { recursive: true, force: true });
  process.exit(status ?? 1);
}
