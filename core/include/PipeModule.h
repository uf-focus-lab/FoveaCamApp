// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

#include <napi.h>

namespace Pipe {

/** Registers the `core.Pipe` surface (advertise/connect/disconnect/close/probe
 *  + the test `attachSynthetic`/`injectStall`) onto `exports`. */
void exportPipeNamespace(Napi::Env env, Napi::Object &exports);

} // namespace Pipe
