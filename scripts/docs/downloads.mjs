import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const output = fileURLToPath(new URL('../../docs/public/downloads', import.meta.url));
const manifestName = 'foveacam-downloads.json';
// The first spelling is used by electron-builder. The second is used by
// dated preview packages whose version may be shared with an earlier build.
const packageName = /^FoveaCam(?: Duo|-Duo)-(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+?)?)(?:-(\d{8}))?-(mac|linux|win)-(arm64|x64)\.(zip|dmg|exe|tar\.gz)$/;
const formats = {
  'mac-arm64': ['dmg', 'zip'],
  'linux-x64': ['tar.gz'],
  'linux-arm64': ['tar.gz'],
  'win-x64': ['exe', 'zip'],
};

function metadata(file, builtAt) {
  const match = packageName.exec(file);
  if (!match) throw new Error(`Unrecognized FoveaCam package file: ${file}`);
  const [, version, dateSuffix, os, arch, format] = match;
  if (!formats[`${os}-${arch}`]?.includes(format)) {
    throw new Error(`Unsupported package target: ${file}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(builtAt) ||
      Number.isNaN(Date.parse(builtAt)) ||
      new Date(builtAt).toISOString().slice(0, 10) !== builtAt) {
    throw new Error(`Expected a build date in YYYY-MM-DD format for ${file}`);
  }
  if (dateSuffix && dateSuffix !== builtAt.replaceAll('-', '')) {
    throw new Error(`Build date does not match the filename: ${file}`);
  }
  return { file, platform: os === 'mac' ? 'macos' : os === 'win' ? 'windows' : os, arch, version, format, builtAt };
}

async function fingerprint(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.size === 0) throw new Error(`Expected a nonempty package file: ${path}`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { bytes: info.size, sha256: hash.digest('hex') };
}

function validateManifest(downloads) {
  if (!Array.isArray(downloads) || !downloads.length) throw new Error('Expected a nonempty download manifest');
  const files = new Set();
  const targets = new Set();
  for (const item of downloads) {
    const expected = metadata(item.file, item.builtAt);
    for (const [key, value] of Object.entries(expected)) {
      if (item[key] !== value) throw new Error(`Invalid ${key} for ${item.file}`);
    }
    if (!Number.isSafeInteger(item.bytes) || item.bytes < 1 || !/^[a-f0-9]{64}$/.test(item.sha256)) {
      throw new Error(`Invalid package fingerprint: ${item.file}`);
    }
    const target = `${item.platform}-${item.arch}.${item.format}`;
    if (files.has(item.file) || targets.has(target)) throw new Error(`Duplicate package target: ${target}`);
    files.add(item.file);
    targets.add(target);
  }
}

async function prepareManifest(directory, builtAt, files) {
  const downloads = [];
  for (const file of files) {
    if (file !== basename(file)) throw new Error(`Provide package filenames within the release directory: ${file}`);
    const entry = metadata(file, builtAt);
    downloads.push({ ...entry, ...await fingerprint(join(directory, file)) });
  }
  validateManifest(downloads);
  await writeFile(join(directory, manifestName), JSON.stringify(downloads, null, 2) + '\n', { flag: 'wx' });
}

async function stage(directory) {
  const downloads = JSON.parse(await readFile(join(directory, manifestName), 'utf8'));
  validateManifest(downloads);
  await mkdir(dirname(output), { recursive: true });
  const scratch = await mkdtemp(join(dirname(output), '.downloads-'));
  const staged = join(scratch, 'staged');
  const backup = join(scratch, 'backup');
  await mkdir(staged);
  let backedUp = false;
  let installed = false;
  try {
    for (const item of downloads) {
      const path = join(staged, item.file);
      const source = join(directory, item.file);
      if (!(await lstat(source)).isFile()) throw new Error(`Expected a regular package file: ${source}`);
      await copyFile(source, path);
      const actual = await fingerprint(path);
      if (actual.sha256 !== item.sha256 || actual.bytes !== item.bytes) {
        throw new Error(`Package fingerprint did not match manifest: ${item.file}`);
      }
      await writeFile(join(staged, `${item.file}.sha256`), `${item.sha256}  ${item.file}\n`);
    }
    await writeFile(join(staged, 'manifest.json'), JSON.stringify(downloads, null, 2) + '\n');

    // Only replace downloads after every new file has passed verification.
    try {
      const entries = await readdir(output);
      if (entries.length && !entries.includes('manifest.json')) {
        throw new Error(`Refusing to replace a downloads directory without a manifest: ${output}`);
      }
      await rename(output, backup);
      backedUp = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      await rename(staged, output);
      installed = true;
    } catch (error) {
      if (backedUp) {
        await rename(backup, output);
        backedUp = false;
      }
      throw error;
    }
    console.log(`Staged ${downloads.length} package(s) in ${output}`);
  } finally {
    // Leave the backup recoverable if restoring it failed.
    if (!backedUp || installed) {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

const [command, directory, builtAt, ...files] = process.argv.slice(2);
if (command === 'manifest' && directory && builtAt && files.length) {
  await prepareManifest(resolve(directory), builtAt, files);
} else if (command === 'stage' && directory && builtAt === undefined) {
  await stage(resolve(directory));
} else {
  console.error('Usage: node scripts/docs/downloads.mjs manifest <directory> <YYYY-MM-DD> <filename> [...]');
  console.error('       node scripts/docs/downloads.mjs stage <directory>');
  process.exitCode = 1;
}
