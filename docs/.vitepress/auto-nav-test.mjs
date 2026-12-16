// auto-nav-test.mjs — headless unit test for the pure nav-core scan.
// Run: node docs/.vitepress/auto-nav-test.mjs
// (named *-test.mjs, not *.test.mjs, to stay outside the repo's *.test.[cm]js
//  gitignore rule so this deliverable is committable.)
// Uses only node:assert + node:test-free tiny harness (no vitest, no app suite).

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAutoNav, titleCase, firstHeading, scanSectionItems } from './nav-core.mjs';

let passed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (e) {
    console.error('FAIL  ' + name + '\n      ' + (e && e.message));
    process.exitCode = 1;
  }
};

// ── 1. Pure helpers ────────────────────────────────────────────────────────────
test('titleCase splits on - and _', () => {
  assert.equal(titleCase('architecture'), 'Architecture');
  assert.equal(titleCase('serial-protocol'), 'Serial Protocol');
  assert.equal(titleCase('multi_window'), 'Multi Window');
});

// ── 2. Synthetic tree (hermetic) ───────────────────────────────────────────────
test('buildAutoNav on a synthetic tree', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autonav-'));
  const w = (rel, body) => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };
  w('README.md', '# Home\n');
  w('guide/README.md', '# Guide\n');
  w('guide/manage-cameras.md', '# Manage cameras\n');
  w('guide/single-capture.md', '# Single capture\n');
  w('reference/core/README.md', '# Core reference\n');
  w('reference/core/overview.md', '# Overview\n');
  w('reference/core/details/A.md', '# Detail A\n');
  w('notes/gates.md', '# The gate suite\n'); // no README in this section
  w('notes/typescript.md', '# TypeScript\n');
  // code-only dir: must be excluded from nav/sidebar
  fs.mkdirSync(path.join(root, 'codeonly'), { recursive: true });
  fs.writeFileSync(path.join(root, 'codeonly', 'pixel-formats.ts'), 'export const x = 1;');

  w('downloads.md', '# Downloads\n');
  w('internal/index.md', '# Internal\n');
  w('internal/2026-11-20-first/index.md', '# First feature set\n');
  w('internal/2026-11-20-first/feature.md', '# First feature\n');
  w('internal/2026-11-20-first/reference.md', '---\nroundNav: false\nroundNavOrder: 0\n---\n\n# Reference\n');
  w('internal/2026-11-20-first/a-gallery.md', '---\nroundNavOrder: 2\n---\n\n# Gallery\n');
  w('internal/2026-11-20-first/z-layout.md', '---\nroundNavOrder: 1\n---\n\n# Layout\n');
  w('internal/2026-11-20-first/z-notes.md', '---\nroundNavOrder: invalid\n---\n\n# Notes\n');
  w('internal/2026-11-20-first/evidence/index.md', '# Additional evidence\n');
  w('internal/2026-11-20-first/evidence/trace.md', '# Raw trace\n');
  w('internal/2026-11-20-first/results/index.md', '---\nroundNavOrder: 3\n---\n\n# Results\n');
  w('internal/2026-11-20-first/results/summary.md', '# Summary\n');
  w('internal/2026-11-20-first/results/raw.md', '---\nroundNav: false\n---\n\n# Raw\n');
  w('internal/2026-11-21-next/index.md', '# Second feature set\n');
  w('internal/2026-11-21-next/feature.md', '# Second feature\n');

  const { nav, sidebar, sections } = buildAutoNav(root);

  assert.deepEqual(nav, [{ text: 'Downloads', link: '/downloads' }]);
  assert.ok(!Object.keys(sidebar).some((route) => route.startsWith('/internal/')));
  const landings = Object.fromEntries(sections.map(({ name, link }) => [name, link]));
  assert.deepEqual(landings, {
    guide: '/guide/',
    notes: '/notes/gates',
    reference: '/reference/core/',
  });

  const dev = buildAutoNav(root, { includeRounds: true });
  const first = '/internal/2026-11-20-first/';
  const second = '/internal/2026-11-21-next/';
  assert.deepEqual(dev.nav.at(-1), {
    text: 'Rounds', activeMatch: '^/internal/', items: [
      { text: 'All rounds', link: '/internal/' },
      { text: '2026-11-21 · Second feature set', link: second },
      { text: '2026-11-20 · First feature set', link: first },
    ],
  });
  const statuses = (route) => dev.sidebar[route].map(({ link, collapsed }) => [link, collapsed]);
  assert.deepEqual(statuses('/internal/'), [[second, true], [first, true]]);
  assert.deepEqual(statuses(first), [[second, true], [first, false]]);
  assert.deepEqual(statuses(second), [[second, false], [first, true]]);
  assert.deepEqual(dev.sidebar[first][1].items, [
    { text: 'Layout', link: first + 'z-layout' },
    { text: 'Gallery', link: first + 'a-gallery' },
    { text: 'Results', link: first + 'results/', collapsed: false, items: [
      { text: 'Summary', link: first + 'results/summary' },
    ] },
    { text: 'First feature', link: first + 'feature' },
    { text: 'Notes', link: first + 'z-notes' },
  ]);
  assert.equal(dev.sidebar[first][1].text, '2026-11-20 · First feature set');

  // SIDEBAR guide: README/index first, then alphabetical, H1 as text.
  const guide = sidebar['/guide/'];
  assert.deepEqual(
    guide.map((i) => i.text),
    ['Guide', 'Manage cameras', 'Single capture'],
    'guide sidebar order + H1 text',
  );
  assert.equal(guide[0].link, '/guide/', 'README item links to dir');
  assert.equal(guide[1].link, '/guide/manage-cameras');

  // SIDEBAR reference: nested details/ becomes a collapsible group.
  const ref = sidebar['/reference/'];
  const coreGroup = ref.find((i) => i.text === 'Core');
  assert.ok(coreGroup && Array.isArray(coreGroup.items), 'core is a group');
  assert.equal(coreGroup.collapsed, false, 'groups are collapsible (expanded)');
  assert.equal(coreGroup.link, '/reference/core/', 'group header links to its README');
  const detailsGroup = coreGroup.items.find((i) => i.text === 'Details');
  assert.ok(detailsGroup && detailsGroup.items.length === 1, 'nested details group');

  assert.equal(sections.length, 3);
  fs.rmSync(root, { recursive: true, force: true });
});

// ── 3. firstHeading fallback + real docs sanity ────────────────────────────────
test('firstHeading returns null when no H1', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autonav-h-'));
  const p = path.join(root, 'x.md');
  fs.writeFileSync(p, 'no heading here\n\nsome prose\n');
  assert.equal(firstHeading(p), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('scans the REAL docs tree without throwing', () => {
  const realDocs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { nav, sidebar } = buildAutoNav(realDocs);
  assert.deepEqual(nav.map(({ text }) => text), ['Manual', 'Spec', 'Downloads']);
  assert.deepEqual(sidebar['/manual/'].filter((item) => item.items).map(({ text }) => text), [
    'Getting Started', 'Standard Workflows',
  ]);
  assert.deepEqual(sidebar['/spec/'].filter((item) => item.items).map(({ text }) => text), [
    'Architecture', 'Orchestration Interface', 'MCU Controller', 'User-Facing Application Logic',
  ]);
});

console.log(`\n${passed} test group(s) passed.`);
if (process.exitCode) console.error('SOME TESTS FAILED');
