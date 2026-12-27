// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// support/host-stall.ts on the virtual core: nothing withholds its processor.
import { steadyNowNs } from "core";
export { FORGOTTEN_MS, HOST_BUSY, SURVIVED_STALL_MS } from "../../../core/test/support/host-stall.ts";
export const watchHost = () => ({ worst: () => 0, nowMs: () => Number(steadyNowNs()) / 1e6, close: async () => 0 });
