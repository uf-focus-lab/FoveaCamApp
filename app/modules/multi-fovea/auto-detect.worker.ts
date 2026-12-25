// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { serve } from "@lib/surface/helper-port";
import { LedDetector, type DetectionFrame } from "./auto-detect";

const detector = new LedDetector();
serve<DetectionFrame>((frame, reply) => reply(detector.update(frame)));
