// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { computed } from "vue";
import { orchestratorDown } from "@lib/orchestrator/client";

/** The crash bar's height: the window's content starts below it. */
export const CRASH_BAR_HEIGHT = 32;
export const crashShown = computed(() => orchestratorDown.value !== null && orchestratorDown.value.reason !== "clean");
/** Nothing answers any more: the session's controls do nothing. */
export const sessionDown = computed(() => orchestratorDown.value !== null);
