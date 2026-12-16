import type { InjectionKey, Ref } from "vue";
import type { DecoderInspectorLayout } from "@lib/windows";

/** A containing window can supply chrome while retaining the renderer's toolbar. */
export const demoChromeMode: InjectionKey<"toolbar" | "content"> = Symbol("demo chrome");
export const demoChromeHeight = 34;

export type DebugSaveAction = {
  run: () => void;
  disabled: Readonly<Ref<boolean>>;
  title?: Readonly<Ref<string>>;
};

export const debugWindowChrome: InjectionKey<{
  registerSave(action: DebugSaveAction): () => void;
  fitInspector(layout: DecoderInspectorLayout): void;
}> = Symbol("debug window chrome");
