// The window's one status line. A fault stays until its source clears it; a
// notice expires on its own. The newest fault wins over every notice.
import { computed, reactive } from "vue";
import type { Status } from "@src/ui/status";

export type StatusEntry = { level: Status; text: string; source: string };

const NOTICE_MS = 4000;
const entries = reactive(new Map<string, StatusEntry & { at: number }>());
const timers = new Map<string, ReturnType<typeof setTimeout>>();
let sequence = 0;

function clear(source: string): void {
  clearTimeout(timers.get(source));
  timers.delete(source);
  entries.delete(source);
}

function set(entry: StatusEntry): void {
  clear(entry.source);
  entries.set(entry.source, { ...entry, at: ++sequence });
  if (entry.level !== "fault" && entry.level !== "pending") {
    timers.set(entry.source, setTimeout(() => clear(entry.source), NOTICE_MS));
  }
}

const current = computed<StatusEntry | null>(() => {
  let best: (StatusEntry & { at: number }) | null = null;
  for (const e of entries.values()) {
    const rank = (x: StatusEntry) => (x.level === "fault" ? 1 : 0);
    if (!best || rank(e) > rank(best) || (rank(e) === rank(best) && e.at > best.at)) best = e;
  }
  return best && { level: best.level, text: best.text, source: best.source };
});

export function useStatus() {
  return { current, set, clear };
}
