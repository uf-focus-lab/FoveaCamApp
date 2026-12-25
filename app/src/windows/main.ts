// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The one script of every entry HTML, which names its window in `<html data-entry>`.
import { bootEntry } from "./boot-entry";

void bootEntry(document.documentElement.dataset.entry!);
