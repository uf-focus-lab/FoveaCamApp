// `node build.mjs` writes connector-client.js; `test/connector-client.test.ts` fails when it is stale.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = name => fileURLToPath(new URL(name, import.meta.url));

export async function bundle() {
  const { outputFiles } = await build({
    absWorkingDir: here("../.."), entryPoints: [here("client.ts")], bundle: true, format: "iife", target: "es2022", write: false, legalComments: "none",
    banner: { js: "// Generated from client.ts by build.mjs. MIT license, Copyright (c) 2026 Yuxuan Zhang." },
  });
  return outputFiles[0].text;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(here("connector-client.js"), await bundle());
