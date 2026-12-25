// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Preload of every window that shows no live picture: the bridge and nothing else, in a
// sandboxed process. Its own build pass (see preload-bridge.ts).
import { installBridge } from "./preload-bridge";

installBridge();
