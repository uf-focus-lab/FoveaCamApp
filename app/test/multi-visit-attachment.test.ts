// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McapIndexedReader, McapWriter } from "@mcap/core";
import { expect, it } from "vitest";
import { embedVisitJournal, mcapReadable, visitAttachments } from "@modules/multi-fovea/visit-attachment";

it("preserves a native recording on an incomplete append and embeds large journals without splitting JSON lines", async () => {
  const dir = await mkdtemp(join(tmpdir(), "visit-attachment-"));
  const container = join(dir, "run.fcap");
  const journal = container + ".visits.jsonl";
  try {
    const buffers: Buffer[] = [];
    const writer = new McapWriter({ writable: {
      write: async buf => buffers.push(Buffer.from(buf)),
      position: () => BigInt(buffers.reduce((n, b) => n + b.length, 0)),
    } });
    await writer.start({ profile: "", library: "test" });
    const id = await writer.registerChannel({ topic: "left", schemaId: 0, messageEncoding: "raw", metadata: new Map() });
    await writer.addMessage({ channelId: id, sequence: 123, logTime: 100n, publishTime: 100n, data: Buffer.from([12, 34]) });
    await writer.end();
    const initial = Buffer.concat(buffers);
    await writeFile(container, initial);
    const checkpoint = JSON.stringify({ kind: "checkpoint", label: "測試" }) + "\n";
    const bad = checkpoint + '{"kind":"end"';
    await writeFile(journal, bad);
    await expect(embedVisitJournal(container, journal)).rejects.toThrow("Incomplete");
    expect((await readFile(container)).equals(initial)).toBe(true);
    expect(await readFile(journal, "utf8")).toEqual(bad);

    const data = checkpoint + ('{"kind":"recorded","tNs":"329985378925"}\n').repeat(110_000) + '{"kind":"end"}\n';
    await writeFile(journal, data);
    const size = await embedVisitJournal(container, journal);
    expect(await readdir(dir)).toEqual(["run.fcap"]);
    const file = await open(container, "r");
    try {
      expect((await file.stat()).size).toBe(size);
      const reader = await McapIndexedReader.Initialize({ readable: mcapReadable(file) });
      expect(reader.statistics?.attachmentCount).toBe(2);
      const pieces = [];
      for await (const part of visitAttachments(reader)) {
        expect(part.at(-1)).toBe(10);
        pieces.push(Buffer.from(part));
      }
      expect(Buffer.concat(pieces).equals(Buffer.from(data))).toBe(true);
      const messages = [];
      for await (const message of reader.readMessages()) messages.push(message.sequence);
      expect(messages).toEqual([123]);
    } finally {
      await file.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
