import { world } from "./clock.mjs";
export { FORGOTTEN_MS, HOST_BUSY, SURVIVED_STALL_MS } from "../../../core/test/support/host-stall.ts";
/** Nothing withholds a virtual processor. */
export const watchHost = () => ({ worst: () => 0, nowMs: () => world.nowMs() as number, close: async () => 0 });
