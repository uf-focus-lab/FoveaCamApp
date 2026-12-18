// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { matchStereo, type StereoStrip } from "./stereo-match";
import { matchWide, type WideMatchInput } from "./wide-vergence-match";

self.onmessage = ({ data }: MessageEvent<StereoStrip | WideMatchInput>) => {
  postMessage("crop" in data ? { matches: matchWide(data) } : { match: matchStereo(data) });
};
