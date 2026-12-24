// node release-assets.mjs ARTIFACTS OUT VERSION
// Turns the per-target build artifacts into the flat set of release assets, and fails
// when any package is missing. `foveacam-downloads.json` feeds the docs download page.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGETS = {
    'mac-arm64': ['dmg', 'zip'],
    'win-x64': ['exe', 'zip'],
    'linux-x64': ['tar.gz'],
    'linux-arm64': ['tar.gz'],
};
const [artifacts, out, version] = process.argv.slice(2);
if (!version) throw new Error('Usage: release-assets.mjs ARTIFACTS OUT VERSION');
mkdirSync(out);
const notices = mkdtempSync(join(tmpdir(), 'foveacam-notices-'));
const packages = [];

for (const [target, formats] of Object.entries(TARGETS)) {
    const root = join(artifacts, `foveacam-${target}`);
    // Artifact roots differ by platform, so files are found by name.
    const entries = readdirSync(root, { recursive: true }).map(path => join(root, path));
    const find = name => {
        const path = entries.find(entry => basename(entry) === name);
        if (!path) throw new Error(`${target} has no ${name}`);
        return path;
    };
    for (const format of formats) {
        const name = `FoveaCam-Duo-${version}-${target}.${format}`;
        cpSync(find(name), join(out, name));
        packages.push(name);
    }
    cpSync(find('native-manifest.json'), join(out, `native-manifest-${target}.json`));
    cpSync(find('licenses'), join(notices, target, 'licenses'), { recursive: true });
    cpSync(find('ffmpeg'), join(notices, target, 'ffmpeg'), { recursive: true });
    for (const name of readdirSync(root, { recursive: true }))
        if (/^(native-system-packages\.txt|aravis-.*\.tar\.xz)$/.test(basename(name)))
            cpSync(join(root, name), join(notices, target, basename(name)));
}
const license = fileURLToPath(new URL('../../LICENSE', import.meta.url));
if (existsSync(license)) cpSync(license, join(notices, 'LICENSE'));
execFileSync('tar', ['-czf', resolve(out, `FoveaCam-Duo-${version}-third-party-notices.tar.gz`), '-C', notices, '.']);
rmSync(notices, { recursive: true });

const manifest = fileURLToPath(new URL('../docs/downloads.mjs', import.meta.url));
execFileSync(process.execPath, [manifest, 'manifest', out, new Date().toISOString().slice(0, 10), ...packages], { stdio: 'inherit' });
const sums = readdirSync(out).sort().map(name =>
    `${createHash('sha256').update(readFileSync(join(out, name))).digest('hex')}  ${name}\n`);
writeFileSync(join(out, 'SHA256SUMS.txt'), sums.join(''));
console.log(sums.join(''));
