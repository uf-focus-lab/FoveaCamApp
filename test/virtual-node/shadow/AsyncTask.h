// The stepped build's AsyncTask.h: the world runs the work, in virtual time.
#pragma once
#include <napi.h>
#include "../stepped-world.h"

namespace Napi {
class SteppedWorker : public AsyncWorker {
public:
  using AsyncWorker::AsyncWorker;
  void Queue() {
    Stepped::background([this] {
      Execute();
      Napi::HandleScope scope(Env());
      OnWorkComplete(Env(), napi_ok);
    });
  }
};
}
#define AsyncWorker SteppedWorker
#include "../../../core/include/AsyncTask.h"
#undef AsyncWorker
