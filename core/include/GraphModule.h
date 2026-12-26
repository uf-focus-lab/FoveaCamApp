// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

#include <napi.h>

#include <ThreadMeter.h>

namespace Graph {

/** The `core.Graph` namespace: apply, report, kinds. */
void exportTo(Napi::Env env, Napi::Object &exports);
/** Applies an empty description for every owner of `env`. */
void shutdown(napi_env env);

} // namespace Graph

namespace Arv {

/** Meter::Snapshot as the JS `WorkloadSnapshot` shape. */
Napi::Value meterSnapshotToJs(Napi::Env env, const Meter::Snapshot &s);

} // namespace Arv
