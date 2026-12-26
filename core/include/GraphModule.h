// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

#include <napi.h>

#include <Graph/Graph.h>
#include <ThreadMeter.h>

namespace Graph {

/** The `core.Graph` namespace: apply, report, kinds. */
void exportTo(Napi::Env env, Napi::Object &exports);
/** Applies an empty description for every owner of `env`. */
void shutdown(napi_env env);

/** Plain data from and to JS; `what` names it in an error. */
Value fromJs(const Napi::Value &value, const std::string &what);
Napi::Value toJs(Napi::Env env, const Value &value);

/** `Testing.vergenceLaw`: the law of the kind `vergence`, driven step by step. */
Napi::Value vergenceLaw(const Napi::CallbackInfo &info);

} // namespace Graph

namespace Arv {

/** Meter::Snapshot as the JS `WorkloadSnapshot` shape. */
Napi::Value meterSnapshotToJs(Napi::Env env, const Meter::Snapshot &s);

} // namespace Arv
