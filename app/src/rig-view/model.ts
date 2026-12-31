// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

/** Loads the model as a data URL: the page policy lets the page fetch nothing. */
export type RigModel = () => Promise<string>;

/** The private model, in a chunk of its own, where the build had the file; null in every other build. */
export function rigModel(
  files: Record<string, RigModel> = import.meta.glob<string>("../../assets/rig-model/duo.glb", { query: "?url&inline", import: "default" }),
): RigModel | null {
  return Object.values(files)[0] ?? null;
}
