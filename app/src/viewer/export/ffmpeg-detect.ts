// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// ffmpeg discovery (engine process, not renderer). Pure resolver core (injected
// `exists` + PATH, unit-tested); `resolveFfmpeg` binds the real fs.
// GOTCHA: a Finder-launched Electron app inherits launchd's minimal PATH (no
// /opt/homebrew/bin), so we search PATH *plus* the well-known install locations.
// spec: docs/spec/application/viewer.md#export

import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/** Well-known non-PATH install prefixes (spec 1). Ordered by prevalence on
 *  macOS: Apple-silicon Homebrew, Intel Homebrew / older, MacPorts. */
export const COMMON_FFMPEG_PATHS = [
  "/opt/homebrew/bin/ffmpeg",
  "/usr/local/bin/ffmpeg",
  "/opt/local/bin/ffmpeg",
] as const;

/** Pure resolver: the first existing ffmpeg across PATH entries then the common
 *  locations, or null. `pathEnv` is the raw `PATH` string; `sep` its separator
 *  (":" on posix). `exists` probes a candidate absolute path. */
export function resolveFfmpegPath(
  pathEnv: string | undefined,
  exists: (p: string) => boolean,
  common: readonly string[] = COMMON_FFMPEG_PATHS,
  sep = ":",
  binary = "ffmpeg",
  bundled?: string,
): string | null {
  const seen = new Set<string>();
  const candidates: string[] = bundled ? [bundled] : [];
  for (const dir of (pathEnv ?? "").split(sep)) {
    if (!dir) continue;
    const p = dir.endsWith("/") ? dir + binary : `${dir}/${binary}`;
    if (!seen.has(p)) {
      seen.add(p);
      candidates.push(p);
    }
  }
  for (const p of common) if (!seen.has(p)) {
    seen.add(p);
    candidates.push(p);
  }
  for (const p of candidates) if (exists(p)) return p;
  return null;
}

/** Resolve ffmpeg against the real process env + fs. Returns the absolute path
 *  or null (the export entry point then shows the "ffmpeg missing" hint). */
export function resolveFfmpeg(): string | null {
  const binary = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  // Packaged utility processes inherit resourcesPath from Electron. Prefer the
  // checked, shipped binary so Finder/minimal-PATH launches have video export.
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const bundled = resources ? join(resources, "native", "ffmpeg", binary) : undefined;
  return resolveFfmpegPath(process.env.PATH, existsSync, COMMON_FFMPEG_PATHS, delimiter, binary, bundled);
}
