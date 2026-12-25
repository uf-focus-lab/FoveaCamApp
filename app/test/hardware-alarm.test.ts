import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alarmTitle, type HardwareAlarm } from "@lib/hardware-alarm";
import { HardwareAlarms, RETRY_MS } from "../electron/hardware-alarm";

describe("the not-disarmed notice", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function setup() {
    const world = { free: true, sweeps: 0, seen: [] as Array<HardwareAlarm | null> };
    const alarms = new HardwareAlarms({
      sweep: () => void world.sweeps++,
      mayRetry: () => world.free,
      changed: alarm => void world.seen.push(alarm),
      now: () => 1000,
    });
    return { world, alarms };
  }

  it("names what did not confirm and sweeps again until one confirms", () => {
    const { world, alarms } = setup();
    alarms.failed({ mirrors: "controller on /dev/x: no answer in 1000 ms" });
    expect(alarms.current()).toEqual({ reason: "controller on /dev/x: no answer in 1000 ms", since: 1000, attempts: 1 });
    expect(alarmTitle(alarms.current()!)).toMatch(/^Could not confirm disarm: controller on \/dev\/x: .*\n.*\n.*3 s after/);
    vi.advanceTimersByTime(RETRY_MS);
    expect(world.sweeps).toBe(1);
    alarms.failed({ mirrors: "a", cameras: "camera 7: b" });
    expect(alarms.current()).toMatchObject({ reason: "a; camera 7: b", attempts: 2 });
    alarms.confirmed();
    expect(world.seen.at(-1)).toBeNull();
    vi.advanceTimersByTime(10 * RETRY_MS);
    expect(world.sweeps).toBe(1);
  });

  it("leaves the rig to a running app and goes on after it", () => {
    const { world, alarms } = setup();
    alarms.failed({ mirrors: "a" });
    world.free = false;
    vi.advanceTimersByTime(5 * RETRY_MS);
    expect(world.sweeps).toBe(0);
    world.free = true;
    vi.advanceTimersByTime(RETRY_MS);
    expect(world.sweeps).toBe(1);
  });

  it("an app's acknowledged disable ends it, unless a camera is still owed", () => {
    const { alarms } = setup();
    alarms.failed({ mirrors: "a", cameras: "b" });
    alarms.mirrorsConfirmed();
    expect(alarms.current()).not.toBeNull();
    alarms.failed({ mirrors: "a" });
    alarms.mirrorsConfirmed();
    expect(alarms.current()).toBeNull();
  });

  it("sweeps further apart than the controller's lease", () => {
    expect(RETRY_MS).toBeGreaterThan(3 * 3000);
  });
});
