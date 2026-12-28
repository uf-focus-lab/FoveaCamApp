// node --test scripts/packaging/packaging-test.mjs: the packaging scripts against made-up inputs.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { escapedEdges } from './linux-edges.mjs';
import { foreignPaths } from './load-paths.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'foveacam-packaging-'));
after(() => rmSync(scratch, { recursive: true }));
const write = (path, content) => {
    mkdirSync(dirname(join(scratch, path)), { recursive: true });
    writeFileSync(join(scratch, path), content);
    return join(scratch, path);
};
const sha256 = text => createHash('sha256').update(text).digest('hex');

test('an ldd path through .. counts by where it leads', () => {
    const unpacked = join(scratch, 'app/resources/app.asar.unpacked');
    write('app/resources/app.asar.unpacked/native/libgcc_s.so.1', '');
    const ffmpeg = join(scratch, 'app/resources/native/ffmpeg');
    mkdirSync(ffmpeg, { recursive: true });
    const outside = write('usr/libfoo.so.1', '');
    symlinkSync(outside, join(unpacked, 'native/libfoo.so.1'));
    const address = '(0x00007f0000000000)';
    const good = `\tlibgcc_s.so.1 => ${ffmpeg}/../../app.asar.unpacked/native/libgcc_s.so.1 ${address}`;
    const system = `\tlibmvec.so.1 => ${outside} ${address}\n\tlibc.so.6 => ${outside} ${address}\n\tlinux-vdso.so.1 ${address}`;
    const needed = ['libgcc_s.so.1', 'libmvec.so.1', 'libc.so.6', 'libfoo.so.1'];
    assert.deepEqual(escapedEdges(`${good}\n${system}`, needed, unpacked), []);
    for (const path of [outside, `${unpacked}/../../../usr/libfoo.so.1`, join(unpacked, 'native/libfoo.so.1')]) {
        const line = `libfoo.so.1 => ${path} ${address}`;
        assert.deepEqual(escapedEdges(`\t${line}`, needed, unpacked), [line]);
        assert.deepEqual(escapedEdges(`\t${line}`, ['libc.so.6'], unpacked), [], 'an indirect library');
    }
    assert.deepEqual(escapedEdges('\tlibbar.so => not found', needed, unpacked), ['libbar.so => not found']);
});

test('a load path outside the package or the system is foreign', () => {
    const otool = ['name @rpath/core.node (offset 24)', 'name @loader_path/native/libopencv_core.4.13.0.dylib (offset 24)', 'name /usr/lib/libz.1.dylib (offset 24)',
        'name /System/Library/Frameworks/Accelerate.framework/Versions/A/Accelerate (offset 24)', 'path @loader_path (offset 12)'].map(line => `         ${line}\n`).join('');
    assert.deepEqual(foreignPaths(otool, 'darwin'), []);
    assert.deepEqual(foreignPaths(`${otool}         path /Users/x/prefix/lib (offset 12)\n         name /opt/homebrew/lib/libb.dylib (offset 24)\n`, 'darwin'),
        ['/Users/x/prefix/lib', '/opt/homebrew/lib/libb.dylib']);
    const readelf = ' 0x000000000000001d (RUNPATH)            Library runpath: [$ORIGIN/native:/work/prefix/lib]\n';
    assert.deepEqual(foreignPaths(readelf, 'linux'), ['/work/prefix/lib']);
    assert.deepEqual(foreignPaths(' 0x01 (RUNPATH)  Library runpath: [$ORIGIN]\n', 'linux'), []);
});

test('a prefix of another recipe is refused, and the refusal names the command', { skip: process.platform === 'win32' }, () => {
    const env = join(here, '../../core/scripts/env.cjs');
    const recipe = execFileSync(process.execPath, [env, '--recipe'], { encoding: 'utf8' }).trim();
    const ask = provenance => {
        const prefix = mkdtempSync(join(scratch, 'prefix-'));
        if (provenance) write(join(prefix, 'sources/provenance.json').slice(scratch.length), JSON.stringify(provenance));
        return spawnSync(process.execPath, [env], { encoding: 'utf8', env: { ...process.env, FOVEA_NATIVE_PREFIX: prefix } });
    };
    assert.match(ask({ recipe, packages: {} }).stdout, /^OpenCV_DIR=.*prefix-/m);
    for (const [provenance, fault] of [[null, /is not built.*npm run native:deps/], [{ packages: {} }, /recipe unknown/], [{ recipe: 'older' }, /recipe older.*npm run native:deps/]]) {
        const { status, stderr } = ask(provenance);
        assert.equal(status, 1);
        assert.match(stderr, fault);
    }
});

test('native-deps.py and verify.mjs agree on the system libraries', () => {
    const pattern = file => /\^\(linux-vdso\|.*?-2\\\.0\\\.so\)/.exec(readFileSync(join(here, file), 'utf8'))?.[0];
    assert.ok(pattern('native-deps.py').includes('|mvec|'));
    assert.equal(pattern('linux-edges.mjs'), pattern('native-deps.py'));
});

test('GLIBC_PRIVATE passes the floor for the bundled FFmpeg only', () => {
    // Prints the file's own text after the ELF magic as its version needs.
    const readelf = write('readelf', '#!/bin/sh\ntail -c +5 "$3"\n');
    chmodSync(readelf, 0o755);
    const floor = (path, ...versions) => {
        const root = mkdtempSync(join(scratch, 'floor-'));
        write(join(root, path).slice(scratch.length), '\x7fELF' + versions.map(v => `  0x0010:   Name: ${v}  Flags: none  Version: 2\n`).join(''));
        const { status, stderr } = spawnSync('python3', [join(here, 'glibc-floor.py'), root], { encoding: 'utf8', env: { ...process.env, READELF: readelf } });
        return { status, stderr };
    };
    const ffmpeg = 'resources/native/ffmpeg/ffmpeg';
    assert.equal(floor(ffmpeg, 'GLIBC_2.28', 'GLIBC_PRIVATE').status, 0);
    assert.match(floor(ffmpeg, 'GLIBC_2.29', 'GLIBC_PRIVATE').stderr, /ffmpeg: GLIBC_2\.29\n$/);
    assert.match(floor(ffmpeg, 'GLIBCXX_PRIVATE').stderr, /GLIBCXX_PRIVATE/);
    assert.match(floor('resources/app.asar.unpacked/libmvec.so.1', 'GLIBC_PRIVATE').stderr, /libmvec\.so\.1: GLIBC_PRIVATE/);
});

test('components name their exact source', () => {
    const keg = 'opt/Cellar/x264/r3222';
    write(`${keg}/.brew/x264.rb`, '  url "https://example.test/x264.git",\n      revision: "b35605ace3ddf7c1a5d67a2eb553f034aef41d55"\n');
    write(`${keg}/sbom.spdx.json`, JSON.stringify({ packages: [
        { SPDXID: 'SPDXRef-Archive-x264-src', licenseConcluded: 'GPL-2.0-or-later', downloadLocation: 'https://example.test/x264.git', checksums: [{ algorithm: 'SHA256', checksumValue: '' }] },
        { SPDXID: 'SPDXRef-Bottle-x264', downloadLocation: 'https://ghcr.io/x264' }] }));
    write('vcpkg/vcpkg/info/aravis_0.8.36_x64-windows.list', 'x64-windows/bin/\nx64-windows/bin/aravis-0.8-0.dll\n');
    write('vcpkg/x64-windows/share/aravis/vcpkg.spdx.json', JSON.stringify({ packages: [
        { SPDXID: 'SPDXRef-port', licenseConcluded: 'LGPL-2.0-or-later', downloadLocation: 'NOASSERTION' },
        { SPDXID: 'SPDXRef-resource-0', downloadLocation: 'git+https://github.com/AravisProject/aravis@0.8.36', checksums: [{ algorithm: 'SHA512', checksumValue: 'ab' }] }] }));
    write('prefix/sources/provenance.json', JSON.stringify({ recipe: 'r', packages: { 'aravis-0.8.35': ['https://a.test', '11', 'LGPL'], 'opencv-4.13.0': ['https://o.test', '22', 'Apache-2.0'], 'opencv_contrib-4.13.0': ['https://c.test', '33', 'Apache-2.0'] } }));
    const files = [`${keg}/lib/libx264.dylib`, 'win/aravis-0.8-0.dll', 'win/VCRUNTIME140_1.dll', 'prefix/lib/libopencv_core.so.413', 'prefix/lib/libopencv_tracking.so.413'];
    const result = JSON.parse(execFileSync('python3', ['-B', '-c', `
import json, sys
from pathlib import Path
import components
root = Path(sys.argv[1])
print(json.dumps([components.owners(root / f, root / 'vcpkg', root / 'prefix') for f in sys.argv[2:]]))`, scratch, ...files], { encoding: 'utf8', cwd: here }));
    const brief = result.map(owners => owners.map(c => [c.name, c.version, ...c.sources.map(s => s.checksum)]));
    assert.deepEqual(brief, [
        [['x264', 'r3222', 'git:b35605ace3ddf7c1a5d67a2eb553f034aef41d55']],
        [['aravis', '0.8.36', 'sha512:ab']],
        [['Microsoft Visual C++ runtime', null]],
        [['opencv', '4.13.0', 'sha256:22']],
        [['opencv', '4.13.0', 'sha256:22'], ['opencv_contrib', '4.13.0', 'sha256:33']],
    ]);
    assert.equal(result[0][0].recipe, 'licenses/x264-r3222/x264.rb');
});

function artifacts(root) {
    const component = (name, sources) => ({ name, version: '1.0', license: 'MIT', sources, recipe: null });
    const targets = { 'mac-arm64': ['dmg', 'zip'], 'win-x64': ['exe', 'zip'], 'linux-x64': ['tar.gz'], 'linux-arm64': ['tar.gz'] };
    for (const [target, formats] of Object.entries(targets)) {
        // Windows uploads nothing outside app/.dist, so its artifact root is one level deeper.
        const base = target === 'win-x64' ? `${root}/foveacam-${target}` : `${root}/foveacam-${target}/app/.dist`;
        for (const format of formats) write(`${base}/pack/FoveaCam-Duo-1.2.3-${target}.${format}`, target + format);
        write(`${base}/package/native-manifest.json`, JSON.stringify({ libraries: [], components: [
            component('aravis', [{ url: 'https://a.test', checksum: `sha256:${sha256('aravis')}` }]),
            ...(target === 'win-x64' ? [component('mystery.dll', [])] : [])] }));
        write(`${base}/package/native-resources/licenses/aravis/COPYING`, 'terms');
        write(`${base}/package/native-resources/ffmpeg/LICENSE`, 'terms');
        if (target !== 'win-x64') write(`${root}/foveacam-${target}/.dist/native-prefix/sources/aravis-1.0.tar.xz`, 'aravis');
    }
}

test('release assets', () => {
    artifacts('artifacts');
    const out = join(scratch, 'release');
    const run = () => execFileSync(process.execPath, [join(here, 'release-assets.mjs'), join(scratch, 'artifacts'), out, '1.2.3'], { encoding: 'utf8', stdio: 'pipe' });
    assert.match(run(), /without a recorded source: mystery\.dll\n/);
    const names = readdirSync(out);
    assert.equal(names.filter(name => name.startsWith('FoveaCam-Duo-1.2.3-')).length, 7);
    const sums = readFileSync(join(out, 'SHA256SUMS.txt'), 'utf8').trim().split('\n').map(line => line.split('  '));
    assert.deepEqual(sums.map(([, name]) => name), names.filter(name => name !== 'SHA256SUMS.txt').sort());
    for (const [sum, name] of sums) assert.equal(sum, sha256(readFileSync(join(out, name))), name);
    const sources = readFileSync(join(out, 'SOURCES.txt'), 'utf8');
    assert.match(sources, /aravis 1\.0 \(mac-arm64, win-x64, linux-x64, linux-arm64\)\n  Licence: MIT\n  Source: https:\/\/a\.test\n    sha256:\w+\n    attached: aravis-1\.0\.tar\.xz\n/);
    assert.match(sources, /No source recorded:\n\nmystery\.dll 1\.0 \(win-x64\)/);
    rmSync(out, { recursive: true });
    rmSync(join(scratch, 'artifacts/foveacam-win-x64/pack/FoveaCam-Duo-1.2.3-win-x64.exe'));
    assert.throws(run, /win-x64 has no FoveaCam-Duo-1\.2\.3-win-x64\.exe/);
});

test('only the tag of the app version passes', () => {
    const { version } = JSON.parse(readFileSync(join(here, '../../app/package.json'), 'utf8'));
    const check = tag => spawnSync(process.execPath, [join(here, 'check-tag.mjs'), tag], { encoding: 'utf8' });
    assert.equal(check(`v${version}`).stdout, `version=${version}\nprerelease=${version.includes('-')}\n`);
    for (const tag of [version, 'v0.0.1', `v${version} `, `v${version};ls`, '']) assert.equal(check(tag).status, 1, tag);
});

test('the Windows job names core tests that exist', () => {
    const workflow = readFileSync(join(here, '../../.github/workflows/package.yml'), 'utf8');
    const selectors = [.../\$selector in @\((.*?)\)/.exec(workflow)[1].matchAll(/'(.+?)'/g)].map(m => m[1]);
    const tests = readdirSync(join(here, '../../core/test'));
    assert.ok(selectors.length);
    for (const selector of selectors) assert.ok(tests.some(name => name.startsWith(`${selector}-`)), selector);
});
