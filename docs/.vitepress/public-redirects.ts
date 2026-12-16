import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Plugin } from 'vite';
import redirects from './public-redirects.json';

export async function writePublicRedirects(outDir: string) {
  await Promise.all(Object.entries(redirects).map(async ([oldRoute, newRoute]) => {
    const oldFile = oldRoute.endsWith('/') ? `${oldRoute}index.html` : oldRoute;
    const destination = path.posix.relative(path.posix.dirname(oldFile), newRoute)
      + (newRoute.endsWith('/') ? '/' : '');
    const output = path.join(outDir, oldFile);
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0; url=${destination}">
<link rel="canonical" href="${destination}">
<title>Page moved</title>
<script>location.replace(${JSON.stringify(destination)} + location.search + location.hash)</script>
<a href="${destination}">Continue to the new page</a>
</html>
`);
  }));
}

export function publicRedirects(): Plugin {
  const routes = new Map(Object.entries(redirects));
  return {
    name: 'foveacam-public-redirects',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        const oldRoute = url.pathname.slice(1);
        const nextRoute = routes.get(oldRoute)
          ?? routes.get(oldRoute.replace(/index\.html$/, ''))
          ?? routes.get(oldRoute + '.html');
        if (!nextRoute) return next();
        response.writeHead(302, { Location: '/' + nextRoute + url.search });
        response.end();
      });
    },
  };
}
