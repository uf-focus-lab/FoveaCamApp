// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Is there a newer release on GitHub? Everything but the Electron side: the request, the
// verdict on its answer, the release-page URL check and the daily schedule.
// spec: docs/spec/application/windows.md#update-check

const REPOSITORY = "uf-focus-lab/FoveaCamApp";
const API = `https://api.github.com/repos/${REPOSITORY}/releases`;
const RELEASE_PAGES = `/${REPOSITORY}/releases/`;

export const FIRST_CHECK_MS = 15_000;
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 10_000;

export interface AvailableUpdate {
  version: string;
  url: string;
}
export type UpdateResult =
  | ({ kind: "newer" } & AvailableUpdate)
  | { kind: "current" }
  | { kind: "unreachable" };

interface Version {
  core: number[];
  /** Empty for a full release. */
  pre: string[];
}

export function parseVersion(text: string): Version | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
  return match && { core: match.slice(1, 4).map(Number), pre: match[4]?.split(".") ?? [] };
}

/** Semver precedence: negative when `a` is older than `b`. */
export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i];
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]];
    if (x === y) continue;
    const [xNumeric, yNumeric] = [x, y].map(part => /^\d+$/.test(part));
    if (xNumeric && yNumeric) return Number(x) - Number(y);
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

/** Only this project's release pages may be opened in the system browser. */
export function isReleasePage(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  return url.origin === "https://github.com" && !url.username && !url.password && url.pathname.startsWith(RELEASE_PAGES);
}

/** The newest release after `current` in a GitHub answer: one release, or a list of them. */
export function newerRelease(answer: unknown, current: string): AvailableUpdate | null {
  const running = parseVersion(current);
  if (!running) return null;
  let newest = running;
  let found: AvailableUpdate | null = null;
  for (const release of Array.isArray(answer) ? answer : [answer]) {
    if (typeof release?.tag_name !== "string" || typeof release.html_url !== "string") continue;
    const version = parseVersion(release.tag_name);
    if (!version || release.draft || !isReleasePage(release.html_url)) continue;
    if ((release.prerelease || version.pre.length) && !running.pre.length) continue;
    if (compareVersions(version, newest) <= 0) continue;
    newest = version;
    found = { version: release.tag_name.replace(/^v/, ""), url: release.html_url };
  }
  return found;
}

/** Asks GitHub once per call; concurrent calls share the request. */
export function createUpdateChecker(current: string, request: typeof fetch = fetch): () => Promise<UpdateResult> {
  // `latest` never names a prerelease, so a prerelease build reads the list.
  const url = parseVersion(current)?.pre.length ? `${API}?per_page=20` : `${API}/latest`;
  let known: { etag: string; result: UpdateResult } | null = null;
  let pending: Promise<UpdateResult> | null = null;

  async function ask(): Promise<UpdateResult> {
    const response = await request(url, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `FoveaCam-Duo/${current}`,
        ...(known && { "If-None-Match": known.etag }),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 304 && known) return known.result;
    // Nothing has been released yet.
    if (response.status === 404) return { kind: "current" };
    if (!response.ok) return { kind: "unreachable" };
    const update = newerRelease(await response.json(), current);
    const result: UpdateResult = update ? { kind: "newer", ...update } : { kind: "current" };
    const etag = response.headers.get("etag");
    known = etag ? { etag, result } : null;
    return result;
  }

  return () => (pending ??= ask()
    .catch((): UpdateResult => ({ kind: "unreachable" }))
    .finally(() => { pending = null; }));
}

/** The stored setting; unset means on, except in a launch driven by the Agent API. */
export function automaticCheckOn(config: { update_check?: unknown } | undefined, agentLaunch: boolean): boolean {
  return typeof config?.update_check === "boolean" ? config.update_check : !agentLaunch;
}

/** Asks shortly after start and then daily. The returned stop function also drops the
 *  answer to a request already in flight. */
export function scheduleChecks(ask: () => Promise<UpdateResult>, apply: (result: UpdateResult) => void): () => void {
  let stopped = false;
  let timer = setTimeout(function run() {
    void ask().then((result) => { if (!stopped) apply(result); });
    timer = setTimeout(run, CHECK_INTERVAL_MS);
  }, FIRST_CHECK_MS);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
