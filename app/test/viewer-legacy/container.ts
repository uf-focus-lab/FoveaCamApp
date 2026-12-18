import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McapWriter } from "@mcap/core";
import { SESSION_METADATA_NAME } from "@orchestrator/recorder/schema";

export type ContainerSpec = {
  channels: { topic: string; messageEncoding: string; metadata: Record<string, string> }[];
  frames: [topic: string, sequence: number, logTime: string][];
  attachments: Record<string, unknown[]>;
  /** Omitted: no session record, as in early recordings. */
  session?: Record<string, string>;
  chunkSize?: number;
};

const encoder = new TextEncoder();
const roots: string[] = [];

export const ndjson = (rows: unknown[]) => encoder.encode(rows.map(row => JSON.stringify(row)).join("\n"));

export async function removeContainers() {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
}

/** A recording with one-byte frame payloads and the given metadata. */
export async function writeContainer(spec: ContainerSpec): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "foveacam-legacy-"));
  roots.push(dir);
  const path = join(dir, "recording.fcap");
  const file = await open(path, "w");
  let position = 0n;
  const writer = new McapWriter({
    ...(spec.chunkSize !== undefined && { chunkSize: spec.chunkSize }),
    writable: {
      async write(data) {
        await file.writeFile(data);
        position += BigInt(data.byteLength);
      },
      position: () => position,
    },
  });
  try {
    await writer.start({ profile: "fovea", library: "legacy fixture" });
    const schemaId = await writer.registerSchema({ name: "fixture", encoding: "jsonschema", data: encoder.encode("{}") });
    const ids = new Map<string, number>();
    for (const channel of spec.channels) {
      ids.set(channel.topic, await writer.registerChannel({
        topic: channel.topic, schemaId, messageEncoding: channel.messageEncoding,
        metadata: new Map(Object.entries(channel.metadata)),
      }));
    }
    for (const [topic, sequence, logTime] of spec.frames) {
      const time = BigInt(logTime);
      await writer.addMessage({
        channelId: ids.get(topic)!, sequence, logTime: time, publishTime: time, data: new Uint8Array([sequence & 0xff]),
      });
    }
    for (const [name, rows] of Object.entries(spec.attachments))
      await writer.addAttachment({ name, mediaType: "application/x-ndjson", logTime: 1n, createTime: 1n, data: ndjson(rows) });
    if (spec.session)
      await writer.addMetadata({ name: SESSION_METADATA_NAME, metadata: new Map(Object.entries(spec.session)) });
    await writer.end();
  } finally {
    await file.close();
  }
  return path;
}
