// nav-core.mjs — PURE tree-scan core for the auto-nav plugin.
//
// This module is deliberately plain ESM JavaScript (no TypeScript syntax) so it
// can be:
//   1. imported by the VitePress config (docs/.vitepress/config.ts), and
//   2. imported and unit-tested directly with `node docs/.vitepress/auto-nav.test.mjs`
//      — no TS loader, no vitest, no app-suite wiring.
//
// It performs a single synchronous scan of the docs tree and derives the
// VitePress navbar + sidebar. NO nav/sidebar structure is ever hand-maintained:
// adding / removing / renaming a markdown file changes the output automatically.
//
// Contract (all paths absolute):
//   buildAutoNav(srcDir)        -> { sections, nav, sidebar }
//   scanSectionItems(srcDir,d)  -> sidebar item array for one top-level section
//   firstHeading(absFile)       -> first `# heading` text, or null
//   titleCase(name)             -> "serial-protocol" -> "Serial Protocol"

import fs from 'node:fs';
import path from 'node:path';

const IGNORED_DIRS = new Set(['.vitepress', 'node_modules', '.git']);
const INDEX_BASENAMES = new Set(['readme', 'index']); // case-insensitive
const PUBLIC_GROUPS = {
  manual: [
    ['getting-started', 'Getting Started'],
    ['workflows', 'Standard Workflows'],
  ],
  spec: [
    ['arch', 'Architecture'],
    ['orchestration', 'Orchestration Interface'],
    ['controller', 'MCU Controller'],
    ['application', 'User-Facing Application Logic'],
  ],
};
const PUBLIC_SECTIONS = Object.keys(PUBLIC_GROUPS);
const ROUND_NAME = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Title-case a directory / file basename: "serial-protocol" -> "Serial Protocol". */
export function titleCase(name) {
  return String(name)
    .replace(/[-_/]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** Read a markdown file's first `# H1` heading text (null if none). */
export function firstHeading(absFile) {
  let text;
  try {
    text = fs.readFileSync(absFile, 'utf8');
  } catch {
    return null;
  }
  const lines = text.split('\n');
  let inFrontmatter = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && line.trim() === '---') { inFrontmatter = true; continue; }
    if (inFrontmatter) { if (line.trim() === '---') inFrontmatter = false; continue; }
    const m = /^#\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) return m[1].trim();
  }
  return null;
}

function isIndexFile(basename) {
  return INDEX_BASENAMES.has(basename.replace(/\.md$/i, '').toLowerCase());
}

function roundNavigationOrder(absFile) {
  let text;
  try {
    text = fs.readFileSync(absFile, 'utf8');
  } catch {
    return Infinity;
  }
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!frontmatter) return Infinity;
  if (/^roundNav:[ \t]*false[ \t]*\r?$/m.test(frontmatter[1])) return null;
  const order = /^roundNavOrder:[ \t]*(\d+)[ \t]*\r?$/m.exec(frontmatter[1]);
  return order ? Number(order[1]) : Infinity;
}

/** Clean VitePress link for a markdown file, relative to srcDir. */
function toLink(srcDir, absFile) {
  let rel = path.relative(srcDir, absFile).split(path.sep).join('/');
  rel = rel.replace(/\.md$/i, '');
  const base = rel.split('/').pop();
  if (isIndexFile(base + '.md')) {
    const dir = rel.slice(0, rel.length - base.length); // keeps trailing slash or ''
    return '/' + dir; // "/", "/manual/", "/spec/"
  }
  return '/' + rel; // "/manual/manage-cameras"
}

/** Does a directory (recursively) contain at least one .md file? */
function hasMarkdown(absDir) {
  for (const e of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(e.name) || e.name.startsWith('.')) continue;
    if (e.isDirectory()) { if (hasMarkdown(path.join(absDir, e.name))) return true; }
    else if (e.name.toLowerCase().endsWith('.md')) return true;
  }
  return false;
}

/** Split a directory's children into sorted {files, dirs}. */
function readChildren(absDir) {
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  const files = [];
  const dirs = [];
  for (const e of entries) {
    if (IGNORED_DIRS.has(e.name) || e.name.startsWith('.')) continue;
    const abs = path.join(absDir, e.name);
    if (e.isDirectory()) {
      if (hasMarkdown(abs)) dirs.push({ name: e.name, abs });
    } else if (e.name.toLowerCase().endsWith('.md')) {
      files.push({ name: e.name, abs });
    }
  }
  // Files: README/index first, then alphabetical.
  files.sort((a, b) => {
    const ai = isIndexFile(a.name), bi = isIndexFile(b.name);
    if (ai !== bi) return ai ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  // Dirs: alphabetical.
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  return { files, dirs };
}

/** Recursively build sidebar items for a directory. */
function buildDirItems(srcDir, absDir, configuredGroups) {
  const { files, dirs } = readChildren(absDir);
  const items = [];
  // Pages first (README/index leads).
  for (const f of files) {
    items.push({
      text: firstHeading(f.abs) || titleCase(f.name.replace(/\.md$/i, '')),
      link: toLink(srcDir, f.abs),
    });
  }
  // Then nested directories as collapsible groups (mirrors the tree).
  const groups = configuredGroups
    ? configuredGroups.flatMap(([name, text]) => {
        const dir = dirs.find((entry) => entry.name === name);
        return dir ? [{ ...dir, text }] : [];
      })
    : dirs.map((dir) => ({ ...dir, text: titleCase(dir.name) }));
  for (const { abs, text } of groups) {
    const children = buildDirItems(srcDir, abs);
    const indexLink = '/' + path.relative(srcDir, abs).split(path.sep).join('/') + '/';
    const index = children.find((item) => item.link === indexLink);
    items.push({
      text,
      collapsed: false,
      ...(index && { link: index.link }),
      items: children.filter((item) => item !== index),
    });
  }
  return items;
}

/** Public: sidebar item array for one top-level section directory name. */
export function scanSectionItems(srcDir, sectionDirName) {
  return buildDirItems(srcDir, path.join(srcDir, sectionDirName));
}

/** Find the landing link for a section (its README/index, else first page). */
function sectionLandingLink(srcDir, absDir) {
  const idx = fs
    .readdirSync(absDir)
    .find((n) => isIndexFile(n) && n.toLowerCase().endsWith('.md'));
  if (idx) return toLink(srcDir, path.join(absDir, idx));
  // else: first .md in sorted tree order (depth-first, files before dirs).
  const { files, dirs } = readChildren(absDir);
  if (files.length) return toLink(srcDir, files[0].abs);
  for (const d of dirs) {
    const deep = sectionLandingLink(srcDir, d.abs);
    if (deep) return deep;
  }
  return null;
}

/** An explicitly ordered directory index opts a group into round navigation. */
function buildRoundItems(srcDir, absDir) {
  const { files, dirs } = readChildren(absDir);
  const items = files
    .filter((file) => !isIndexFile(file.name))
    .map((file) => ({
      order: roundNavigationOrder(file.abs),
      text: firstHeading(file.abs) || titleCase(file.name.replace(/\.md$/i, '')),
      link: toLink(srcDir, file.abs),
    }))
    .filter(({ order }) => order !== null);

  for (const dir of dirs) {
    const index = path.join(dir.abs, 'index.md');
    const order = roundNavigationOrder(index);
    if (!Number.isFinite(order)) continue;
    items.push({
      order,
      text: firstHeading(index) || titleCase(dir.name),
      link: toLink(srcDir, index),
      collapsed: false,
      items: buildRoundItems(srcDir, dir.abs),
    });
  }

  return items.sort((a, b) => a.order === b.order ? 0 : a.order < b.order ? -1 : 1)
    .map(({ order: _order, ...item }) => item);
}

/**
 * Public: scan the whole docs tree and derive nav + sidebar.
 * @param {string} srcDir absolute path to the docs root
 * @param {{includeRounds?: boolean}} options
 * @returns {{ sections: {name:string,link:string}[], nav: any[], sidebar: Record<string, any[]> }}
 */
export function buildAutoNav(srcDir, { includeRounds = false } = {}) {
  const top = fs
    .readdirSync(srcDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !IGNORED_DIRS.has(e.name) && !e.name.startsWith('.'))
    .map((e) => e.name)
    .filter((name) => name !== 'internal' && name !== 'analysis' && name !== 'public')
    .filter((name) => hasMarkdown(path.join(srcDir, name))) // skip code-only dirs (e.g. schema/)
    .sort((a, b) => a.localeCompare(b));

  const nav = [];
  const sidebar = {};
  const sections = [];

  const orderedSections = [
    ...PUBLIC_SECTIONS.filter((name) => top.includes(name)),
    ...top.filter((name) => !PUBLIC_SECTIONS.includes(name)),
  ];
  for (const name of orderedSections) {
    const abs = path.join(srcDir, name);
    const link = sectionLandingLink(srcDir, abs);
    if (!link) continue;
    if (Object.hasOwn(PUBLIC_GROUPS, name)) nav.push({ text: titleCase(name), link });
    sidebar['/' + name + '/'] = buildDirItems(srcDir, abs, PUBLIC_GROUPS[name]);
    sections.push({ name, link });
  }

  if (fs.existsSync(path.join(srcDir, 'downloads.md'))) {
    nav.push({ text: 'Downloads', link: '/downloads' });
  }

  if (includeRounds) {
    const internal = path.join(srcDir, 'internal');
    const rounds = fs.existsSync(internal)
      ? fs.readdirSync(internal, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && ROUND_NAME.test(entry.name))
        .map((entry) => entry.name)
        .sort((a, b) => b.localeCompare(a))
        .flatMap((name) => {
          const dir = path.join(internal, name);
          const index = path.join(dir, 'index.md');
          if (!fs.existsSync(index)) return [];
          const title = firstHeading(index) || titleCase(name.slice(11));
          const items = buildRoundItems(srcDir, dir);
          return [{ text: `${name.slice(0, 10)} · ${title}`, link: toLink(srcDir, index), items }];
        })
      : [];

    if (fs.existsSync(path.join(internal, 'index.md'))) {
      nav.push({
        text: 'Rounds',
        activeMatch: '^/internal/',
        items: [
          { text: 'All rounds', link: '/internal/' },
          ...rounds.map(({ text, link }) => ({ text, link })),
        ],
      });
      const groupsFor = (link) => rounds.map((round) => ({ ...round, collapsed: round.link !== link }));
      sidebar['/internal/'] = groupsFor();
      // VitePress reinitializes its sidebar when the config differs between routes.
      // Matching the round prefix also covers reports linked from feature pages.
      for (const round of rounds) sidebar[round.link] = groupsFor(round.link);
    }
  }

  return { sections, nav, sidebar };
}
