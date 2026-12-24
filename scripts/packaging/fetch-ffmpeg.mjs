import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
const here = dirname(fileURLToPath(import.meta.url));
const stage = resolve(process.argv[2]);
const target = `${process.platform}-${process.arch}`;
const windows = process.platform === 'win32';
const pinned = JSON.parse(readFileSync(resolve(here, 'ffmpeg-assets.json')));
const cache = resolve(here, '../../app/.dist/downloads');
const output = resolve(stage, 'native-resources/ffmpeg');
const executable = resolve(output, windows ? 'ffmpeg.exe' : 'ffmpeg');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
mkdirSync(cache, { recursive: true });
mkdirSync(output, { recursive: true });
// The pinned build where one exists; macOS and FOVEA_FFMPEG_PATH take an installed binary.
const asset = pinned.assets.find(a => a.target === target);
let provenance;
if (!windows && (process.env.FOVEA_FFMPEG_PATH || !asset)) {
    const binary = process.env.FOVEA_FFMPEG_PATH || execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    const bytes = readFileSync(binary);
    rmSync(executable, { force: true });
    writeFileSync(executable, bytes);
    writeFileSync(resolve(output, 'LICENSE'), execFileSync(binary, ['-L'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    provenance = { source: binary, sha256: sha256(bytes) };
} else {
    const file = resolve(cache, asset.sha256);
    let bytes;
    if (existsSync(file)) bytes = readFileSync(file);
    else {
        const response = await fetch(asset.url);
        if (!response.ok) throw new Error(`Download failed ${response.status}: ${asset.url}`);
        bytes = Buffer.from(await response.arrayBuffer());
    }
    if (sha256(bytes) !== asset.sha256) throw new Error(`Checksum mismatch: ${asset.url}`);
    writeFileSync(file, bytes);
    const folder = basename(asset.url).replace(/\.(tar\.xz|zip)$/, '');
    // Windows' own tar reads zip; the GNU tar of Git for Windows does not.
    const tar = windows ? resolve(process.env.SystemRoot, 'System32/tar.exe') : 'tar';
    execFileSync(tar, ['-xf', file, '-C', output, '--strip-components=1', `${folder}/bin/${basename(executable)}`, `${folder}/LICENSE.txt`]);
    renameSync(resolve(output, 'bin', basename(executable)), executable);
    rmSync(resolve(output, 'bin'), { recursive: true });
    renameSync(resolve(output, 'LICENSE.txt'), resolve(output, 'LICENSE'));
    provenance = { asset };
}
chmodSync(executable, 0o755);

const version = execFileSync(executable, ['-version'], { encoding: 'utf8' });
if (version.includes('--enable-nonfree')) throw new Error('Refusing nonredistributable FFmpeg configured with --enable-nonfree');
const major = /^ffmpeg version n?(\d+)\./.exec(version)?.[1];
if (Number(major) !== pinned.major) throw new Error(`FFmpeg ${pinned.major}.x is the validated major version, got: ${version.split('\n')[0]}`);
const encoders = execFileSync(executable, ['-encoders'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
for (const name of ['prores_ks', 'libx264', 'libx265', 'libvpx-vp9', 'libsvtav1']) {
    if (!new RegExp('\\s' + name + '\\s').test(encoders)) throw new Error(`Bundled FFmpeg lacks export encoder ${name}`);
}
writeFileSync(resolve(output, 'encoders.txt'), encoders);
writeFileSync(resolve(output, 'provenance.json'), JSON.stringify({ ...provenance, version }, null, 2) + '\n');
console.log(`Bundled FFmpeg for ${target}: ${version.split('\n')[0]}`);
