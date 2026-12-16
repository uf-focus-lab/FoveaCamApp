import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('../public/downloads/', import.meta.url));
const manifest = join(directory, 'manifest.json');

export default {
  watch: ['../public/downloads/manifest.json'],
  load() {
    let contents;
    try {
      contents = readFileSync(manifest, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return JSON.parse(contents).map((item) => {
      if (!/^[A-Za-z0-9 .-]+$/.test(item.file) || !item.file.startsWith('FoveaCam')) {
        throw new Error(`Invalid download filename: ${item.file}`);
      }
      if (statSync(join(directory, item.file)).size !== item.bytes) {
        throw new Error(`Staged download size differs from manifest: ${item.file}`);
      }
      statSync(join(directory, `${item.file}.sha256`));
      return {
        ...item,
        url: `/downloads/${encodeURIComponent(item.file)}`,
        checksumUrl: `/downloads/${encodeURIComponent(item.file)}.sha256`,
      };
    });
  },
};
