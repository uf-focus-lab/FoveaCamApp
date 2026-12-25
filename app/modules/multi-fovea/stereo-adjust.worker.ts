// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { serve } from "@lib/surface/helper-port";
import { matchStereo, type StereoStrip } from "./stereo-match";
import { matchWide, type WideMatchInput } from "./wide-vergence-match";

serve<StereoStrip | WideMatchInput>((data, reply) =>
  reply("crop" in data ? { matches: matchWide(data) } : { match: matchStereo(data) }));
