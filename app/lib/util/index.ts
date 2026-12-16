// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

export function crash(message: string, capture?: Function): never {
  const error = new Error(message);
  Error.captureStackTrace?.(error, capture ?? crash);
  throw error;
}

export function defer<T = any>() {
  type Resolve = (value: T) => void;
  type Reject = (reason?: any) => void;
  let resolve: Resolve, reject: Reject;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return Object.assign([promise, resolve!, reject!], {
    promise,
    resolve: resolve!,
    reject: reject!,
  }) as [Promise<T>, Resolve, Reject] & {
    promise: Promise<T>;
    resolve: Resolve;
    reject: Reject;
  };
}

export type Deferred<T> = ReturnType<typeof defer<T>>;

export function delay(ms: number) {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export { clamp, rad as radians, deg as degrees } from "./math";

/** Freezes a plain data tree in place. */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

export default function linspace(
  start: number,
  end: number,
  step: number,
): number[] {
  step = start < end ? Math.abs(step) : -Math.abs(step);
  if (Math.abs(step) <= 0) {
    throw new Error("Step too small");
  }
  const count = Math.floor(Math.abs(end - start) / Math.abs(step));
  return Array.from({ length: count + 1 }, (_, i) => start + i * step);
}

export class Shared {
  constructor(private release: () => void) {}
  private references = new Set<symbol>();
  // Abstract init method to be implemented by subclasses
  initialize() {}
  ref() {
    const { initialize, references, release, constructor } = this;
    if (references.size === 0) initialize();
    const token = Symbol(`ref::${constructor.name}`);
    references.add(token);
    return () => {
      references.delete(token);
      if (references.size === 0) release();
    };
  }
  cleanup() {}
}

export function gaussian(
  sigma = 1,
  x: Sequence<number> = linspace(-3 * sigma, 3 * sigma, sigma / 10),
  norm = true,
): Float32Array {
  const y = new Float32Array(x.length);
  const k = 1 / (sigma * Math.sqrt(2 * Math.PI));
  for (let i = 0; i < x.length; i++) {
    y[i] = k * Math.exp(-Math.pow(x[i], 2) / (2 * Math.pow(sigma, 2)));
  }
  if (norm) {
    const sum = y.reduce((a, b) => a + b, 0.0);
    for (let i = 0; i < y.length; i++) {
      y[i] /= sum;
    }
  }
  return y;
}

export function isGenerator<T = any>(obj: any): obj is Generator<T> {
  return (
    obj &&
    typeof obj === "object" &&
    typeof obj.next === "function" &&
    typeof obj.throw === "function"
  );
}

export type RecursiveArray<T, A = {}> = (Array<RecursiveArray<T, A>> & A) | T;
export type RecursiveGenerator<T, A = {}> =
  | (Generator<RecursiveGenerator<T, A>> & A)
  | T;

export function consume<T, A = {}>(
  g: Generator<RecursiveGenerator<T, A>> & A,
): Array<RecursiveArray<T, A>> & A;

export function consume<T, A = {}>(
  g: RecursiveGenerator<T, A>,
): RecursiveArray<T, A>;

export function consume<T, A = {}>(
  g: (Generator<RecursiveGenerator<T, A>> & A) | RecursiveGenerator<T, A>,
): (Array<RecursiveArray<T, A>> & A) | RecursiveArray<T, A> {
  // Check if g is a generator
  if (!isGenerator(g)) return g;
  const ret = [] as RecursiveArray<T, A>[] & A;
  for (const v of g) ret.push(consume(v));
  // Copy own properties <A>
  for (const k of Object.getOwnPropertyNames(g)) {
    if (k in ret) continue;
    const desc = Object.getOwnPropertyDescriptor(g, k);
    if (desc && (desc.get || desc.set)) {
      Object.defineProperty(ret, k, desc);
    } else {
      (ret as any)[k] = (g as any)[k];
    }
  }
  return ret;
}

export function reverse<T>(sequence: Sequence<T>) {
  return {
    [Symbol.iterator]() {
      return this.values();
    },
    *keys(): Generator<number> {
      for (let i = sequence.length - 1; i >= 0; i--) {
        yield i;
      }
    },
    *values(): Generator<T> {
      for (let i = sequence.length - 1; i >= 0; i--) {
        yield sequence[i];
      }
    },
    *entries(): Generator<[number, T]> {
      for (let i = sequence.length - 1; i >= 0; i--) {
        yield [i, sequence[i]];
      }
    },
  };
}

export function getCursorOffset(el: Node, offset: number) {
  if (el.nodeType === Node.TEXT_NODE) {
    return offset;
  } else if (el.nodeType === Node.ELEMENT_NODE) {
    let pos = 0;
    for (let i = 0; i < offset; i++) {
      const child = el.childNodes[i];
      pos += child?.textContent?.length ?? 0;
    }
    return pos;
  } else {
    crash(`Unsupported node ${el}`, getCursorOffset);
  }
}

export type FormatNumberOptions = {
  unit?: string;
  plusSign?: boolean;
  decimals?: number;
  digitsBeforePoint?: number;
};

export function formatNumber(x: number, options: FormatNumberOptions = {}) {
  const {
    unit = "",
    plusSign = false,
    decimals = 2,
    digitsBeforePoint = 1,
  } = options;
  const sign = x >= 0 ? (plusSign ? "+" : "") : "-";
  const factor = Math.pow(10, decimals);
  const rounded = Math.round(Math.abs(x) * factor) / factor;
  const [integer, fraction = ""] = rounded.toFixed(decimals).split(".");
  return `${sign}${integer.padStart(digitsBeforePoint, "0")}${
    decimals > 0 ? "." + fraction.padEnd(decimals, "0") : ""
  }${unit}`;
}

export function isEmpty(value: any): value is null | undefined {
  return value === undefined || value === null;
}

export function useDefaults<T extends Record<string, any>>(
  obj: Partial<T>,
  defaults: Readonly<T>,
): T {
  return new Proxy(obj as T, {
    get(target, prop) {
      if (prop in target) {
        return (target as any)[prop];
      } else {
        return defaults[prop as keyof T];
      }
    },
    set(target, prop, value) {
      (target as any)[prop] = value;
      return true;
    },
  });
}
