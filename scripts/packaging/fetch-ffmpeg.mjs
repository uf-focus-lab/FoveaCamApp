import { createHash } from 'node:crypto';
import { chmodSync, rmSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
const here = dirname(fileURLToPath(import.meta.url));
const stage = resolve(process.argv[2]);
const target = `${process.platform}-${process.arch}`;
const pinned = JSON.parse(readFileSync(resolve(here, 'ffmpeg-assets.json')));
const cache = resolve(here, '../../app/.dist/downloads');
const output = resolve(stage, 'native-resources/ffmpeg');
mkdirSync(cache, { recursive: true });
mkdirSync(output, { recursive: true });
// A pinned build where one exists; macOS and FOVEA_FFMPEG_PATH take an installed binary.
const assets = pinned.assets.filter(a => a.target === target);
const provided = process.platform !== 'win32' && (process.env.FOVEA_FFMPEG_PATH || !assets.length);
if (provided) {
    const binary = process.env.FOVEA_FFMPEG_PATH || execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    const version = execFileSync(binary, ['-version'], { encoding: 'utf8' });
    if (version.includes('--enable-nonfree')) throw new Error('Refusing nonredistributable FFmpeg configured with --enable-nonfree');
    rmSync(resolve(output, 'ffmpeg'), { force: true });
    writeFileSync(resolve(output, 'ffmpeg'), readFileSync(binary));
    chmodSync(resolve(output, 'ffmpeg'), 0o755);
    const license = execFileSync(binary, ['-L'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    writeFileSync(resolve(output, 'LICENSE'), license);
    writeFileSync(resolve(output, 'provenance.json'), JSON.stringify({ source: binary, sha256: createHash('sha256').update(readFileSync(binary)).digest('hex'), version, sourceReleaseGate: 'Preserve exact provider source archives and build recipes before public redistribution.' }, null, 2) + '\n');
} else for (const asset of assets) {
    const file = resolve(cache, asset.sha256);
    let bytes;
    if (existsSync(file)) bytes = readFileSync(file);
    else {
        const response = await fetch(asset.url);
        if (!response.ok) throw new Error(`Download failed ${response.status}: ${asset.url}`);
        bytes = Buffer.from(await response.arrayBuffer());
    }
    if (createHash('sha256').update(bytes).digest('hex') !== asset.sha256) throw new Error(`Checksum mismatch: ${asset.name}`);
    writeFileSync(file, bytes);
    if (asset.name.endsWith('.tar.xz')) {
        const folder = asset.name.slice(0, -'.tar.xz'.length);
        execFileSync('tar', ['-xJf', file, '-C', output, '--strip-components=1', `${folder}/bin/ffmpeg`, `${folder}/LICENSE.txt`]);
        renameSync(resolve(output, 'bin/ffmpeg'), resolve(output, 'ffmpeg'));
        rmSync(resolve(output, 'bin'), { recursive: true });
        renameSync(resolve(output, 'LICENSE.txt'), resolve(output, 'LICENSE'));
        chmodSync(resolve(output, 'ffmpeg'), 0o755);
        continue;
    }
    const binary = asset.name.endsWith('.gz');
    const name = binary ? (process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg') : asset.name.split('.').slice(1).join('.');
    const dest = resolve(output, name);
    writeFileSync(dest, binary ? gunzipSync(bytes) : bytes);
    if (binary) chmodSync(dest, 0o755);
}
if (!provided) writeFileSync(resolve(output, 'provenance.json'), JSON.stringify({ assets }, null, 2) + '\n');
console.log(`Bundled audited FFmpeg for ${target}`);

const executable = resolve(output, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const version = execFileSync(executable, ['-version'], { encoding: 'utf8' });
if (version.includes('--enable-nonfree')) throw new Error('Refusing nonredistributable FFmpeg');
const encoders = execFileSync(executable, ['-encoders'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
for (const name of ['prores_ks', 'libx264', 'libx265', 'libvpx-vp9', 'libsvtav1']) {
    if (!new RegExp('\\s' + name + '\\s').test(encoders)) throw new Error(`Bundled FFmpeg lacks export encoder ${name}`);
}
writeFileSync(resolve(output, 'encoders.txt'), encoders);
