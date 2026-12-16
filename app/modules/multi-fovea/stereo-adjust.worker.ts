// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { matchStereo, type StereoStrip } from "./stereo-match";

self.onmessage = ({ data }: MessageEvent<StereoStrip>) => postMessage(matchStereo(data));
