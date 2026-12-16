export type TelemetryJson = null | boolean | number | string | TelemetryJson[] | { [key: string]: TelemetryJson };

export interface TelemetryServerConfig {
  port: number;
  lan: boolean;
  trustLan: boolean;
}

export const DEFAULT_TELEMETRY_CONFIG: TelemetryServerConfig = {
  port: 0,
  lan: false,
  trustLan: true,
};

export interface TelemetryStatus {
  state: "stopped" | "listening" | "error";
  config: TelemetryServerConfig;
  port: number | null;
  host: string | null;
  addresses: string[];
  error: string | null;
}

export interface TelemetryConnection {
  httpUrl: string;
  wsUrl: string;
  trustLan: boolean;
  serverId: string;
  /** Compatibility marker used by older clients when no authentication is required. */
  token?: "trusted-lan";
}

export interface TelemetryPairedClient {
  id: string;
  name: string;
  fingerprint: string;
  pairedAt: number;
}

export interface TelemetryPairingRequest {
  id: string;
  clientId: string;
  name: string;
  fingerprint: string;
  requestedAt: number;
  expiresAt: number;
  address: string;
  origin: string | null;
}

export interface TelemetryPairingSnapshot {
  pending: TelemetryPairingRequest[];
  clients: TelemetryPairedClient[];
  storageError: string | null;
}

export interface TelemetryPublication<P extends TelemetryJson = TelemetryJson> {
  payload: P;
  metadata?: { [key: string]: TelemetryJson };
  /** Publisher's wall clock in milliseconds since the Unix epoch. */
  publishedAt?: number;
}

export interface TelemetrySource {
  transport: "http" | "ws" | "app";
  peer?: string;
  origin?: string;
  connectionId?: string;
  instanceId?: string;
  clientId?: string;
  clientName?: string;
}

export interface TelemetryEntry<P extends TelemetryJson = TelemetryJson> extends TelemetryPublication<P> {
  epoch: string;
  seq: number;
  topic: string;
  receivedAt: number;
  source: TelemetrySource;
}

export type TelemetryFilter = {
  /** Path inside the entry, e.g. ["payload", "kind"]. */
  path: (string | number)[];
} & ({ op: "exists" } | { op: "eq" | "ne" | "lt" | "lte" | "gt" | "gte"; value: null | boolean | number | string });

export interface TelemetryQuery {
  order?: "desc" | "asc";
  limit?: number;
  cursor?: number;
  after?: number;
  epoch?: string;
  through?: number;
  where?: TelemetryFilter[];
}

export interface TelemetryTopicSummary {
  topic: string;
  entries: number;
  oldestSeq: number | null;
  latestSeq: number | null;
  /** Retention or clear removed one or more entries at or below this sequence. */
  droppedThrough: number | null;
}

export interface TelemetryPage {
  epoch: string;
  through: number;
  topic: TelemetryTopicSummary;
  entries: TelemetryEntry[];
  nextCursor: number | null;
  gap: boolean;
}

export type TelemetryUpdate =
  | { kind: "entry"; entry: TelemetryEntry }
  | { kind: "clear"; epoch: string; seq: number; topic: string };

export interface TelemetryPeer {
  id: string;
  topic: string;
  connectedAt: number;
  address: string;
  origin: string | null;
  authenticationRequired: boolean;
  authenticated: boolean;
  clientId?: string;
  clientName?: string;
}

export interface TelemetryEvent {
  seq: number;
  at: number;
  direction: "rx" | "tx" | "system";
  op: string;
  topic?: string;
  entrySeq?: number;
  peer?: string;
  origin?: string;
  connectionId?: string;
  clientId?: string;
  clientName?: string;
  transport?: TelemetrySource["transport"];
  bytes?: number;
  detail?: string;
  hasData?: boolean;
}

export interface TelemetrySnapshot {
  status: TelemetryStatus;
  epoch: string;
  topics: TelemetryTopicSummary[];
  peers: TelemetryPeer[];
  events: TelemetryEvent[];
  pairing: TelemetryPairingSnapshot;
}
