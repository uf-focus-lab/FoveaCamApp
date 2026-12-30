// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { useMainCopy } from "./useMainCopy";

/** The enumerate-only probe's camera list, null before its first. */
export const useProbeCameras = () => useMainCopy(window.foveaBridge.onProbeCameras, window.foveaBridge.getProbeCameras);
