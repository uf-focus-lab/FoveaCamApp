// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Where captures requested by an accessory are saved: numbered folders under
// `<default save folder>/<time of the first capture>.<app>.connector`.

import { join } from "node:path";
import { resolveDefaultSavePath } from "@lib/util/fs";
import { getDateTimeString } from "@lib/util/string";
import { read } from "@orchestrator/store-hub";

/** `<default save folder>/<now>.<name>`. */
export async function newSaveFolder(name: string): Promise<string> {
  const config = await read<{ default_save_dir?: string }>(["config"], {});
  return resolveDefaultSavePath(`${getDateTimeString()}.${name}`, config.default_save_dir);
}

/** Returns the path for the next capture. */
export function connectorSaveDirectory(app: string): () => Promise<string> {
  let folder: Promise<string> | undefined;
  let count = 0;
  return async () => {
    const number = String(++count).padStart(4, "0");
    folder ??= newSaveFolder(`${app}.connector`).catch(error => {
      folder = undefined;
      throw error;
    });
    return join(await folder, number);
  };
}
