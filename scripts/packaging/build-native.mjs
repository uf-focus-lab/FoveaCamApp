import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cwd = resolve(root, 'core');
for (const args of [['scripts/make.cjs', 'configure'], ['scripts/make.cjs', 'build'], ['scripts/code-gen.cjs']]) {
    execFileSync(process.execPath, args, { cwd, stdio: 'inherit' });
}
