// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// How a window's `state.key = value` becomes patches, and what it shows until they are answered.
// spec: docs/spec/orchestration/orchestrator-protocol.md#client
import { pathsOf, sameValue, valueAt, withValue } from "./state-patch";

/** true: one patch at a time, edits made meanwhile merge by path and follow its answer.
 *  false: every edit leaves at once. */
const ONE_IN_FLIGHT = true;

/** What an assignment sends: a single value always, of an object the values that differ from those `shown`. */
export function assignment(defaults: unknown, key: string, shown: unknown, value: unknown): Record<string, unknown> {
  const paths = pathsOf(defaults, value, key), now = { [key]: shown };
  return Object.fromEntries(paths.filter(([path, next]) => path === key || !sameValue(next, valueAt(now, path))));
}

type Edit = { value: unknown };

export interface StateWriter {
  write(set: Record<string, unknown>): void;
  /** Sends what waits, before a command that relies on it. */
  flush(): void;
  /** The window goes: what waits and what still comes leaves at once. */
  close(): void;
  /** `value`, the session's own of `key`, with the edits it has not answered. */
  shown(key: string, value: unknown): unknown;
}

/** `answered` names the keys whose edits the session took or refused: from then on its value shows. */
export function stateWriter(
  send: (set: Record<string, unknown>) => Promise<unknown>,
  answered: (keys: string[]) => void,
  oneInFlight = ONE_IN_FLIGHT,
): StateWriter {
  /** The newest edit of each path without an answer; of these, `waiting` has not been sent. */
  const edits = new Map<string, Edit>();
  let waiting = new Map<string, Edit>(), inFlight = 0;

  function flush(): void {
    if (!waiting.size) return;
    const sent = waiting;
    waiting = new Map();
    inFlight++;
    const done = () => {
      inFlight--;
      for (const [path, edit] of sent) if (edits.get(path) === edit) edits.delete(path);
      answered([...new Set([...sent.keys()].map((path) => path.split(".")[0]!))]);
      if (!inFlight) flush();
    };
    send(Object.fromEntries([...sent].map(([path, { value }]) => [path, value]))).then(done, done);
  }

  return {
    write(set) {
      for (const [path, value] of Object.entries(set)) {
        const edit = { value };
        edits.set(path, edit);
        waiting.set(path, edit);
      }
      if (!oneInFlight || !inFlight) flush();
    },
    flush,
    close() {
      oneInFlight = false;
      flush();
    },
    shown(key, value) {
      let state = { [key]: value };
      for (const [path, edit] of edits) if (path === key || path.startsWith(`${key}.`)) state = withValue(state, path, edit.value);
      return state[key];
    },
  };
}
