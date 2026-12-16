// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "ConverterStream.h"

namespace Arv {

// NAPI-thread lookup, in undistort / convert / fovea / scale order.
ChainedStream::Source findConvertedFrameSource(const std::string &pipeId);

} // namespace Arv
