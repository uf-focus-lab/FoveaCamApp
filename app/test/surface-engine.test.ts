// The surface worker's loop over a fake ring reader and renderer.
// spec: docs/spec/orchestration/frame-surface.md#loop
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SurfaceEngine } from "@lib/surface/engine";
import type { FromSurface } from "@lib/surface/protocol";
import type { Renderer, Slot } from "@lib/surface/renderer";
import type { Picture } from "@lib/surface/stages";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function setup({ webgl = true, broken = [] as number[] } = {}) {
  type Ring = { seq: bigint; value: number; width: number; closed?: boolean; tears?: number; throws?: boolean; opened: number };
  const rings: Record<string, Ring> = {};
  const publish = (name: string, value: number, width = 2) => {
    const ring = (rings[name] ??= { seq: 0n, value, width, opened: 0 });
    Object.assign(ring, { seq: ring.seq + 1n, value, width });
  };
  const posted: FromSurface[] = [];
  const context = { lost: false, events: undefined as undefined | { lost(): void; restored(): void } };
  const pictures = new Map<Slot, number>();
  const renderer: Renderer = {
    upload: (slot: Slot, { data }: Picture) => { if (!context.lost) pictures.set(slot, data[0]!); },
    release: (slot) => void pictures.delete(slot),
    draw: (a, b, _stages, width, height) => {
      if (broken.includes(pictures.get(a)!)) throw new Error("no such stage");
      return context.lost || !pictures.has(a) ? null : ({ a: pictures.get(a), b: b && pictures.get(b), width, height }) as never;
    },
  };
  const lose = () => {
    context.lost = true;
    pictures.clear();
    context.events!.lost();
  };
  let next: ((at: number) => void) | undefined;
  let later: (() => void) | undefined;
  const engine = new SurfaceEngine({
    post: (message) => void posted.push(message),
    reader: () => ({
      open: (name) => (rings[name]!.opened++, rings[name]!),
      readInto(handle, dest, last) {
        const ring = handle as Ring;
        if (ring.throws) throw new Error("mapped away");
        if (ring.closed) return { closed: true };
        if (ring.seq <= last) return null;
        new Uint8Array(dest).fill(ring.tears ? 66 : ring.value);
        if (ring.tears && ring.tears--) return null;
        return { seq: ring.seq, gen: 1, retries: 0, width: ring.width, height: 1, originX: 0, originY: 0, meta: { ageMs: 4, tCapture: Number(ring.seq) } } as never;
      },
      readSeqInto: () => null,
      close: (handle) => void (handle as Ring).opened--,
    }),
    webgl: (events) => ((context.events = events), webgl ? renderer : null),
    now: () => Date.now(),
    requestFrame: (run) => void (next = run),
    soon: (run) => void (later = run),
  });
  /** A look at the rings between two animation frames. */
  const look = (ms = 1) => {
    const run = later;
    later = undefined;
    vi.advanceTimersByTime(ms);
    run?.();
    return !!run;
  };
  const frame = () => {
    const run = next;
    next = undefined;
    vi.advanceTimersByTime(10);
    run?.(Date.now());
    return !!run;
  };
  const view = (id: number) => {
    const shown: unknown[] = [];
    const canvas = { width: 0, height: 0, getContext: () => ({ transferFromImageBitmap: (bitmap: unknown) => shown.push(bitmap) }) };
    engine.handle({ t: "view", view: id, canvas: canvas as never });
    engine.handle({ t: "size", view: id, width: 8, height: 4 });
    return { shown, canvas };
  };
  const open = (source: number, shmName: string) =>
    engine.handle({ t: "ring", source, ring: { shmName, bytes: 4, format: "gray8", width: 2, height: 1 } });
  const show = (id: number, source: number, other: number | null = null) => engine.handle({ t: "show", view: id, source, other, stages: {} });
  return { engine, rings, publish, posted, view, open, show, frame, look, context, lose };
}
const of = <T extends FromSurface["t"]>(posted: FromSurface[], t: T) => posted.filter((m) => m.t === t) as Extract<FromSurface, { t: T }>[];

it("draws a frame once, tells the page its size once, and never sends a pixel", () => {
  const s = setup();
  s.publish("a", 7);
  const { shown, canvas } = s.view(1);
  s.open(10, "a");
  s.show(1, 10);
  s.frame();
  s.frame();
  expect(shown).toMatchObject([{ a: 7, width: 8, height: 4 }]);
  expect(canvas).toMatchObject({ width: 8, height: 4 });
  s.publish("a", 8);
  s.frame();
  expect(shown.at(-1)).toMatchObject({ a: 8 });
  s.publish("a", 9, 1);
  s.frame();
  expect(of(s.posted, "frame").map(({ width }) => width)).toEqual([2, 1]);
  vi.advanceTimersByTime(500);
  const { sources: { 10: stats } } = of(s.posted, "stats").at(-1)!;
  expect(stats).toMatchObject({ frames: 3, seq: 3, gen: 1, coalesce: 1, ageMs: 14 });
  expect(new Set(s.posted.map((m) => m.t))).toEqual(new Set(["gpu", "frame", "stats"]));
});

it("keeps the shown frame whole when the next read tears", async () => {
  const s = setup();
  s.publish("a", 7);
  s.open(10, "a");
  s.frame();
  s.publish("a", 8);
  s.rings.a!.tears = 1;
  s.frame();
  s.engine.handle({ t: "snapshot", id: 1, sources: [10, 99] });
  expect([...new Uint8Array(of(s.posted, "snapshot")[0]!.snapshots[0]!.data)]).toEqual([7, 7]);
  expect(of(s.posted, "snapshot")[0]!.snapshots[1]).toBeNull();
});

it("keeps a view's picture until the ring that replaces its own has a frame", () => {
  const s = setup();
  s.publish("a", 1);
  const { shown } = s.view(1);
  s.open(10, "a");
  s.show(1, 10);
  s.frame();
  s.rings.a!.closed = true;
  s.publish("b", 2);
  s.frame();
  expect(of(s.posted, "closed")).toEqual([{ t: "closed", source: 10 }]);
  s.open(11, "b");
  s.frame();
  s.show(1, 11);
  s.engine.handle({ t: "close", source: 10 });
  s.frame();
  expect(shown).toMatchObject([{ a: 1 }, { a: 2 }]);
  expect(s.rings.a!.opened).toBe(0);
});

it("shows two pictures together or not at all", () => {
  const s = setup();
  s.publish("a", 1);
  s.publish("b", 2);
  const { shown } = s.view(1);
  s.open(10, "a");
  s.show(1, 10, 11);
  s.frame();
  expect(shown).toEqual([]);
  s.open(11, "b");
  s.frame();
  expect(shown).toMatchObject([{ a: 1, b: 2 }]);
});

it("uploads and draws again after a context comes back", () => {
  const s = setup();
  s.publish("a", 7);
  const { shown } = s.view(1);
  s.open(10, "a");
  s.show(1, 10);
  s.frame();
  s.lose();
  s.publish("a", 8);
  s.frame();
  expect(shown).toHaveLength(1);
  s.context.lost = false;
  s.context.events!.restored();
  s.frame();
  expect(shown.at(-1)).toMatchObject({ a: 8 });
  vi.advanceTimersByTime(5000);
  expect(of(s.posted, "gpu").every(({ error }) => error === null)).toBe(true);
});

it("says why nothing is drawn when a context stays lost or never was, and when it is back", () => {
  const s = setup();
  s.publish("a", 7);
  const { shown } = s.view(1);
  s.open(10, "a");
  s.show(1, 10);
  s.frame();
  s.lose();
  vi.advanceTimersByTime(2100);
  expect(of(s.posted, "gpu").at(-1)).toEqual({ t: "gpu", error: "the GPU context was lost" });
  s.context.lost = false;
  s.context.events!.restored();
  s.frame();
  expect(of(s.posted, "gpu").at(-1)).toEqual({ t: "gpu", error: null });
  expect(shown).toHaveLength(2);
  expect(of(setup({ webgl: false }).posted, "gpu")).toEqual([{ t: "gpu", error: "WebGL2 is not available" }]);
});

it("keeps every other view and ring going when one fails, and says so once", () => {
  const s = setup({ broken: [66] });
  s.publish("a", 66);
  s.publish("b", 1);
  const bad = s.view(1), good = s.view(2);
  s.open(10, "a");
  s.open(11, "b");
  s.show(1, 10);
  s.show(2, 11);
  s.frame();
  s.publish("a", 66);
  s.publish("b", 2);
  s.frame();
  expect(good.shown).toMatchObject([{ a: 1 }, { a: 2 }]);
  expect(of(s.posted, "view")).toEqual([{ t: "view", view: 1, error: "Error: no such stage" }]);
  s.publish("a", 5);
  s.frame();
  expect(bad.shown).toMatchObject([{ a: 5 }]);
  expect(of(s.posted, "view").at(-1)).toEqual({ t: "view", view: 1, error: null });
});

it("ends for good and lets every ring go", () => {
  const s = setup();
  s.publish("a", 7);
  s.open(10, "a");
  s.frame();
  s.engine.stop();
  s.frame();
  expect(s.frame()).toBe(false);
  expect(s.rings.a!.opened).toBe(0);
});

it("says once that a ring cannot be read, and rests while no ring is open", () => {
  const s = setup();
  s.publish("a", 7);
  s.open(10, "a");
  s.rings.a!.throws = true;
  for (let i = 0; i < 30; i++) s.frame();
  expect(of(s.posted, "failing")).toMatchObject([{ source: 10, reads: 10 }]);
  s.engine.handle({ t: "close", source: 10 });
  s.frame();
  expect(s.frame()).toBe(false);
});

it("draws a frame as it arrives, once per refresh, and sleeps while the window is hidden", () => {
  const { publish, view, open, show, frame, look } = setup();
  publish("a", 1);
  open(1, "a");
  const { shown } = view(1);
  show(1, 1);
  frame();
  expect(shown).toHaveLength(1);
  publish("a", 2);
  look();
  expect(shown).toHaveLength(1);
  frame();
  expect(shown).toHaveLength(2);
  frame();
  look();
  publish("a", 3);
  look();
  expect(shown).toHaveLength(3);
  publish("a", 4);
  look();
  expect(shown).toHaveLength(3);
  look(100);
  expect(look()).toBe(false);
  frame();
  expect(shown).toHaveLength(4);
  expect(look()).toBe(true);
});

const hold = (s: ReturnType<typeof setup>, source: number, shmName: string, frames: number) =>
  s.engine.handle({ t: "hold", source, frames, ring: { shmName, bytes: 4, format: "gray8", width: 2, height: 1 } });

it("keeps a held ring's last frames, names each, and shows the one the page picks", () => {
  const s = setup();
  s.publish("a", 1);
  hold(s, 5, "a", 2);
  const { shown } = s.view(1);
  s.show(1, 20);
  s.frame();
  for (const value of [2, 3]) {
    s.publish("a", value);
    s.look();
  }
  expect(of(s.posted, "held").map(({ meta }) => meta.seq)).toEqual([1, 2, 3]);
  expect(shown).toEqual([]);
  s.engine.handle({ t: "measure", id: 1, hold: 5, seq: 2, want: "pixels" });
  s.engine.handle({ t: "pick", hold: 5, seq: 2, source: 20 });
  s.engine.handle({ t: "pick", hold: 5, seq: 1, source: 20 });
  // Given to its tile, and too old.
  for (const [id, seq] of [[2, 2], [3, 1]] as const) s.engine.handle({ t: "measure", id, hold: 5, seq, want: "pixels" });
  s.frame();
  expect(shown).toMatchObject([{ a: 2 }]);
  const [first, ...gone] = of(s.posted, "measured").map(({ result }) => result);
  expect([...new Uint8Array((first as { data: ArrayBuffer }).data)]).toEqual([2, 2]);
  expect(gone).toEqual([null, null]);
  expect(of(s.posted, "frame")).toEqual([{ t: "frame", source: 20, width: 2, height: 1 }]);
  s.engine.handle({ t: "close", source: 5 });
  expect(s.rings.a!.opened).toBe(0);
});

it("goes on hearing of a held ring's frames in a hidden window", () => {
  const s = setup();
  s.publish("a", 1);
  hold(s, 5, "a", 4);
  s.frame();
  s.publish("a", 2);
  s.look(100);
  s.publish("a", 3);
  expect(s.look()).toBe(true);
  expect(of(s.posted, "held").map(({ meta }) => meta.seq)).toEqual([1, 2, 3]);
});
