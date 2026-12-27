// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Force-included after stepped.h: every Napi::AsyncWorker of the core does its
// work on the world's thread, some virtual time after it was queued.
// spec: docs/spec/orchestration/virtual-core.md
#pragma once
#include <napi.h>

#include "stepped-world.h"

namespace Napi {
class SteppedWorker : public AsyncWorker {
public:
  using AsyncWorker::AsyncWorker;
  void Queue() {
    Stepped::background([this] { OnExecute(Env()); }, [this] {
      Napi::HandleScope scope(Env());
      OnWorkComplete(Env(), napi_ok);
    });
  }
};
}
#define AsyncWorker SteppedWorker
