import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  automaticCheckOn, CHECK_INTERVAL_MS, compareVersions, createUpdateChecker, FIRST_CHECK_MS, isReleasePage, newerRelease,
  parseVersion, scheduleChecks,
} from "@lib/update-check";

const page = (tag: string) => `https://github.com/uf-focus-lab/FoveaCamApp/releases/tag/${tag}`;
const release = (tag: string, patch: object = {}) => ({ tag_name: tag, html_url: page(tag), draft: false, prerelease: tag.includes("-"), ...patch });
const answer = (body: unknown, init: ResponseInit = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), init);

describe("versions", () => {
  it("orders by semver precedence", () => {
    const ordered = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.10.0", "2.0.0"];
    const shuffled = [...ordered].reverse().sort((a, b) => compareVersions(parseVersion(a)!, parseVersion(b)!));
    expect(shuffled).toEqual(ordered);
    expect(compareVersions(parseVersion("v4.3.0")!, parseVersion("4.3.0+build.7")!)).toBe(0);
  });

  it("rejects what is not a version", () => {
    expect(["", "4.3", "latest", "4.3.0.1", "v4.3.0 "].map(parseVersion)).toEqual([null, null, null, null, null]);
  });
});

describe("newer release", () => {
  it("offers only a later version", () => {
    expect(newerRelease(release("v4.4.0"), "4.3.0")).toEqual({ version: "4.4.0", url: page("v4.4.0") });
    expect(newerRelease(release("v4.3.0"), "4.3.0")).toBeNull();
    expect(newerRelease(release("v4.2.9"), "4.3.0")).toBeNull();
  });

  it("offers prereleases to prerelease builds only", () => {
    const list = [release("v4.4.0-rc.1"), release("v4.4.0-rc.2"), release("v4.3.0")];
    expect(newerRelease(list, "4.3.0")).toBeNull();
    expect(newerRelease(release("v4.4.0", { prerelease: true }), "4.3.0")).toBeNull();
    expect(newerRelease(list, "4.4.0-rc.1")?.version).toBe("4.4.0-rc.2");
    expect(newerRelease([...list, release("v4.4.0")], "4.4.0-rc.1")?.version).toBe("4.4.0");
  });

  it("ignores malformed answers, drafts and foreign pages", () => {
    const answers = [null, 7, {}, [null], { tag_name: 4, html_url: page("v9.0.0") }, release("nightly"),
      release("v9.0.0", { draft: true }), release("v9.0.0", { html_url: "https://example.com/v9.0.0" })];
    expect(answers.map(body => newerRelease(body, "4.3.0"))).toEqual(answers.map(() => null));
  });
});

it("opens only this project's release pages", () => {
  expect(isReleasePage(page("v4.4.0"))).toBe(true);
  for (const url of [
    "http://github.com/uf-focus-lab/FoveaCamApp/releases/tag/v1", "https://github.com.evil.test/uf-focus-lab/FoveaCamApp/releases/tag/v1",
    "https://github.com@evil.test/uf-focus-lab/FoveaCamApp/releases/", "https://user@github.com/uf-focus-lab/FoveaCamApp/releases/tag/v1",
    "https://github.com/uf-focus-lab/FoveaCamApp/releases/../../../evil", "https://github.com/someone/else/releases/tag/v1",
    "file:///uf-focus-lab/FoveaCamApp/releases/", "",
  ]) expect(isReleasePage(url), url).toBe(false);
});

describe("checker", () => {
  it("sends the app version and nothing else about the caller", async () => {
    const request = vi.fn<typeof fetch>(async () => answer(release("v4.4.0")));
    expect(await createUpdateChecker("4.3.0", request)()).toEqual({ kind: "newer", version: "4.4.0", url: page("v4.4.0") });
    const [url, init] = request.mock.calls[0];
    expect(url).toBe("https://api.github.com/repos/uf-focus-lab/FoveaCamApp/releases/latest");
    expect(init?.headers).toEqual({ Accept: "application/vnd.github+json", "User-Agent": "FoveaCam-Duo/4.3.0" });
    expect(init?.body).toBeUndefined();
  });

  it("reads the release list for a prerelease build", async () => {
    const request = vi.fn<typeof fetch>(async () => answer([release("v4.4.0-rc.2")]));
    expect(await createUpdateChecker("4.4.0-rc.1", request)()).toMatchObject({ kind: "newer", version: "4.4.0-rc.2" });
    expect(request.mock.calls[0][0]).toContain("/releases?");
  });

  it("repeats the last verdict on 304", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(answer(release("v4.4.0"), { headers: { etag: '"a"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    const check = createUpdateChecker("4.3.0", request);
    const first = await check();
    expect(await check()).toEqual(first);
    expect(request.mock.calls[1][1]?.headers).toMatchObject({ "If-None-Match": '"a"' });
  });

  it("is current when nothing newer, or nothing at all, is released", async () => {
    for (const response of [answer(release("v4.3.0")), answer({}, { status: 404 })])
      expect(await createUpdateChecker("4.3.0", async () => response)()).toEqual({ kind: "current" });
  });

  it("is unreachable when rate-limited, broken, malformed or offline", async () => {
    const requests: (typeof fetch)[] = [
      async () => answer({ message: "API rate limit exceeded" }, { status: 403 }), async () => answer("", { status: 502 }),
      async () => answer("<html>captive portal</html>"), async () => { throw new TypeError("fetch failed"); },
    ];
    for (const request of requests) expect(await createUpdateChecker("4.3.0", request)()).toEqual({ kind: "unreachable" });
  });

  it("shares one request between concurrent callers, then asks again", async () => {
    const request = vi.fn<typeof fetch>(async () => answer(release("v4.3.0")));
    const check = createUpdateChecker("4.3.0", request);
    await Promise.all([check(), check()]);
    expect(request).toHaveBeenCalledTimes(1);
    await check();
    expect(request).toHaveBeenCalledTimes(2);
  });
});

it("is on unless switched off, and off in an Agent launch unless switched on", () => {
  const rows = [undefined, {}, { update_check: true }, { update_check: false }];
  expect(rows.map(config => automaticCheckOn(config, false))).toEqual([true, true, true, false]);
  expect(rows.map(config => automaticCheckOn(config, true))).toEqual([false, false, true, false]);
});

describe("schedule", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("checks after the start delay, then daily, until stopped", () => {
    const check = vi.fn(async () => ({ kind: "current" as const }));
    const stop = scheduleChecks(check, vi.fn());
    vi.advanceTimersByTime(FIRST_CHECK_MS - 1);
    expect(check).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(1);
    expect(check).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(CHECK_INTERVAL_MS * 2);
    expect(check).toHaveBeenCalledTimes(3);
    stop();
    vi.advanceTimersByTime(CHECK_INTERVAL_MS * 2);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("applies an answer unless stopped while waiting for it", async () => {
    const result = { kind: "newer", version: "4.4.0", url: page("v4.4.0") } as const;
    for (const stopped of [false, true]) {
      const answered = Promise.withResolvers<typeof result>();
      const apply = vi.fn();
      const stop = scheduleChecks(() => answered.promise, apply);
      vi.advanceTimersByTime(FIRST_CHECK_MS);
      if (stopped) stop();
      answered.resolve(result);
      await answered.promise;
      expect(apply.mock.calls).toEqual(stopped ? [] : [[result]]);
      stop();
    }
  });
});
