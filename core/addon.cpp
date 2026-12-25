// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Platform.h"
#include <cstdlib>
#include <napi.h>
#include <thread>

#include "CoreObject.h"
#include "Dispatcher.h"
#include "Pipe.h"
#include "ShmRing.h"

namespace Arv {
namespace Bricks {
void exportTo(Napi::Env env, Napi::Object &aravis);
void shutdown(napi_env env);
}
namespace Testing {
void exportTo(Napi::Env env, Napi::Object &exports);
void shutdown(napi_env env);
}
Napi::Value enableFakeCamera(const Napi::CallbackInfo &info);
Napi::Value pushHomography(const Napi::CallbackInfo &info);
Napi::Value undistortStall(const Napi::CallbackInfo &info);
Napi::Value traceUndistort(const Napi::CallbackInfo &info);
Napi::Value undistortTrace(const Napi::CallbackInfo &info);
Napi::Value __paramRingSelfTest(const Napi::CallbackInfo &info);
Napi::Value steadyNowNsJs(const Napi::CallbackInfo &info);
Napi::Value clockStabilityAll(const Napi::CallbackInfo &info);
Napi::Value onClockMetrics(const Napi::CallbackInfo &info);
Napi::Value __clockCalSelfTest(const Napi::CallbackInfo &info);
Napi::Value __fireClockMetricsTest(const Napi::CallbackInfo &info);
}
// Consolidated NodeReport rows for every live native brick + pipe. Defined in
// core/src/Topology.cpp.
namespace Topology {
Napi::Value report(const Napi::CallbackInfo &info);
}

// Hardware-free teardown-race self-test (core/test/38). Churns Stream
// destruction against concurrent Subscriber closes; a crash mid-run is the
// pre-fix proof, a clean return is the post-fix soak. Defined in
// core/lib/Stream/StreamSelfTest.cpp. Not part of the public d.ts.
Napi::Value streamTeardownRaceSelfTest(const Napi::CallbackInfo &info);

// native-recorder: hand-rolled C++ MCAP writer conformance surface (core/test/
// 39). Test-only `__mcap*` root exports that drive Record::McapWriter with the
// same inputs fed to @mcap/core for a byte-for-byte comparison. The live
// recorder brick drives McapWriter in C++ (no NAPI per frame). Defined in
// core/src/Record.cpp. Not part of the public d.ts.
namespace Rec {
void shutdown(napi_env env);
Napi::Value __mcapOpen(const Napi::CallbackInfo &info);
Napi::Value __mcapRegisterSchema(const Napi::CallbackInfo &info);
Napi::Value __mcapRegisterChannel(const Napi::CallbackInfo &info);
Napi::Value __mcapAddMessage(const Napi::CallbackInfo &info);
Napi::Value __mcapAddMetadata(const Napi::CallbackInfo &info);
Napi::Value __mcapEnd(const Napi::CallbackInfo &info);
Napi::Value __mcapAbort(const Napi::CallbackInfo &info);
// Wave 2: the live RECORDER BRICK surface (`core.Recorder.*`) — the
// orchestrator's recorder-node host drives it; frames flow producer-tap →
// writer thread entirely in C++ (core/lib/Record/RecorderStream.cpp).
void exportRecorderNamespace(Napi::Env env, Napi::Object &exports);
} // namespace Rec

// Native crash-site tracing (teardown-hardening Task 3): std::set_terminate +
// SIGABRT/SIGSEGV/SIGBUS handlers that print a symbolicatable backtrace before
// re-raising (exit-code semantics preserved -> janitor still parks hardware).
// Called once at orchestrator boot. Defined in core/lib/utils/CrashHandler.cpp.
Napi::Value installCrashHandler(const Napi::CallbackInfo &info);

using namespace Napi;

bool DEBUGGER_CONNECTED = false;

static FN(cleanup) {
  Cleanup::clear(static_cast<napi_env>(info.Env()));
  return info.Env().Undefined();
}

static Object init(Env env, Object exports) {
  try {
    VERBOSE("Initializing core module (ENV=%p, PID=%d)",
            static_cast<napi_env>(env), getpid());
    Dispatcher::init(env);
    // Aravis Module
    auto Aravis = Object::New(env);
    CORE_OBJECT_EXPORT(CameraObject, env, Aravis);
    CORE_OBJECT_EXPORT(FrameObject, env, Aravis);
    Arv::Bricks::exportTo(env, Aravis);
    Cleanup::add(env, [raw = static_cast<napi_env>(env)] {
      Rec::shutdown(raw);
      Arv::Bricks::shutdown(raw);
      Pipe::PipeHub::instance().shutdown(raw);
      Arv::Testing::shutdown(raw);
    }, "pipeline registries");
    Arv::Testing::exportTo(env, exports);
    Aravis.Set("pushHomography", Function::New<Arv::pushHomography>(env, "pushHomography"));
    Aravis.Set("clockStabilityAll", Function::New<Arv::clockStabilityAll>(env, "clockStabilityAll"));
    Aravis.Set("onClockMetrics", Function::New<Arv::onClockMetrics>(env, "onClockMetrics"));
    auto testing = exports.Get("Testing").As<Object>();
    testing.Set("enableFakeCamera", Function::New<Arv::enableFakeCamera>(env, "enableFakeCamera"));
    testing.Set("undistortStall", Function::New<Arv::undistortStall>(env, "undistortStall"));
    testing.Set("traceUndistort", Function::New<Arv::traceUndistort>(env, "traceUndistort"));
    testing.Set("undistortTrace", Function::New<Arv::undistortTrace>(env, "undistortTrace"));
    testing.Set("__paramRingSelfTest", Function::New<Arv::__paramRingSelfTest>(env, "__paramRingSelfTest"));
    testing.Set("__clockCalSelfTest", Function::New<Arv::__clockCalSelfTest>(env, "__clockCalSelfTest"));
    testing.Set("__fireClockMetricsTest", Function::New<Arv::__fireClockMetricsTest>(env, "__fireClockMetricsTest"));
    exports.Set("Aravis", Aravis);
    // Controller Module
    auto Controller = Object::New(env);
    CORE_OBJECT_EXPORT(ControllerModule, env, Controller);
    exports.Set("Controller", Controller);
    auto Motion = Object::New(env);
    CORE_OBJECT_EXPORT(MotionModule, env, Motion);
    exports.Set("Motion", Motion);
    // Vision Module
    auto Vision = Object::New(env);
    CORE_OBJECT_EXPORT(MarkerDetectorObject, env, Vision);
    CORE_OBJECT_EXPORT(VisionNamespace, env, Vision);
    CORE_OBJECT_EXPORT(TargetNamespace, env, Vision);
    exports.Set("Vision", Vision);
    // Tracker Module
    auto Tracker = Object::New(env);
    CORE_OBJECT_EXPORT(TrackerNamespace, env, Tracker);
    exports.Set("Tracker", Tracker);
    // Regression Module
    CORE_OBJECT_EXPORT(RegressionObject, env, exports);
    // Geometry Module
    auto Geometry = Object::New(env);
    CORE_OBJECT_EXPORT(GeometryModule, env, Geometry);
    exports.Set("Geometry", Geometry);
    // Log Module
    auto Log = Object::New(env);
    CORE_OBJECT_EXPORT(LogModule, env, Log);
    exports.Set("Log", Log);
    // Shared-memory frame transport helpers
    auto Shm = Object::New(env);
    ShmRing::exportShmNamespace(env, Shm);
    exports.Set("Shm", Shm);
    // Producer/publisher pipe broker
    auto PipeNs = Object::New(env);
    Pipe::exportPipeNamespace(env, PipeNs);
    exports.Set("Pipe", PipeNs);
    // Consolidated node-topology reporting: one NodeReport[] for every live
    // native brick + advertised pipe.
    auto TopologyNs = Object::New(env);
    TopologyNs.Set("report", Function::New<Topology::report>(env, "report"));
    exports.Set("Topology", TopologyNs);
    // Native port/pipe substrate: registers the OutPort/InPort/PipeLink
    // CoreObjects + the hardware-free test hooks. Root-object-only namespace
    // (the Recorder precedent).
    {
      void exportPortNamespace(Napi::Env, Napi::Object &);
      auto PortNs = Object::New(env);
      exportPortNamespace(env, PortNs);
      exports.Set("Port", PortNs);
    }
    // Finalize
    // THE native host time authority: libc++ steady_clock
    // integer ns. Every clock-calibration offset is in THIS domain; JS
    // hostNowNs delegates here (hrtime is not guaranteed the same Darwin
    // clock domain — one authority only).
    exports.Set("steadyNowNs",
                Function::New<Arv::steadyNowNsJs>(env, "steadyNowNs"));
    // Test-only (core/test/38): hardware-free Stream teardown-race soak.
    exports.Set("__streamTeardownRaceSelfTest",
                Function::New<streamTeardownRaceSelfTest>(
                    env, "__streamTeardownRaceSelfTest"));
    // Test-only (core/test/39): hand-rolled MCAP writer conformance surface.
    exports.Set("__mcapOpen", Function::New<Rec::__mcapOpen>(env, "__mcapOpen"));
    exports.Set("__mcapRegisterSchema",
                Function::New<Rec::__mcapRegisterSchema>(env, "__mcapRegisterSchema"));
    exports.Set("__mcapRegisterChannel",
                Function::New<Rec::__mcapRegisterChannel>(env, "__mcapRegisterChannel"));
    exports.Set("__mcapAddMessage",
                Function::New<Rec::__mcapAddMessage>(env, "__mcapAddMessage"));
    exports.Set("__mcapAddMetadata",
                Function::New<Rec::__mcapAddMetadata>(env, "__mcapAddMetadata"));
    exports.Set("__mcapEnd", Function::New<Rec::__mcapEnd>(env, "__mcapEnd"));
    exports.Set("__mcapAbort", Function::New<Rec::__mcapAbort>(env, "__mcapAbort"));
    // native-recorder Wave 2: the live recorder brick (`core.Recorder.*`).
    Rec::exportRecorderNamespace(env, exports);
    // Native crash-site tracing — call once at orchestrator boot.
    exports.Set("installCrashHandler",
                Function::New<installCrashHandler>(env, "installCrashHandler"));
    exports.Set("cleanup", Function::New(env, cleanup));
    VERBOSE("Core module initialized");
    if (std::getenv("WAIT_DEBUGGER")) {
      INFO("WAIT_DEBUGGER is set. Waiting for debugger to connect (pid=%d)...",
           getpid());
      while (!DEBUGGER_CONNECTED)
        std::this_thread::yield();
    }
    return exports;
  }
  JS_EXCEPT(exports);
}

NODE_API_MODULE(core, init);
