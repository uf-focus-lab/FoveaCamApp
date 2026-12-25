// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { DynamicsFrame, DynamicsRaster, DynamicsSource } from "./types";
import type { PulseSettings, PulseBatch } from "./clock";
import { openHelper } from "@lib/surface/client";

export async function openDynamics(): Promise<DynamicsSource | null> {
  const file = await new Promise<File | null>(resolve => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".fcap";
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.oncancel = () => resolve(null);
    input.click();
  });
  if (!file) return null;

  const worker = openHelper("dynamics-reader");
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>();
  let sequence = 0;
  let closed = "";
  function close(reason = "Recording closed") {
    closed = reason;
    worker.terminate();
    for (const request of pending.values()) request.reject(new Error(reason));
    pending.clear();
  }
  worker.onerror = event => close(event.message);
  worker.onmessage = ({ data: { id, result, error } }) => {
    const request = pending.get(id);
    pending.delete(id);
    if (error) request?.reject(new Error(error));
    else request?.resolve(result);
  };
  function read<T>(request: File | number | PulseSettings) {
    if (closed) return Promise.reject<T>(new Error(closed));
    const id = ++sequence;
    const response = Promise.withResolvers<unknown>();
    pending.set(id, response);
    worker.postMessage({ id, request });
    return response.promise as Promise<T>;
  }
  try {
    const frames = await read<DynamicsFrame[]>(file);
    return { name: file.name, frames, load: i => read<DynamicsRaster>(i),
      recover: settings => read<PulseBatch>(settings), close };
  } catch (error) {
    close();
    throw error;
  }
}
