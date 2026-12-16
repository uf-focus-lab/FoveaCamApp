// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { createHash } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { McapIndexedReader, McapWriter } from "@mcap/core";

import { mediaType, partName, visitAttachments } from "./visit-data";
export { visitAttachments } from "./visit-data";

const PART_BYTES = 4 * 1024 * 1024;

export function mcapReadable(file: FileHandle) {
  return {
    size: async () => BigInt((await file.stat()).size),
    async read(offset: bigint, length: bigint) {
      const buf = Buffer.allocUnsafe(Number(length));
      let read = 0;
      while (read < buf.length) {
        const { bytesRead } = await file.read(buf, read, buf.length - read, Number(offset) + read);
        if (!bytesRead) throw new Error("Unexpected end of recording");
        read += bytesRead;
      }
      return buf;
    },
  };
}

async function* parts(file: FileHandle) {
  let pending: Buffer = Buffer.alloc(0);
  for await (const chunk of file.createReadStream({ highWaterMark: PART_BYTES, autoClose: false })) {
    const data = pending.length ? Buffer.concat([pending, chunk]) : chunk as Buffer;
    const end = data.lastIndexOf(10) + 1;
    if (!end) throw new Error("Oversized visit journal entry");
    yield data.subarray(0, end);
    pending = data.subarray(end);
  }
  if (pending.length) throw new Error("Incomplete visit journal entry");
}

/** Only the MCAP DataEnd and summary change. Keep them until the replacement
 *  index and attachment bytes have been read back successfully. */
export async function embedVisitJournal(container: string, path: string) {
  const file = await open(container, "r+");
  const readable = mcapReadable(file);
  let cursor = 0n;
  let saved: { offset: bigint; tail: Buffer } | undefined;
  async function write(buf: Uint8Array) {
    let written = 0;
    while (written < buf.length) {
      const { bytesWritten } = await file.write(buf, written, buf.length - written, Number(cursor));
      if (!bytesWritten) throw new Error("Unable to write visit journal");
      written += bytesWritten;
      cursor += BigInt(bytesWritten);
    }
  }
  try {
    const writer = await McapWriter.InitializeForAppending({
      ...readable,
      position: () => cursor,
      seek: async pos => { cursor = pos; },
      truncate: async () => {
        saved = { offset: cursor, tail: await readable.read(cursor, await readable.size() - cursor) };
      },
      write,
    }, {});
    const createTime = BigInt(Date.now()) * 1_000_000n;
    const logTime = writer.statistics?.messageEndTime ?? createTime;
    const source = createHash("sha256");
    const journal = await open(path, "r");
    let index = 0;
    try {
      for await (const data of parts(journal)) {
        source.update(data);
        await writer.addAttachment({ name: partName(index++), mediaType, logTime, createTime, data });
      }
    } finally {
      await journal.close();
    }
    await writer.end();
    await file.truncate(Number(cursor));
    await file.sync();
    const reader = await McapIndexedReader.Initialize({ readable });
    const embedded = createHash("sha256");
    for await (const data of visitAttachments(reader)) embedded.update(data);
    if (!embedded.digest().equals(source.digest())) throw new Error("Visit journal verification failed");
  } catch (error) {
    if (saved) {
      cursor = saved.offset;
      await write(saved.tail);
      await file.truncate(Number(cursor));
      await file.sync();
    }
    throw error;
  } finally {
    await file.close();
  }
  await unlink(path);
  return Number(cursor);
}
