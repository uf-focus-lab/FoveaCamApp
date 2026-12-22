// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// COMPILE-TIME pin, checked by the vue-tsc gate: the renderer-safe planner
// fault names stay the core planner's faults.

import type { PlannerFault } from "core/Motion";
import type { PlannerFaultName } from "@lib/motion-status";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;

export const plannerFaultNamesMatchCore: Equal<PlannerFaultName, PlannerFault> = true;
