#!/usr/bin/env node
// Builds the pinned Aravis and OpenCV that every core links (npm run native:deps), once per
// recipe: core/scripts/env.cjs names the folder, and a finished one is left as it is.
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const { nativePrefix, nativePrefixFault } = createRequire(import.meta.url)('../../core/scripts/env.cjs');
if (process.platform === 'win32') throw new Error('Windows takes these libraries from vcpkg: docs/spec/arch/packaging.md');
const prefix = nativePrefix(), fault = nativePrefixFault();
if (!fault) console.log(`Already built: ${prefix}`);
else {
    console.log(`${prefix} ${fault}: building it`);
    const started = Date.now();
    execFileSync('python3', [resolve(here, 'build-deps.py'), prefix], { stdio: 'inherit' });
    rmSync(resolve(dirname(prefix), 'native-build'), { recursive: true, force: true });
    console.log(`Built in ${Math.round((Date.now() - started) / 1000)} s`);
}
