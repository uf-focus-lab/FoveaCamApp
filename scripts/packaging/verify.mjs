import { existsSync, readdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { escapedEdges } from './linux-edges.mjs';
import { foreignPaths } from './load-paths.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const entries = JSON.parse(readFileSync(resolve(root, 'app/electron/node-entries.json'), 'utf8'));
const required = [
    '/node_modules/core/package.json',
    '/.dist/electron/agent-contracts.json',
    ...Object.keys(entries.main).map(name => `/.dist/electron/${name}.js`),
    ...entries.preload.map(name => `/.dist/electron/${name}.cjs`),
    '/.dist/renderer/windows/welcome.html',
    '/.dist/renderer/windows/calibrate-dynamics.html',
];
if (process.argv.includes('--required')) {
    for (const source of [...Object.values(entries.main), ...entries.preload.map(name => `electron/${name}.ts`)])
        if (!existsSync(resolve(root, 'app', source))) throw new Error(`Entry source missing: app/${source}`);
    for (const path of ['/.dist/electron/janitor.js', '/.dist/electron/probe.js', '/.dist/electron/telecanvas-host.js'])
        if (!required.includes(path)) throw new Error(`Not required: ${path}`);
    console.log(required.join('\n'));
    process.exit(0);
}
const output = resolve(root, 'app/.dist/pack');
const installed = process.argv.includes('--installed');
if (installed && process.platform !== 'darwin') throw new Error('--installed requires macOS');
let resources, executable;
if (process.platform === 'darwin') {
    const folder = resolve(output, `mac-${process.arch}`);
    const bundle = readdirSync(folder).find(n => n.endsWith('.app'));
    if (!bundle) throw new Error('No packaged .app found');
    const packaged = resolve(folder, bundle);
    const target = installed ? '/Applications/FoveaCam.app' : packaged;
    resources = resolve(target, 'Contents/Resources');
    executable = resolve(target, 'Contents/MacOS/FoveaCam Duo');
    if (installed) {
        for (const file of ['Contents/Resources/app.asar', 'Contents/MacOS/FoveaCam Duo'])
            execFileSync('/usr/bin/cmp', [resolve(packaged, file), resolve(target, file)]);
    }
} else {
    const folder = resolve(output, process.platform === 'win32' ? 'win-unpacked' : process.arch === 'arm64' ? 'linux-arm64-unpacked' : 'linux-unpacked');
    resources = resolve(folder, 'resources');
    executable = resolve(folder, process.platform === 'win32' ? 'FoveaCam Duo.exe' : 'fovea-cam-app');
}
const archive = resolve(resources, 'app.asar');
const require = createRequire(import.meta.url);
const asar = require('@electron/asar');
const files = asar.listPackage(archive);
for (const path of required) {
    if (!files.includes(path)) throw new Error(`Missing package file: ${path}`);
}
for (const path of files) {
    if (!path.startsWith('/.dist/renderer/') || !path.endsWith('.js')) continue;
    const source = asar.extractFile(archive, path.slice(1)).toString();
    if (/\brequire\(\s*\\?["']@mcap\/core/.test(source))
        throw new Error('Renderer cannot load MCAP through Node require in ' + path);
}
const manifest = JSON.parse(asar.extractFile(archive, 'native-manifest.json'));
for (const item of manifest.libraries) {
    const physical = item.bundled.startsWith('native-resources/') ? resolve(resources, 'native', item.bundled.slice('native-resources/'.length)) : resolve(resources, 'app.asar.unpacked', item.bundled);
    if (!existsSync(physical)) throw new Error(`Native runtime not unpacked: ${item.bundled}`);
    if (process.platform === 'darwin') {
        const foreign = foreignPaths(execFileSync('otool', ['-arch', process.arch === 'arm64' ? 'arm64' : 'x86_64', '-l', physical], { encoding: 'utf8' }), 'darwin');
        if (foreign.length) throw new Error(`Paths outside the package: ${physical}\n${foreign.join('\n')}`);
    } else if (process.platform === 'linux') {
        const dynamic = execFileSync('readelf', ['-d', physical], { encoding: 'utf8' }), foreign = foreignPaths(dynamic, 'linux');
        if (foreign.length) throw new Error(`Run paths outside the package: ${physical}\n${foreign.join('\n')}`);
        const needed = [...dynamic.matchAll(/\(NEEDED\).*?\[(.+?)\]/g)].map(m => m[1]);
        const edges = execFileSync('ldd', [physical], { encoding: 'utf8', env: { ...process.env, LD_LIBRARY_PATH: '' } });
        const escaped = escapedEdges(edges, needed, resolve(resources, 'app.asar.unpacked'));
        if (escaped.length) throw new Error(`${physical}: dependency escaped package:\n${escaped.join('\n')}`);
    }
}
for (const name of ['icon.png', 'icon.ico']) if (!existsSync(resolve(resources, 'icons', name))) throw new Error(`Missing runtime icon: ${name}`);
const ffmpeg = resolve(resources, 'native/ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const ffmpegVersion = execFileSync(ffmpeg, ['-version'], { encoding: 'utf8', env: { ...process.env, DYLD_LIBRARY_PATH: '', LD_LIBRARY_PATH: '' } });
if (ffmpegVersion.includes('--enable-nonfree')) throw new Error('Nonredistributable FFmpeg');
console.log(ffmpegVersion.split('\n')[0]);
const temporaryCwd = mkdtempSync(resolve(tmpdir(), 'foveacam-package-smoke-'));
const cleanPath = process.platform === 'win32' ? resolve(process.env.SystemRoot || 'C:/Windows', 'System32') : '/usr/bin:/bin';
const smoke = execFileSync(executable, [resolve(root, 'scripts/packaging/smoke.cjs'), archive], { cwd: temporaryCwd, encoding: 'utf8', timeout: 30000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PATH: cleanPath, NODE_PATH: '', DYLD_LIBRARY_PATH: '', LD_LIBRARY_PATH: '' } });
rmSync(temporaryCwd, { recursive: true, force: true });
console.log(smoke.trim());
console.log(`Verified ${manifest.libraries.length} unpacked native binaries in ${archive}`);
if (installed && process.argv.includes('--prune-rollbacks')) {
    execFileSync('python3', [resolve(root, 'scripts/rig-artifacts.py'), 'prune-rollbacks'], { stdio: 'inherit' });
}
