// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { serve } from "@lib/surface/helper-port";
import { matchRasters, type MatchRequest } from "./match-rasters";

serve<MatchRequest>((request, reply) => reply(matchRasters(request)));
