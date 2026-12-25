// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

/** A helper worker's side: answers each message of the page that opened it. */
export function serve<T>(handle: (data: T, reply: (message: unknown, transfer?: Transferable[]) => void) => unknown): void {
  addEventListener("message", ({ ports: [page] }) => {
    page!.onmessage = ({ data }: MessageEvent<T>) => handle(data, (message, transfer = []) => page!.postMessage(message, transfer));
  }, { once: true });
}
