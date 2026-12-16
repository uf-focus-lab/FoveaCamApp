// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { parentPort, workerData } from "node:worker_threads";
import { cubicMap, type ShadowInput } from "./periodic";
import { compareMotion } from "./comparison";

const { maps, triggerDelayUs, ...input } = workerData as ShadowInput;
parentPort!.postMessage(compareMotion({ ...input, A2V: { L: cubicMap(maps.L), R: cubicMap(maps.R) } }, triggerDelayUs));
