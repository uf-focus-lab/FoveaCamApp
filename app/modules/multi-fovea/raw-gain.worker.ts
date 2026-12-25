// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { serve } from "@lib/surface/helper-port";
import { renderBayerRG12p, type RawGainInput } from "./raw-gain-kernel";

serve<RawGainInput>((input, reply) => {
  const result = renderBayerRG12p(input);
  reply(result, [result.rgba]);
});
