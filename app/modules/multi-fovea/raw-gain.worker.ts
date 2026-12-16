// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { renderBayerRG12p, type RawGainInput } from "./raw-gain-kernel";

self.onmessage = ({ data }: MessageEvent<RawGainInput>) => {
  const result = renderBayerRG12p(data);
  self.postMessage(result, { transfer: [result.rgba] });
};
