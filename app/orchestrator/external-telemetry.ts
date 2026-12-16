import {
  createInstanceTelemetryClient, MAX_TELEMETRY_SELECTION,
  type InstanceTelemetryClient, type InstanceTelemetryUpdate, type TelemetrySeed,
} from "../lib/telemetry/instance.js";
import { BLINKCODE_STRIP_TOPICS } from "../lib/telemetry/blinkcode.js";
import { report } from "./diagnostics.js";
import { hostNowNs } from "./time-align.js";

const parent = process.parentPort;
const client = createInstanceTelemetryClient({
  instanceId: process.env.FOVEA_INSTANCE_ID ?? "local",
  post(message) {
    if (!parent) throw new Error("Main telemetry authority is unavailable");
    parent.postMessage(message);
  },
  onListenerError(error) { report("external telemetry", String(error), "warning"); },
});
parent?.on("message", ({ data }) => client.receive(data));

/** Shared main-owned telemetry, as seen from this app instance. */
export const externalTelemetry = client;

export interface ExternalTelemetrySelection {
  client: InstanceTelemetryClient;
  /** Command-time topics or direct-child selectors; an empty selection skips attachment. */
  topics(): readonly string[];
}

export const blinkCodeTelemetry: ExternalTelemetrySelection = {
  client: externalTelemetry,
  topics: () => [BLINKCODE_STRIP_TOPICS],
};

export const defaultCaptureTelemetry = parent ? blinkCodeTelemetry : undefined;

export function selectedTelemetryTopics(selection?: ExternalTelemetrySelection): string[] {
  const topics = [...new Set(selection?.topics() ?? [])];
  if (topics.length > MAX_TELEMETRY_SELECTION)
    throw new Error("Too many selected external telemetry topics");
  return topics;
}

export interface CaptureTelemetryResource {
  indexed: boolean;
  snapshot: {
    version: number;
    mode: "shot" | "preview" | "inspection" | "checker";
    tag: number | null;
    instanceId: string;
    requestedAt: number;
    requestedAtSteadyNs: string;
  } & ({ selection: TelemetrySeed[]; topics?: string[] } | { topics: string[]; error: string });
}

export function captureTelemetryResource(
  selection: ExternalTelemetrySelection | undefined,
  mode: CaptureTelemetryResource["snapshot"]["mode"],
  tag?: number,
): Promise<CaptureTelemetryResource> | undefined {
  const topics = selectedTelemetryTopics(selection);
  if (!selection || !topics.length) return;
  const { client } = selection;
  const snapshot = {
    version: 1, mode, tag: tag ?? null, instanceId: client.instanceId,
    requestedAt: Date.now(), requestedAtSteadyNs: hostNowNs().toString(),
  };
  const indexed = tag !== undefined;
  return client.snapshot(topics).then(
    selection => ({ indexed, snapshot: { ...snapshot, selection, ...(!selection.length ? { topics } : {}) } }),
    (error: Error) => ({ indexed, snapshot: { ...snapshot, topics, error: error.message } }),
  );
}

/** Subscribe with an atomic seed; stop intake and drain pending IPC before the
 *  native node finalizes. The recorder supplies the container's axis timestamp. */
export function startRecordingTelemetry(
  client: InstanceTelemetryClient,
  topics: readonly string[],
  post: (document: object) => void,
): () => Promise<void> {
  function write(topic: string, document: object) {
    post({
      version: 1, topic, instanceId: client.instanceId,
      observedAtSteadyNs: hostNowNs().toString(), ...document,
    });
  }
  function unavailable(topic: string, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    write(topic, { kind: "unavailable", error: message });
    report("external telemetry", topic + ": " + message, "warning");
  }
  const watches = topics.map(topic => {
    const writeUpdate = (update: InstanceTelemetryUpdate) =>
      write(update.kind === "entry" ? update.entry.topic : update.topic, update);
    const watch = topic.endsWith("/*") ? client.watchFamily(topic, writeUpdate) : client.watch(topic, writeUpdate);
    const seeded = watch.ready.then(
      initial => {
        for (const seed of Array.isArray(initial) ? initial : [initial])
          write(seed.topic, { kind: "seed", ...seed });
        return true;
      },
      error => {
        unavailable(topic, error);
        return false;
      },
    );
    return { topic, watch, seeded };
  });
  return async () => {
    await Promise.all(watches.map(async ({ topic, watch, seeded }) => {
      if (!await seeded) return;
      try { await watch.finish(); }
      catch (error) { unavailable(topic, error); }
    }));
  };
}
