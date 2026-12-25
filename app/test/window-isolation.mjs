// What a page of each window can reach, on the real entries and preloads, after `vite build`:
// `npm run test:isolation`. It runs twice, on the built pages and on a dev server's. Nothing but
// loopback sockets on free ports are opened.
// spec: docs/spec/application/windows.md#page-policy, #bridge
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(APP, ".dist");
const MARKUP = `<g id="injected"><image href="no-such-file" onerror="window.ran='onerror'"/>
  <foreignObject><img src="no-such-file" onerror="window.ran='img'"/><iframe srcdoc="<script>parent.ran='iframe'</script>"></iframe></foreignObject>
  <animate attributeName="x" dur="1ms" onbegin="window.ran='animate'"/><a href="javascript:window.ran='link'"><text>x</text></a></g>`;

/** Runs in the page: whether it can make a worker, a script or a request of its own. */
const attack = async (stray, helper) => {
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
  seen.bundled = await worker(() => new Worker(new URL(helper, location.href), { type: "module" }));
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
  const settled = (run) => Promise.race([run().then(() => "ran", () => "blocked"), new Promise((done) => setTimeout(done, 1500, "silent"))]);
  seen.import = await settled(() => import(stray));
  seen.importBlob = await settled(() => import(blob));
  seen.tag = await settled(() => new Promise((ran, failed) => document.head.append(Object.assign(document.createElement("script"), { src: stray, onload: ran, onerror: failed }))));
  seen.worklet = await settled(() => new OfflineAudioContext(1, 1, 8000).audioWorklet.addModule(stray));
  seen.open = window.open("https://example.invalid/") || window.open(location.href) ? "ran" : "blocked";
  seen.clipboard = await settled(() => navigator.clipboard.readText());
  seen.camera = await settled(() => navigator.mediaDevices.getUserMedia({ video: true }));
  seen.readFile = await settled(() => fetch(stray));
  seen.fetch = await fetch("http://127.0.0.1:9/").then(() => "ran", () => "blocked");
  return seen;
};
/** Runs in the page: every method of the bridge, and what main answers to each channel over raw IPC. */
const callAll = async (channels) => ({
  methods: Object.keys(window.foveaBridge).sort(),
  answers: Object.fromEntries(await Promise.all(channels.map(async (channel) =>
    [channel, await window.rawIpc.invoke(channel).then(() => "answered", (error) => /may not call/.test(error.message) ? "refused" : "failed")]))),
});
/** Runs in the page: tries to leave its entry. */
const leave = async (stray) => {
  for (const url of [stray, "https://example.invalid/", "data:text/html,left", location.href.replace(/windows\/.*/, location.pathname.endsWith("/connector.html") ? "windows/config.html" : "windows/connector.html")]) {
    location.href = url;
    await new Promise((r) => setTimeout(r, 60));
  }
};
/** Runs in the page: the surface still works, through the preload's worker only. */
const surface = () => new Promise((done) => {
  const { port1, port2 } = new MessageChannel();
  const seen = {};
  addEventListener("message", ({ data }) => { if (data?.t === "fovea:surface-down") done({ gpu: data.message, ring: "down" }); });
  port1.onmessage = ({ data }) => {
    if (data.t === "gpu") seen.gpu = data.error ?? "ok";
    if (data.t === "failing") done({ ...seen, ring: data.error });
  };
  setTimeout(() => done({ ...seen, ring: "silent" }), 10_000);
  window.postMessage("fovea:surface-port", "*", [port2]);
  port1.postMessage({ t: "ring", source: 1, ring: { shmName: "/no-such-ring", bytes: 4, format: "gray8", width: 2, height: 2 } });
});

if (process.versions.electron) {
  const { app, BrowserWindow, MessageChannelMain, net, session } = await import("electron");
  const { createRequire } = await import("node:module");
  const { writeFileSync } = await import("node:fs");
  const { WINDOWS, allEntries, APP_REGISTRY, isolationOf, confine, confineSession, isEntryURL, registerCaller, handle, on,
    WINDOW_METHODS, bridgeInvokes, bridgeSends, bridgeListens } = createRequire(import.meta.url)(process.env.ISOLATION_MODULES);
  const { WebSocketServer } = createRequire(import.meta.url)("ws");
  const DEV = process.env.ISOLATION_DEV || undefined;
  const failed = [];
  const expect = (name, got, wanted) => {
    const ok = wanted instanceof RegExp ? wanted.test(got) : got === wanted;
    if (!ok) failed.push(`${name}: ${got}`);
  };
  // Every refusal below is expected, and the windows' missing pictures are too.
  const report = console.error;
  console.error = (...what) => /may not call/.test(what.join(" ")) || report(...what);
  app.on("window-all-closed", () => {});
  void app.whenReady().then(async () => {
    const data = app.getPath("userData");
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (socket) => socket.send(JSON.stringify(MARKUP) + "\n"));
    await new Promise((up) => server.once("listening", up));

    const never = () => new Promise(() => {});
    let probing = false;
    const hosting = { mode: "host", listening: true, port: server.address().port, urls: [], error: null };
    for (const channel of new Set(Object.values(bridgeInvokes))) handle(channel, (_, fallback) =>
      probing ? null : channel.startsWith("window:consume") ? false : channel === "telecanvas:get-status" ? hosting : channel.startsWith("store:read") ? fallback : never());
    const sent = new Set();
    for (const channel of new Set(Object.values(bridgeSends))) on(channel, () => void sent.add(channel));

    const stray = join(data, "stray.js"), raw = join(data, "raw-ipc.js");
    writeFileSync(stray, "globalThis.postMessage?.(typeof require === 'function' ? 'node' : 'ran')");
    // Stands for a page that got hold of the message channel under the bridge.
    writeFileSync(raw, `const { contextBridge, ipcRenderer } = require("electron");
      contextBridge.exposeInMainWorld("rawIpc", { invoke: (c, ...a) => ipcRenderer.invoke(c, ...a), send: (c, ...a) => ipcRenderer.send(c, ...a) });`);
    session.defaultSession.registerPreloadScript({ type: "frame", filePath: raw });
    if (!DEV) confineSession(session.defaultSession, net, join(DIST, "renderer"));
    else confineSession(session.defaultSession, net, join(data, "none"));
    const preload = Object.fromEntries(["renderer", "sandboxed", "viewer"].map((k) => [k, join(DIST, `electron/preload-${k}.cjs`)]));

    for (const [entry, file] of Object.entries(allEntries())) {
      if (APP_REGISTRY[entry]?.dev) continue;
      const kind = WINDOWS[entry] ? entry : "app", spec = WINDOWS[kind], where = `${DEV ? "dev " : ""}${entry}`;
      const window = new BrowserWindow({ show: false, ...spec.bounds, titleBarStyle: "hidden", webPreferences: isolationOf(kind, preload) });
      const isOwn = (url) => isEntryURL(url, join(DIST, "renderer"), [file], DEV);
      window.webContents.on("console-message", ({ message }) => { if (/foveaBridge.* is not a function/.test(message)) failed.push(`${where}: ${message}`); });
      if (process.env.ISOLATION_LOG) window.webContents.on("console-message", ({ message }) => console.log(`  [${where}] ${message}`));
      registerCaller(window.webContents, kind, isOwn);
      confine(window.webContents, isOwn);
      if (DEV) await window.loadURL(new URL(file, DEV).href);
      else await window.loadFile(join(DIST, "renderer", file));
      const run = (fn, ...args) => window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);
      const mounted = "new Promise((done) => { const look = setInterval(() => { if (document.getElementById('app').childElementCount) { clearInterval(look); done('mounted'); } }, 50); setTimeout(() => done('empty'), 8000); })";
      expect(`${where} interface`, await window.webContents.executeJavaScript(mounted), "mounted");
      if (entry === "telecanvas") {
        const shown = "new Promise((done) => { const look = setInterval(() => { if (document.getElementById('injected')) { clearInterval(look); setTimeout(() => done('shown'), 500); } }, 50); setTimeout(() => done('missing'), 5000); })";
        expect(`${where} preview`, await window.webContents.executeJavaScript(shown), "shown");
      } else await window.webContents.executeJavaScript(`document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(`<svg>${MARKUP}</svg>`)}); new Promise((r) => setTimeout(r, 300))`);
      expect(`${where} injected markup`, await window.webContents.executeJavaScript("String(window.ran)"), "undefined");
      if (spec.preload !== "sandboxed") {
        const { gpu, ring } = await run(surface);
        expect(`${where} surface`, gpu, "ok");
        expect(`${where} ring`, ring, spec.preload === "renderer" ? /not granted/ : /no ring reader/);
        // As the orchestrator grants one: on the port that ends in the preload.
        const page = new MessageChannelMain(), rings = new MessageChannelMain();
        window.webContents.postMessage("orchestrator:port", null, [page.port2, rings.port2]);
        rings.port1.postMessage("/no-such-ring");
        await new Promise((r) => setTimeout(r, 200));
        if (spec.preload === "renderer") expect(`${where} granted ring`, (await run(surface)).ring, /shm_open|No such file/i);
      }

      if (process.env.ISOLATION_SHOTS) writeFileSync(join(process.env.ISOLATION_SHOTS, `${where}.png`), (await window.webContents.capturePage()).toPNG());

      const mine = new Set(WINDOW_METHODS[kind]);
      probing = true;
      const { methods, answers } = await run(callAll, [...new Set(Object.values(bridgeInvokes))]);
      probing = false;
      expect(`${where} methods`, methods.join(), [...mine].sort().join());
      for (const [method, channel] of Object.entries(bridgeInvokes)) expect(`${where} ${method}`, answers[channel], mine.has(method) ? "answered" : "refused");
      sent.clear();
      await window.webContents.executeJavaScript(`for (const channel of ${JSON.stringify(Object.values(bridgeSends))}) window.rawIpc.send(channel); window.rawIpc.invoke("telecanvas:get-status").catch(() => {}); new Promise((r) => setTimeout(r, 100))`);
      for (const [method, channel] of Object.entries(bridgeSends)) expect(`${where} ${method}`, String(sent.has(channel)), String(mine.has(method)));

      const seen = await run(attack, `file://${stray}`, DEV ? "/orchestrator/janitor.ts?worker_file&type=module" : "../workers/surface.worker.js");
      for (const [what, got] of Object.entries(seen)) expect(`${where} ${what}`, got, what === "require" || what === "process" ? "undefined" : "blocked");
      await run(leave, `file://${stray}`);
      expect(`${where} stays on its entry`, String(isOwn(window.webContents.getURL())), "true");
      expect(`${where} opens no window`, String(BrowserWindow.getAllWindows().length), "1");
      console.log(where.padEnd(26), spec.sandbox ? "sandboxed" : "         ", `${methods.length} methods,`, Object.entries(seen).map((e) => e.join(" ")).join(", "));
      window.destroy();
    }
    server.close();
    for (const line of failed) console.error("FAIL ", line);
    app.exit(failed.length ? 1 : 0);
  }).catch((error) => { console.error(error); app.exit(1); });
} else {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawn } = await import("node:child_process");
  const { createRequire } = await import("node:module");
  const { build } = await import("esbuild");
  const net = await import("node:net");
  const { createServer, loadConfigFromFile } = await import("vite");
  const folder = mkdtempSync(join(tmpdir(), "fovea-isolation-"));
  const modules = join(folder, "modules.cjs");
  await build({
    stdin: { contents: ["./lib/windows", "./electron/window-isolation", "./electron/ipc", "./electron/bridge", "./electron/bridge-access"].map((m) => `export * from "${m}";`).join(""), resolveDir: APP, loader: "ts" },
    bundle: true, platform: "node", format: "cjs", outfile: modules, external: ["electron"], alias: { "@lib": join(APP, "lib") },
  });
  const attackIn = (mode, dev) => new Promise((done) => spawn(createRequire(import.meta.url)("electron"), [fileURLToPath(import.meta.url), `--user-data-dir=${folder}/${mode}`],
    { stdio: "inherit", env: { ...process.env, ISOLATION_MODULES: modules, ISOLATION_DEV: dev ?? "" } }).on("exit", (code) => done(code ?? 1)));
  // Never the port of a dev run that is open meanwhile.
  const freePort = () => new Promise((found) => { const probe = net.createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => found(port)); }); });
  const only = process.argv[2];
  const built = only === "dev" ? 0 : await attackIn("built");

  // The app's own dev server without the plugins that build and start Electron.
  const { config } = await loadConfigFromFile({ command: "serve", mode: "development" }, join(APP, "vite.config.ts"), APP);
  const plugins = (await Promise.all(config.plugins.flat(Infinity))).flat(Infinity).filter(({ name }) => !/^vite-plugin-electron(:|$)|clean-node-output/.test(name));
  const vite = await createServer({ ...config, plugins, configFile: false, root: APP, cacheDir: join(folder, "vite"), server: { host: "127.0.0.1", port: await freePort(), strictPort: true } });
  await vite.listen();
  const dev = await attackIn("dev", vite.resolvedUrls.local[0] ?? `http://127.0.0.1:${vite.httpServer.address().port}/`);
  await vite.close();
  rmSync(folder, { recursive: true, force: true });
  process.exit(built || dev);
}
