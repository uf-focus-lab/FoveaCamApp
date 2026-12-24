// node release-assets.mjs ARTIFACTS OUT VERSION
// Turns the per-target build artifacts into the flat set of release assets, and fails
// when any package is missing. docs/spec/arch/releasing.md
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sourceList } from './source-list.mjs';

const TARGETS = {
    'mac-arm64': ['dmg', 'zip'],
    'win-x64': ['exe', 'zip'],
    'linux-x64': ['tar.gz'],
    'linux-arm64': ['tar.gz'],
};
const [artifacts, out, version] = process.argv.slice(2);
if (!version) throw new Error('Usage: release-assets.mjs ARTIFACTS OUT VERSION');
mkdirSync(out);
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const notices = mkdtempSync(join(tmpdir(), 'foveacam-notices-'));
const manifests = {};
/** Source archives the builds downloaded, by checksum. */
const archives = new Map();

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
    }
    manifests[target] = JSON.parse(readFileSync(find('native-manifest.json'), 'utf8'));
    cpSync(find('native-manifest.json'), join(out, `native-manifest-${target}.json`));
    cpSync(find('licenses'), join(notices, target, 'licenses'), { recursive: true });
    cpSync(find('ffmpeg'), join(notices, target, 'ffmpeg'), { recursive: true });
    for (const entry of entries) {
        if (basename(entry) === 'native-system-packages.txt') cpSync(entry, join(notices, target, basename(entry)));
        if (!/[\\/]sources[\\/][^\\/]+\.tar\.(gz|xz)$/.test(entry)) continue;
        archives.set(`sha256:${sha256(entry)}`, basename(entry));
        cpSync(entry, join(out, basename(entry)));
    }
}
const license = fileURLToPath(new URL('../../LICENSE', import.meta.url));
if (existsSync(license)) cpSync(license, join(notices, 'LICENSE'));
execFileSync('tar', ['-czf', resolve(out, `FoveaCam-Duo-${version}-third-party-notices.tar.gz`), '-C', notices, '.']);
rmSync(notices, { recursive: true });

const { text, unresolved } = sourceList(version, manifests, archives);
writeFileSync(join(out, 'SOURCES.txt'), text);
console.log(`Components without a recorded source: ${unresolved.join(', ') || 'none'}`);

const sums = readdirSync(out).sort().map(name => `${sha256(join(out, name))}  ${name}\n`);
writeFileSync(join(out, 'SHA256SUMS.txt'), sums.join(''));
console.log(sums.join(''));
