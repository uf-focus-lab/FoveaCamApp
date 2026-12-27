// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

#include <string_view>

#include <napi-helper.h>

#include "Brick.h"

namespace Arv {

namespace {

const Graph::Kind::Add convertKind{{
    .name = "convert",
    .ports = {{"frame", {"camera"}}},
    .make = [](const Graph::Build &a) -> Graph::Node::Ptr {
      auto converter = ConverterStream::create(cameraOf(a, 0).stream,
                                               convert<PixelFormat>(a.spec().pixelFormat), a.id);
      const auto format = converter->sourceFormat();
      std::string dtype = "U8";
      try {
        dtype = dtypeOf(convert<PixelFormat>(format));
      } catch (...) {
      }
      return std::make_shared<StreamBrick<ConverterStream>>(
          a, std::move(converter),
          std::vector<Graph::Node::Edge>{{a.inputs[0]->id, "frame", -1, format, dtype}});
    },
}};

} // namespace

// Test-only: restrict discovery and acquisition to Aravis's built-in fake,
// whose frames then carry host time as a calibrated camera's do; not so with
// `hostTime` false.
FN(enableFakeCamera) {
  for (unsigned int i = 0; i < arv_get_n_interfaces(); ++i) {
    const char *id = arv_get_interface_id(i);
    if (std::string_view(id) != "Fake")
      arv_disable_interface(id);
  }
  arv_enable_interface("Fake");
  const bool hostTime = info[0].IsUndefined() || info[0].ToBoolean();
  Camera::uncalibrated_offset_ns = hostTime ? steadyNowNs() - g_get_real_time() * 1000 : 0;
  return info.Env().Undefined();
}

} // namespace Arv
