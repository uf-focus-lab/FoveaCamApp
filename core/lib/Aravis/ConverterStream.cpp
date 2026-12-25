// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Aravis.attachCameraPipe(camera, pipeId): a converter thread per camera and
// target format, offered into its pipe while the pipe has consumers.

#include <string_view>

#include <napi-helper.h>

#include "Brick.h"

using namespace Napi;

namespace Arv {

static Napi::Object statsToJs(Napi::Env env,
                              const std::vector<std::pair<std::string, Meter::StreamStat>> &v) {
  auto m = Napi::Object::New(env);
  for (const auto &[k, st] : v) {
    auto so = Napi::Object::New(env);
    so.Set("count", Napi::Number::New(env, static_cast<double>(st.count)));
    so.Set("ratePerSec", Napi::Number::New(env, st.ratePerSec));
    so.Set("maxIntervalMs", Napi::Number::New(env, st.maxIntervalMs));
    m.Set(k, so);
  }
  return m;
}
Napi::Value meterSnapshotToJs(Napi::Env env, const Meter::Snapshot &s) {
  auto o = Napi::Object::New(env);
  o.Set("name", Napi::String::New(env, s.name));
  // FULL `WorkloadSnapshot` schema (window + drops), matching Pipe.cpp's
  // `snapshotToObject` — the graph/profiler consume these rows through the
  // same typed path as pipe meters, so the `drops` object must be present. The
  // flat `uptimeMs`/`dropTotal` stay for the published tracker-probe d.ts.
  auto window = Napi::Object::New(env);
  window.Set("startedAt", Napi::Number::New(env, static_cast<double>(s.startedAtMs)));
  window.Set("snapshotAt", Napi::Number::New(env, static_cast<double>(s.snapshotAtMs)));
  window.Set("uptimeMs", Napi::Number::New(env, static_cast<double>(s.uptimeMs)));
  o.Set("window", window);
  o.Set("uptimeMs", Napi::Number::New(env, static_cast<double>(s.uptimeMs)));
  o.Set("utilization", Napi::Number::New(env, s.utilization));
  o.Set("busyMs", Napi::Number::New(env, s.busyMs));
  auto drops = Napi::Object::New(env);
  const double uptimeSec = static_cast<double>(s.uptimeMs) / 1000.0;
  drops.Set("total", Napi::Number::New(env, static_cast<double>(s.dropTotal)));
  drops.Set("ratePerSec",
            Napi::Number::New(env, uptimeSec > 0
                                       ? static_cast<double>(s.dropTotal) / uptimeSec
                                       : 0.0));
  drops.Set("byReason", Napi::Object::New(env));
  o.Set("drops", drops);
  o.Set("dropTotal", Napi::Number::New(env, static_cast<double>(s.dropTotal)));
  o.Set("inputs", statsToJs(env, s.inputs));
  o.Set("outputs", statsToJs(env, s.outputs));
  // FIFO-input queue metering: present ONLY for a brick whose meter recorded a
  // depth sample (the undistort FIFO chain); ABSENT for Leaky bricks so the
  // fold keeps its lossy/drops behavior.
  if (s.hasQueue) {
    auto q = Napi::Object::New(env);
    q.Set("depth", Napi::Number::New(env, static_cast<double>(s.queueDepth)));
    q.Set("highWater",
          Napi::Number::New(env, static_cast<double>(s.queueHighWater)));
    q.Set("capacity",
          Napi::Number::New(env, static_cast<double>(s.queueCapacity)));
    o.Set("queue", q);
  }
  if (s.dispatch.frames) {
    const auto copies = [&](Meter::CopyTo to) {
      const auto &stat = s.dispatch.copies[static_cast<uint32_t>(to)];
      auto c = Napi::Object::New(env);
      c.Set("count", Napi::Number::New(env, static_cast<double>(stat.count)));
      c.Set("bytes", Napi::Number::New(env, static_cast<double>(stat.bytes)));
      c.Set("ms", Napi::Number::New(env, stat.ms));
      return c;
    };
    auto d = Napi::Object::New(env);
    d.Set("frames", Napi::Number::New(env, static_cast<double>(s.dispatch.frames)));
    d.Set("taps", Napi::Number::New(env, static_cast<double>(s.dispatch.taps)));
    d.Set("totalMs", Napi::Number::New(env, s.dispatch.totalMs));
    d.Set("waitMs", Napi::Number::New(env, s.dispatch.waitMs));
    d.Set("tap", copies(Meter::CopyTo::Tap));
    d.Set("ring", copies(Meter::CopyTo::Ring));
    d.Set("record", copies(Meter::CopyTo::Record));
    o.Set("dispatch", d);
  }
  if (s.frameAge.count) {
    auto a = Napi::Object::New(env);
    a.Set("count", Napi::Number::New(env, static_cast<double>(s.frameAge.count)));
    a.Set("lastMs", Napi::Number::New(env, s.frameAge.lastMs));
    a.Set("meanMs", Napi::Number::New(env, s.frameAge.meanMs));
    a.Set("maxMs", Napi::Number::New(env, s.frameAge.maxMs));
    o.Set("frameAge", a);
  }
  return o;
}

Brick::Ptr makeConvertBrick(const BrickAttach &a) {
  auto camera = convert<Arv::Camera::Ptr>(a.camera);
  auto converter = ConverterStream::create(
      Arv::Stream::get(camera), convert<PixelFormat>(a.spec.pixelFormat), a.id);
  std::string dtype = "U8";
  try {
    dtype = dtypeOf(convert<PixelFormat>(converter->sourceFormat()));
  } catch (...) {
  }
  Brick::Input input{converter->sourceId(), "frame", -1,
                     converter->sourceFormat(), dtype};
  return std::make_shared<StreamBrick<ConverterStream>>(
      a.id, "convert", std::vector<Brick::Input>{input},
      std::move(converter), a.spec);
}

// Test-only: restrict discovery and acquisition to Aravis's built-in fake.
FN(enableFakeCamera) {
  for (unsigned int i = 0; i < arv_get_n_interfaces(); ++i) {
    const char *id = arv_get_interface_id(i);
    if (std::string_view(id) != "Fake")
      arv_disable_interface(id);
  }
  arv_enable_interface("Fake");
  return info.Env().Undefined();
}

} // namespace Arv
