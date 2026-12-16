// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Hardware-free frame sources for core tests, exported as `core.Testing`.
// Bricks resolve them by id like any other upstream.

#include <napi.h>

#include "ConverterStream.h"

namespace Arv::Testing {

void shutdown(napi_env env);
FrameSource findSource(const std::string &id);
void exportTo(Napi::Env env, Napi::Object &exports);

} // namespace Arv::Testing
