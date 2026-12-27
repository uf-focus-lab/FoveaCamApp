// Native builds deliberately run on the target OS and architecture.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const { nativeEnv } = createRequire(import.meta.url)('../../core/scripts/env.cjs');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const app = resolve(root, 'app');
const stage = resolve(app, '.dist/package');
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error('Run packaging through npm run package or npm run package:dir');
const run = (cmd, args, cwd = root, env = {}) => execFileSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env } });
const manifest = JSON.parse(readFileSync(resolve(app, 'package.json')));
const runtime = JSON.parse(readFileSync(resolve(root, 'scripts/packaging/runtime/package.json')));
const expectedDependencies = { ...manifest.dependencies };
delete expectedDependencies.core;
if (JSON.stringify(Object.entries(expectedDependencies).sort()) !== JSON.stringify(Object.entries(runtime.dependencies).sort())) throw new Error('Refresh scripts/packaging/runtime manifest and lock: production dependencies changed');
if (process.env.npm_config_arch && process.env.npm_config_arch !== process.arch) throw new Error('Cross compilation is not supported; use a native target runner.');
if (!['darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64'].includes(`${process.platform}-${process.arch}`)) throw new Error('Supported targets: macOS arm64, Linux x64/arm64, Windows x64.');
run(process.execPath, [npmCli, 'run', 'build:native']);
run(process.execPath, [npmCli, 'run', 'build', '--workspace', 'app']);
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const name of ['package.json', 'package-lock.json']) cpSync(resolve(root, 'scripts/packaging/runtime', name), resolve(stage, name));
run(process.execPath, [npmCli, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stage);
for (const name of ['electron', 'renderer']) cpSync(resolve(app, '.dist', name), resolve(stage, '.dist', name), { recursive: true });
const core = resolve(stage, 'node_modules/core');
mkdirSync(core, { recursive: true });
cpSync(resolve(root, 'core/package.json'), resolve(core, 'package.json'));
cpSync(resolve(root, 'core/dist'), resolve(core, 'dist'), { recursive: true, filter: path => !path.split(sep).includes('.bin') });
const bin = resolve(core, 'dist/.bin');
mkdirSync(bin, { recursive: true });
const version = JSON.parse(readFileSync(resolve(root, 'node_modules/electron/package.json'))).version;
for (const suffix of ['', '-shm-reader']) {
    const name = `electron-${version}-${process.arch}${suffix}.node`;
    const from = resolve(root, 'core/dist/.bin', name);
    if (!existsSync(from)) throw new Error(`Missing native output: ${from}`);
    cpSync(from, resolve(bin, name));
}
const packaged = { ...runtime, version: manifest.version, dependencies: { ...runtime.dependencies, core: '0.1.0' } };
writeFileSync(resolve(stage, 'package.json'), JSON.stringify(packaged, null, 2) + '\n');
if (existsSync(resolve(root, 'LICENSE'))) cpSync(resolve(root, 'LICENSE'), resolve(stage, 'LICENSE')); 
// All addon loaders and their dynamic dependency closures are packaged unpacked.
run(process.execPath, [resolve(root, 'scripts/packaging/fetch-ffmpeg.mjs'), stage]);
// electron-builder keeps these two beside the executable on Windows and Linux only.
if (process.platform === 'darwin')
    for (const name of ['LICENSE', 'LICENSES.chromium.html'])
        cpSync(resolve(root, 'node_modules/electron/dist', name), resolve(stage, 'native-resources/licenses/electron', name));
run(process.platform === 'win32' ? 'python' : 'python3', [resolve(root, 'scripts/packaging/native-deps.py'), stage], root, nativeEnv());
run(process.execPath, [resolve(root, 'node_modules/electron-builder/cli.js'), '--config', 'electron-builder.yml', '--publish', 'never', ...(process.argv.includes('--dir') ? ['--dir'] : [])], app, { CSC_IDENTITY_AUTO_DISCOVERY: 'false' });
run(process.execPath, [resolve(root, 'scripts/packaging/verify.mjs')]);
