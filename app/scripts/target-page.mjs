// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The calibration target's page as one self-contained file. The app build emits it beside
// the main process; `node scripts/target-page.mjs FILE` (from `app/`) writes it.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const app = fileURLToPath(new URL("..", import.meta.url));

export async function bundleTargetPage() {
  const { outputFiles, metafile } = await build({
    absWorkingDir: app, entryPoints: ["src/target-page/page.ts"], bundle: true, minify: true, format: "iife", target: "es2022",
    write: false, metafile: true, legalComments: "none",
  });
  const page = join(app, "src/target-page/index.html"), script = outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  return {
    html: readFileSync(page, "utf8").replace("<!--script-->", () => `<script>${script}</script>`),
    inputs: [page, ...Object.keys(metafile.inputs).map(input => join(app, input))],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(process.argv[2], (await bundleTargetPage()).html);
