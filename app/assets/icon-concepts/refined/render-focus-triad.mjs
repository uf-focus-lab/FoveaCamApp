import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const directory = fileURLToPath(new URL('./', import.meta.url));
const source = await readFile(`${directory}focus-triad.svg`, 'utf8');
for (const size of [1024, 256, 128, 64, 32]) {
  await writeFile(
    `${directory}focus-triad-${size}.png`,
    new Resvg(source, { fitTo: { mode: 'width', value: size } }).render().asPng(),
  );
}

const artwork = (name, x, y, size) => source
  .replace(/\bid="([^"]+)"/g, `id="${name}-$1"`)
  .replace(/url\(#([^)]+)\)/g, `url(#${name}-$1)`)
  .replace(/xlink:href="#([^"]+)"/g, `xlink:href="#${name}-$1"`)
  .replace('width="1024" height="1024"', `x="${x}" y="${y}" width="${size}" height="${size}"`);
const preview = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1440" height="960" viewBox="0 0 1440 960">
  <rect width="1440" height="960" fill="#E8E7E3"/>
  <text x="48" y="54" font-family="Arial, sans-serif" font-size="26" font-weight="700" fill="#203036">FOCUS TRIAD</text>
  <text x="48" y="82" font-family="Arial, sans-serif" font-size="16" fill="#66716F">Slate instrument · layered optical glass</text>
  <rect x="40" y="112" width="660" height="800" rx="24" fill="#F8F8F5"/>
  <rect x="740" y="112" width="660" height="800" rx="24" fill="#182128"/>
  <g font-family="Arial, sans-serif" font-size="13" font-weight="700" letter-spacing="2">
    <text x="76" y="154" fill="#69736F">LIGHT</text>
    <text x="776" y="154" fill="#AFBABD">DARK</text>
  </g>
  ${artwork('light-large', 110, 174, 520)}
  ${artwork('dark-large', 810, 174, 520)}
  ${artwork('light-64', 266, 754, 64)}
  ${artwork('light-32', 426, 770, 32)}
  ${artwork('dark-64', 966, 754, 64)}
  ${artwork('dark-32', 1126, 770, 32)}
  <g font-family="Arial, sans-serif" font-size="14" text-anchor="middle">
    <text x="298" y="854" fill="#69736F">64 px</text>
    <text x="442" y="854" fill="#69736F">32 px</text>
    <text x="998" y="854" fill="#AFBABD">64 px</text>
    <text x="1142" y="854" fill="#AFBABD">32 px</text>
  </g>
</svg>`;
await writeFile(`${directory}focus-triad-preview.svg`, preview);
await writeFile(`${directory}focus-triad-preview.png`, new Resvg(preview).render().asPng());
