// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { LedDetector, type DetectionFrame } from "./auto-detect";

const detector = new LedDetector();
self.onmessage = ({ data }: MessageEvent<DetectionFrame>) => postMessage(detector.update(data));
