// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "ConvertedFrameSource.h"
#include "FoveaStream.h"
#include "ScaleStream.h"
#include "UndistortStream.h"

namespace Arv {

ChainedStream::Source findConvertedFrameSource(const std::string &pipeId) {
  if (auto source = findUndistort(pipeId))
    return source;
  if (auto source = findConverter(pipeId))
    return source;
  if (auto source = findFovea(pipeId))
    return source;
  return findScale(pipeId);
}

} // namespace Arv
