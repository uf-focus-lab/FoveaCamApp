// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <napi.h>

#include <exception>
#include <functional>
#include <memory>

#include <type_name.h>
#include <utils/debug.h>
#include <utils/error.h>
#include <utils/stacktrace.h>

#include "napi-helper.h"

#if defined ASYNC_TASK_EXTERNAL
#include "Dispatcher.h"
#include <thread>

template <typename T> class AsyncTask {
  static inline const std::string NAME = "AsyncTask<" + type_name<T>() + ">";
  const Napi::Env env;
  const std::string action;
  Napi::Reference<Napi::Value> container;
  Dispatcher::Future future = {env};
  T result;
  void work(std::function<T()> task) {
    try {
      VERBOSE("%s Started", action.c_str());
      result = task();
      VERBOSE("%s Completed", action.c_str());
      Dispatcher::dispatch(env, [this](napi_env) { this->Resolve(); });
    } catch (const TracedError &e) {
      ERROR("%s Error in task(): %s", action.c_str(), e.what());
      Dispatcher::dispatch(
          env, [this, what = std::string(e.what()), stack = e.stack](napi_env) {
            this->Reject(what, stack);
          });
    } catch (const std::exception &e) {
      ERROR("%s Error in task(): %s", action.c_str(), e.what());
      Dispatcher::dispatch(env, [this, what = std::string(e.what()),
                                 stack = Stacktrace::capture()](napi_env) {
        this->Reject(what, stack);
      });
    } catch (...) {
      ERROR("%s Unknown error in task()", action.c_str());
      VERBOSE("Stack trace:\n%s", Stacktrace::capture().c_str());
      Dispatcher::dispatch(env,
                           [this, stack = Stacktrace::capture()](napi_env) {
                             this->Reject("Unknown error", stack);
                           });
    }
  }
  inline void Resolve() {
    try {
      future.Resolve(container.IsEmpty()
                         ? convert(env, result)
                         : convert(env, container.Value(), result));
    } catch (const TracedError &e) {
      ERROR("%s Failed to resolve: %s", action.c_str(), e.what());
      return Reject(std::string("Error in convert: ") + e.what(), e.stack);
    } catch (const std::exception &e) {
      ERROR("%s Failed to resolve: %s", action.c_str(), e.what());
      VERBOSE("Stack trace:\n%s", Stacktrace::capture().c_str());
      return Reject(e.what(), Stacktrace::capture());
    } catch (...) {
      ERROR("%s Failed to resolve: Unknown Error", action.c_str());
      VERBOSE("Stack trace:\n%s", Stacktrace::capture().c_str());
      return Reject("Unknown error", Stacktrace::capture());
    }
    delete this;
  }
  inline void Reject(std::string what, std::string stack) {
    auto e = Napi::Error::New(this->env, what);
    future.Reject(injectNativeStack(e, stack).Value());
    delete this;
  }
  static inline std::string makeAction(const std::string &name) {
    if (name.empty())
      return NAME;
    else
      return NAME + "::" + name;
  }
  inline AsyncTask(Napi::Env env, std::function<T()> task,
                   const std::string action = "")
      : env(env), action(makeAction(action)), future(env) {
    std::thread(&AsyncTask::work, this, task).detach();
  }
  inline AsyncTask(const Napi::Value &container, std::function<T()> task,
                   const std::string action = "")
      : env(container.Env()), container(Napi::Persistent(container)),
        action(makeAction(action)), future(env) {
    std::thread(&AsyncTask::work, this, task).detach();
  }

public:
  static inline Napi::Promise run(Napi::Env env, std::function<T()> task,
                                  const std::string &action = "") {
    auto asyncTask = new AsyncTask(env, task, action);
    return asyncTask->future.Promise();
  }
  static inline Napi::Promise run(const Napi::Value &container,
                                  std::function<T()> task,
                                  const std::string &action = "") {
    auto asyncTask = (container.IsNull() || container.IsUndefined())
                         ? new AsyncTask(container.Env(), task, action)
                         : new AsyncTask(container, task, action);
    return asyncTask->future.Promise();
  }
};

#else

template <typename R> class AsyncTask : public Napi::AsyncWorker {
  static inline const std::string NAME = "AsyncTask<" + type_name<R>() + ">";
  // To be executed in worker thread, performs the actual task
  using Task = std::function<R()>;
  Napi::Env const env;
  Task const task;
  const std::string action;
  // const Napi::Value container;
  const Napi::Reference<Napi::Value> container;
  napi_deferred deferred;
  napi_value promise;
  bool deferredConsumed = false;
  R result;
  std::string stacktrace;
  std::string workError;
  AsyncTask(Napi::Env env, Task task, std::string action = "")
      : Napi::AsyncWorker(env), env(env), task(task), container(), action(action) {
    const auto status = napi_create_promise(env, &deferred, &promise);
    NAPI_THROW_IF_FAILED_VOID(env, status);
    if (!action.empty())
      VERBOSE("%s Requested: %s", NAME.c_str(), action.c_str());
  }
  AsyncTask(const Napi::Value &container, Task task, std::string action = "")
      : Napi::AsyncWorker(container.Env()), env(container.Env()), task(task),
        container(Napi::Persistent(container)), action(action) {
    const auto status = napi_create_promise(env, &deferred, &promise);
    NAPI_THROW_IF_FAILED_VOID(env, status);
    if (!action.empty())
      VERBOSE("%s Requested: %s", NAME.c_str(), action.c_str());
  }

  // The parent can set Node's atomic stopping flag during any API call.
  // Interpret raw statuses before constructing/reporting another JS error.
  bool checked(napi_status status) {
    if (status == napi_ok)
      return true;
    if (status == napi_cannot_run_js)
      return false;
    // Resolving a thenable can be interrupted after V8 consumes the deferred;
    // Node reports generic_failure for that interrupted Maybe, not necessarily
    // the usual shutdown sentinel. Check the lifecycle before treating it as
    // an unexpected native API error.
    if (status == napi_generic_failure && !canComplete())
      return false;
    if (status == napi_pending_exception) {
      bool pending = false;
      auto check = napi_is_exception_pending(env, &pending);
      NAPI_FATAL_IF_FAILED(check, "AsyncTask", "napi_is_exception_pending");
      // Node-API <10 uses this sentinel for a terminating environment.
      if (!pending)
        return false;
      // Settlement consumes napi_deferred even when its return status fails.
      // Leave a real pending exception for Node's callback boundary to report;
      // retrying rejection here would dereference a freed deferred.
      if (deferredConsumed)
        return false;
      napi_value error;
      check = napi_get_and_clear_last_exception(env, &error);
      NAPI_FATAL_IF_FAILED(check, "AsyncTask", "napi_get_and_clear_last_exception");
      settle(error, false);
      return false;
    }
    NAPI_FATAL_IF_FAILED(status, "AsyncTask", "completion API call");
    return false;
  }

  void settle(napi_value value, bool resolve) {
    deferredConsumed = true;
    checked(resolve ? napi_resolve_deferred(env, deferred, value)
                    : napi_reject_deferred(env, deferred, value));
  }

  bool canComplete() {
    napi_value undefined;
    if (!checked(napi_get_undefined(env, &undefined)))
      return false;
    bool equal;
    // Uses the JS-entry preamble without running JS or private Node/V8 APIs.
    // Cleanup hooks are too late: CleanupHandles first drains outstanding work.
    return checked(napi_strict_equals(env, undefined, undefined, &equal));
  }

  void rejectNative(const char *message, const std::string &stack = "") {
    if (!canComplete())
      return;
    napi_value text, error;
    if (!checked(napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &text)) ||
        !checked(napi_create_error(env, nullptr, text, &error)))
      return;
    if (!stack.empty()) {
      napi_value original;
      if (!checked(napi_get_named_property(env, error, "stack", &original)))
        return;
      size_t length = 0;
      if (!checked(napi_get_value_string_utf8(env, original, nullptr, 0, &length)))
        return;
      std::string trace(length + 1, '\0');
      if (!checked(napi_get_value_string_utf8(env, original, trace.data(),
                                             trace.size(), &length)))
        return;
      trace.resize(length);
      trace += "\n\n==== Native Stack ====\n" + stack;
      napi_value fullStack;
      if (!checked(napi_create_string_utf8(env, trace.data(), trace.size(), &fullStack)) ||
          !checked(napi_set_named_property(env, error, "stack", fullStack)))
        return;
    }
    settle(error, false);
  }
  void Execute() override {
    try {
      if (!action.empty())
        VERBOSE("%s Dispatched: %s", NAME.c_str(), action.c_str());
      result = task();
      if (!action.empty())
        VERBOSE("%s  Completed: %s", NAME.c_str(), action.c_str());
    } catch (const JS::ErrorBase &e) {
      // ErrorBase::what() formats JS values; never call it on the pool thread.
      stacktrace = e.stack;
      workError = e.message;
    } catch (const std::exception &e) {
      stacktrace = Stacktrace::capture();
      workError = e.what();
    } catch (...) {
      stacktrace = Stacktrace::capture();
      workError = "Unknown error";
    }
  }

public:
  void OnWorkComplete(Napi::Env env, napi_status status) override {
    // AsyncWorker's default completion invokes OnOK/OnError during teardown.
    // Own destruction so every path releases result/captures after execution,
    // including cancellation and a stop arriving during conversion.
    std::unique_ptr<AsyncTask> owner(this);
    if (status == napi_cancelled)
      return;
    Napi::HandleScope scope(env);
    try {
      if (!canComplete())
        return;
      if (!workError.empty()) {
        rejectNative(workError.c_str(), stacktrace);
        return;
      }
      auto target = container.IsEmpty() ? env.Undefined() : container.Value();
      auto value = convert(env, target, result);
      if (!canComplete())
        return;
      settle(value, true);
    } catch (const Napi::Error &e) {
      if (canComplete())
        settle(e.Value(), false);
    } catch (const JS::ErrorBase &e) {
      rejectNative(e.message.c_str(), e.stack);
    } catch (const std::exception &e) {
      rejectNative(e.what());
    } catch (...) {
      rejectNative("Unknown error occurred in async completion");
    }
  }

  static inline Napi::Promise run(Napi::Env env, Task task,
                                  std::string action = "") {
    auto worker = new AsyncTask(env, task, action);
    auto promise = Napi::Promise(env, worker->promise);
    worker->Queue();
    return promise;
  }
  static inline Napi::Promise run(const Napi::Value &container, Task task,
                                  std::string action = "") {
    if (container.IsUndefined() || container.IsNull())
      return run(container.Env(), task, action);
    auto worker = new AsyncTask(container, task, action);
    auto promise = Napi::Promise(container.Env(), worker->promise);
    worker->Queue();
    return promise;
  }
};

#endif
