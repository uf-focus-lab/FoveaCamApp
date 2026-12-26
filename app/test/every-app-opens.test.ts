// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Every app that opens cameras, on the production bundle and the native graph with
// synthetic cameras: its description is taken, a picture comes, and it leaves nothing.

import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

interface Visit { at: string; app: string; picture: number | null; spun: number | string; errors: string[]; running: number; graph: string[]; drain: string }

it("every app opens its cameras through the native graph", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [join(__dirname, "warm-switch-soak.mjs")],
    { cwd: join(__dirname, ".."), env: { ...process.env, BRIEF: "1" }, maxBuffer: 1 << 26 });
  const visits = stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Visit).filter(({ at }) => at === "visit");
  expect(visits).toHaveLength(12);
  for (const { app, picture, spun, errors, running, graph, drain } of visits) {
    const failed = errors.filter((error) => !error.endsWith("No controller connected"));
    expect({ app, errors: failed, graph, drain }).toEqual({ app, errors: [], graph: [], drain: "ok" });
    expect(picture, `${app} shows a picture`).toEqual(expect.any(Number));
    expect(spun, `${app} is ready`).toEqual(expect.any(Number));
    expect(running, app).toBeGreaterThan(0);
  }
}, 120_000);
