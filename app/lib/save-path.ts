// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { computed, onScopeDispose, ref, shallowRef } from "vue";
import type { SaveKind, SaveRunState } from "./save-run";
import { useAppConfig } from "./config.js";

/** Mirror the main process's per-app run in each renderer. */
export class SavePath {
  readonly ready: Promise<void>;
  private readonly run = shallowRef<SaveRunState>();

  get sequence() {
    return (this.run.value?.[this.kind] ?? 1).toString().padStart(4, "0");
  }

  get current_path() {
    return this.run.value?.directory ?? "";
  }

  private apply(state: SaveRunState) {
    // A slower initial read or commit reply can race a push from another window.
    if (!this.run.value || state.revision > this.run.value.revision) this.run.value = state;
  }

  constructor(public readonly namespace: string, private readonly kind: SaveKind) {
    const unsubscribe = globalThis.window?.foveaBridge?.onSaveRunChanged(state => this.apply(state));
    if (unsubscribe) onScopeDispose(unsubscribe);
    this.ready = (async () => {
      let base: string | undefined;
      try {
        base = (await useAppConfig()).default_save_dir || undefined;
      } catch {
        base = undefined;
      }
      this.apply(await window.foveaBridge.readSaveRun(base));
    })();
    // UI callers may await ready; retain a handler for controls that only observe the ref.
    void this.ready.catch(() => {});
  }

  /** Freeze the exact destination before asynchronous IO. Call commit only
   *  once the capture has saved or the recorder has accepted the request. */
  protected async destination(directory?: string, sequence?: string) {
    await this.ready;
    const base = directory?.trim() || this.current_path;
    if (!base) throw new Error("Save directory is not ready");
    const name = sequence ?? this.sequence;
    const edited = base !== this.current_path ? base : undefined;
    const path = await window.foveaBridge.resolvePath(base, name);
    return {
      path,
      commit: async () => this.apply(await window.foveaBridge.commitSaveRun({
        kind: this.kind, sequence: name, directory: edited,
      })),
    };
  }
}

/** Follow changes from the other window until the user edits a field.
 * Drafts stay local so cancelling a dialog cannot change the run. */
export function useSaveFields(save: SavePath) {
  const directoryDraft = ref<string>();
  const sequenceDraft = ref<string>();
  return {
    save_path: computed({
      get: () => directoryDraft.value ?? save.current_path,
      set: (value: string) => { directoryDraft.value = value; },
    }),
    sequence: computed({
      get: () => sequenceDraft.value ?? save.sequence,
      set: (value: string) => { sequenceDraft.value = value; },
    }),
  };
}
