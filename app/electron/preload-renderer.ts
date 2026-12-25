// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Preload of the windows that show rings: the shared bridge and where the ring
// reader addon is, which the window's surface worker loads. Self-contained: built
// in its own build pass.
import path from "node:path";
import { contextBridge } from "electron";
import { installBridge } from "./preload-bridge";

// Emitted as CommonJS, so the module wrapper's own `require` exists at runtime.
declare const require: NodeRequire;

const reader = `electron-${process.versions.electron}-${process.arch}-shm-reader.node`;
contextBridge.exposeInMainWorld("foveaRingReader", path.join(path.dirname(require.resolve("core")), ".bin", reader));

installBridge();
