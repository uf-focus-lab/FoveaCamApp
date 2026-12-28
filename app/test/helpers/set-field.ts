// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { topic, type Channel } from "@lib/orchestrator/protocol";
import { pathsOf } from "@lib/orchestrator/state-patch";

/** Sets a whole state field from a window, each of its values by path; a refusal is left to the state it did not change. */
export const setField = (window: Channel, session: string, defaults: object, key: string, value: unknown): Promise<unknown> =>
  window.request(topic.patch(session), { set: Object.fromEntries(pathsOf((defaults as Record<string, unknown>)[key], value, key)) }).catch(() => {});
