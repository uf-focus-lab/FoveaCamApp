// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Preload of the windows that show rings: the shared bridge and a surface worker with
// the ring reader. Self-contained: built in its own build pass.
import path from "node:path";
import { installBridge } from "./preload-bridge";
import { installSurface } from "./preload-surface";

// Emitted as CommonJS, so the module wrapper's own `require` exists at runtime.
declare const require: NodeRequire;

const reader = `electron-${process.versions.electron}-${process.arch}-shm-reader.node`;
const grants = installSurface({ reader: path.join(path.dirname(require.resolve("core")), ".bin", reader) });
installBridge({ grants });
