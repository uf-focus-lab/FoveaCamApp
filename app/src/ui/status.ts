// One state vocabulary for glyphs, run buttons and the status line.
/** `decide`: an open choice the operator must make, never a failure. */
export type Status = "idle" | "pending" | "ok" | "warning" | "fault" | "decide";

export const STATUS_ICON: Record<Status, string | null> = {
  idle: null,
  pending: null,
  ok: "check",
  warning: "warning",
  fault: "error",
  decide: "arrow-swap",
};

export const STATUS_TONE: Record<Status, string> = {
  idle: "var(--text-faint)",
  pending: "var(--text-muted)",
  ok: "var(--ok)",
  warning: "var(--warn)",
  fault: "var(--danger-text)",
  decide: "var(--decide)",
};

export type RunPhase = "idle" | "starting" | "running" | "warning" | "fault";

export const RUN: Record<RunPhase, { icon: string | null; tone: string; action: "start" | "stop" | "retry" | null }> = {
  idle: { icon: "play", tone: "var(--text)", action: "start" },
  starting: { icon: null, tone: STATUS_TONE.pending, action: null },
  running: { icon: "stop", tone: STATUS_TONE.ok, action: "stop" },
  warning: { icon: STATUS_ICON.warning, tone: STATUS_TONE.warning, action: "retry" },
  fault: { icon: STATUS_ICON.fault, tone: STATUS_TONE.fault, action: null },
};
