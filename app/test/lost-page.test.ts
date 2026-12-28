// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { expect, it } from "vitest";
import { endsVisit } from "../electron/lost-page";

const REFUSED = -102, ABORTED = -3;

it.each<[string, Parameters<typeof endsVisit>, boolean]>([
  ["the app's page crashes", ["app", "render-process-gone"], true],
  ["the app's page does not load", ["app", "did-fail-load", true, REFUSED], true],
  ["a reload cuts a load short", ["app", "did-fail-load", true, ABORTED], false],
  ["a frame inside the page does not load", ["app", "did-fail-load", false, REFUSED], false],
  ["a debug window crashes", ["debug", "render-process-gone"], false],
  ["a projection crashes", ["projection", "render-process-gone"], false],
  ["a projection does not load", ["projection", "did-fail-load", true, REFUSED], false],
])("%s", (_what, loss, ends) => expect(endsVisit(...loss)).toBe(ends));
