import path from 'node:path';
import { isIP } from 'node:net';
import sirv from 'sirv';
import type { Plugin } from 'vite';
import type { MarkdownRenderer } from 'vitepress';

export const tunnelHost = 'dev.z-yx.net';

const galleryRoute = '/internal/2026-11-22-native-ui-library/';
const galleryAnchors = new Map([
  ['buttons', 'buttons'],
  ['switches', 'switches'],
  ['segments', 'segmented-controls'],
  ['selects', 'selects'],
  ['status', 'status-and-readouts'],
  ['fields', 'text-fields'],
  ['numeric', 'numeric-fields'],
  ['sliders', 'sliders'],
  ['dials', 'dials'],
  ['timing', 'charts-and-timing'],
  ['position', 'position-pads'],
  ['frames', 'frameview-and-streamview'],
]);

export function internalAssets(srcDir: string): Plugin {
  return {
    name: 'foveacam:internal-assets',
    apply: 'serve',
    config: {
      order: 'post',
      handler(config) {
        // The native preview itself is a separately built iframe. These modules
        // are the shared controls and descriptors used by its documentation host.
        const server = (config.server ??= {});
        const fs = (server.fs ??= {});
        fs.allow = [
          srcDir,
          path.resolve(srcDir, '../app/src/ui'),
          path.resolve(srcDir, '../app/lib/windows.ts'),
          path.resolve(srcDir, '../app/lib/pointer-obscured.ts'),
          path.resolve(srcDir, '../app/lib/projection/descriptor.ts'),
        ];
        const resolve = (config.resolve ??= {});
        resolve.dedupe = [...new Set([...(resolve.dedupe ?? []), "vue"])];
      },
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (!url.pathname.startsWith(galleryRoute)) return next();
        const route = url.pathname.slice(galleryRoute.length).replace(/\.html$/, '');
        const anchor = galleryAnchors.get(route);
        if (!anchor) return next();
        res.writeHead(302, { Location: galleryRoute + 'gallery' + url.search + '#' + anchor });
        res.end();
      });
      for (const mount of ['__internal-preview', '__internal-assets']) {
        const dir = path.join(srcDir, 'internal/public', mount);
        const serve = sirv(dir, { dev: true });
        server.middlewares.use('/' + mount, (req, res, next) => {
          // This runs before Vite's host check and HTML rewrite. Allow the docs
          // tunnel, localhost names, and IP literals, as Vite does for LAN access.
          const host = req.headers.host?.trim().replace(/:\d+$/, '');
          if (!host) return next();
          const ipLiteral = host.startsWith('[') && host.endsWith(']')
            ? isIP(host.slice(1, -1)) === 6
            : isIP(host) === 4;
          if (!ipLiteral && host !== tunnelHost && host !== 'localhost' && !host.endsWith('.localhost')) {
            return next();
          }
          if (req.method !== 'GET' && req.method !== 'HEAD') return next();
          serve(req, res, () => {
            res.statusCode = 404;
            res.end();
          });
        });
      }
    },
  };
}

export function registerInternalPreview(md: MarkdownRenderer) {
  md.block.ruler.before('paragraph', 'foveacam_preview', (state, line, _end, silent) => {
    const start = state.bMarks[line] + state.tShift[line];
    const end = state.eMarks[line];
    const marker = state.src.slice(start, end).trimEnd();
    const match = /^\[\[mirror-link-preview(?::(controls|checker|position|checker-right))?\]\]$/.exec(marker);
    const variant = marker === '[[telemetry-preview]]' ? 'connector' : match && (match[1] ?? 'controls');
    if (!variant) return false;
    if (!silent) {
      const token = state.push('foveacam_preview', '', 0);
      token.map = [line, line + 1];
      token.meta = variant;
      state.line = line + 1;
    }
    return true;
  });
  md.renderer.rules.foveacam_preview = (tokens, index) =>
    '<BrowserDemoWindow variant="' + tokens[index].meta + '" />\n';

  md.block.ruler.before('paragraph', 'foveacam_ui_next', (state, line, _end, silent) => {
    const start = state.bMarks[line] + state.tShift[line];
    const end = state.eMarks[line];
    const match = /^\[\[ui-next:(foundation|precision|workspace|cameras|position-study|history-study|timing-study)\]\]$/.exec(state.src.slice(start, end).trimEnd());
    if (!match) return false;
    if (!silent) {
      const token = state.push('foveacam_ui_next', '', 0);
      token.map = [line, line + 1];
      token.meta = match[1];
      state.line = line + 1;
    }
    return true;
  });
  md.renderer.rules.foveacam_ui_next = (tokens, index) =>
    '<NextUiDemo variant="' + tokens[index].meta + '" />\n';

  md.block.ruler.before('paragraph', 'foveacam_ui_gallery', (state, line, _end, silent) => {
    const start = state.bMarks[line] + state.tShift[line];
    const end = state.eMarks[line];
    const marker = state.src.slice(start, end).trimEnd();
    const row = /^\[\[ui-next-row:([a-z]+)\]\]$/.exec(marker)?.[1];
    let markup;
    if (marker === '[[ui-next-catalog]]') {
      markup = '<NextUiDemo variant="catalog">';
    } else if (marker === '[[/ui-next-catalog]]') {
      markup = '</NextUiDemo>';
    } else if (row && (row === 'mixed' || galleryAnchors.has(row))) {
      markup = '<div class="catalog-row"><div class="catalog-specimens"><NextUiDemo embedded variant="' +
        row + '" /></div><div class="catalog-notes">';
    } else if (marker === '[[/ui-next-row]]') {
      markup = '</div></div>';
    } else {
      return false;
    }
    if (!silent) {
      const token = state.push('foveacam_ui_gallery', '', 0);
      token.map = [line, line + 1];
      token.content = markup;
      state.line = line + 1;
    }
    return true;
  });
  md.renderer.rules.foveacam_ui_gallery = (tokens, index) => tokens[index].content + '\n';

  md.block.ruler.before('paragraph', 'foveacam_window_gallery', (state, line, _end, silent) => {
    const start = state.bMarks[line] + state.tShift[line];
    const end = state.eMarks[line];
    const match = /^\[\[window-gallery:(welcome|applications|utilities)\]\]$/.exec(state.src.slice(start, end).trimEnd());
    if (!match) return false;
    if (!silent) {
      const token = state.push('foveacam_window_gallery', '', 0);
      token.map = [line, line + 1];
      token.meta = match[1];
      state.line = line + 1;
    }
    return true;
  });
  md.renderer.rules.foveacam_window_gallery = (tokens, index) =>
    '<WindowDemoGallery gallery="' + tokens[index].meta + '" />\n';
}
