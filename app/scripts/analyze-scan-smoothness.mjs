// Offline-only launcher: bundle the pure compiler/math imports, then analyze a
// user-selected frozen calibration store and saved MirrorLink snapshot.
import {build} from 'esbuild';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolve,dirname} from 'node:path';
import {mkdirSync} from 'node:fs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const args=process.argv.slice(2),index=args.indexOf('--out');
if(index<0||!args[index+1])throw Error('Usage: node app/scripts/analyze-scan-smoothness.mjs --snapshot SNAPSHOT_JSON --store FROZEN_STORE_DIR --out OUTPUT_DIR [--controller-baseline READBACK_JSON] [--bias-volts 90]');
const out=resolve(args[index+1]);mkdirSync(out,{recursive:true});
const file=resolve(out,'analysis-runner.mjs');
await build({entryPoints:[resolve(root,'app/scripts/analyze-scan-smoothness.ts')],outfile:file,bundle:true,platform:'node',format:'esm',packages:'external',alias:{'@lib':resolve(root,'app/lib'),'@modules':resolve(root,'app/modules'),'@orchestrator':resolve(root,'app/orchestrator'),'@src':resolve(root,'app/src')}});
process.argv.push('--project-root',root);
await import(pathToFileURL(file).href);
