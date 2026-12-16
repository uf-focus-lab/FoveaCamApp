// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { getDateTimeString } from "@lib/util/string";

export type SaveKind = "capture" | "recording";
export type SaveRunState = {
  directory: string;
  capture: number;
  recording: number;
  revision: number;
};
export type SaveRunCommit = {
  kind: SaveKind;
  sequence: string;
  /** Only send an explicit directory edit. A slow save must not undo a
   *  newer choice made in another window. */
  directory?: string;
};

/** Owned by the sub-app window. Reopening a preview joins the same run.
 * Capture folders and .fcap files have independent number spaces. */
export function createSaveRun(
  appId: string,
  resolveDirectory: (folder: string, base?: string) => string,
  now = new Date(),
) {
  const folder = `${getDateTimeString(now)}.${appId}`;
  let state: SaveRunState | undefined;
  const listeners = new Set<(state: SaveRunState) => void>();

  return {
    async readSaveRun(base?: string): Promise<SaveRunState> {
      return state ??= {
        directory: resolveDirectory(folder, base),
        capture: 1, recording: 1, revision: 0,
      };
    },
    async commitSaveRun({ kind, sequence, directory }: SaveRunCommit): Promise<SaveRunState> {
      if (!state) throw new Error("Save run is not ready");
      if (kind !== "capture" && kind !== "recording") throw new Error("Invalid save kind");
      const next = /^\d+$/.test(sequence) ? Number(sequence) + 1 : NaN;
      state = {
        ...state,
        directory: directory?.trim() || state.directory,
        [kind]: Number.isSafeInteger(next) ? next : state[kind],
        revision: state.revision + 1,
      };
      for (const listener of listeners) listener(state);
      return state;
    },
    onSaveRunChanged(listener: (state: SaveRunState) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
