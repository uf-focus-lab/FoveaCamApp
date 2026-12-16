// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { mkdir, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const dynamics = process.argv.includes("--dynamics");
const name = dynamics ? "mirror-dynamics" : "multi-tracking";
const page = dynamics ? "calibrate-dynamics/OfflineAnalysis" : "multi-fovea/VisitPlanner";
const output = join(root, "../docs/internal/public/__internal-preview", name);
const entry = "virtual:" + name;
const { output: files } = await build({
  root,
  configFile: false,
  publicDir: false,
  logLevel: "warn",
  resolve: {
    alias: {
      "@src": join(root, "src"),
      "@lib": join(root, "lib"),
      "@modules": join(root, "modules"),
    },
  },
  plugins: [
    vue(),
    {
      name: name + "-preview",
      resolveId(id) {
        if (id === entry) return "\0" + id;
        if (isBuiltin(id) || /^(electron|core|@orchestrator)(?:$|\/)/.test(id)) {
          throw new Error(`Unexpected desktop dependency in preview: ${id}`);
        }
      },
      load(id) {
        if (id === "\0" + entry) return `
          import { createApp } from "vue";
          import "@src/index.css";
          import Page from "@modules/${page}.vue";
          createApp(Page).mount("#app");
        `;
      },
    },
  ],
  build: {
    write: false,
    assetsInlineLimit: Infinity,
    cssCodeSplit: false,
    rollupOptions: {
      input: entry,
      output: { format: "iife", inlineDynamicImports: true },
    },
  },
});

const script = files.find(f => f.type === "chunk");
const style = files.find(f => f.type === "asset" && f.fileName.endsWith(".css"));
if (files.length !== 2 || !style || !script || script.imports.length || script.dynamicImports.length) {
  throw new Error("Expected one self-contained script and one stylesheet");
}

await mkdir(output, { recursive: true });
await writeFile(join(output, "index.html"), `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;${dynamics ? " worker-src blob:;" : ""}">
  <title>${dynamics ? "Mirror Dynamics" : "Multi Tracking"} · FoveaCam</title>
  <style>*{margin:0;padding:0;box-sizing:border-box}::-webkit-scrollbar{display:none}
  ${style.source}
  body{background:#1c1e21}
  #app{height:100vh}</style>
</head>
<body>
  <div id="app"></div>
  <script>${script.code.replace(/<\/script/gi, "<\\/script")}</script>
</body>
</html>
`);
console.log(join(output, "index.html"));
