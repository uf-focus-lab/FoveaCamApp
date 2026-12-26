// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <iostream>
#include <list>

#include <napi.h>

#include <Threading/Guard.h>
#include <utils/debug.h>
#include <utils/map-set.h>
#include <utils/stacktrace.h>

class Cleanup {
public:
  typedef std::function<void()> Hook;
  typedef size_t UID;

private:
  typedef struct Entry {
    UID uid;
    std::string info;
    Hook callback;
  } Entry;
  class Registry {
    // Never starts again, so the UID of a hook that ran names no later one; 0
    // names none.
    static inline UID counter = 1;
    std::list<Entry> hooks;

  public:
    Registry() = default;
    Registry(const Registry &) = delete;
    Registry &operator=(const Registry &) = delete;
    Registry(Registry &&) = delete;
    Registry &operator=(Registry &&) = delete;
    // The newest hook, or an empty one.
    inline Entry pop() {
      if (hooks.empty())
        return {0, "", nullptr};
      Entry entry = std::move(hooks.back());
      hooks.pop_back();
      return entry;
    }
    inline UID add(Hook hook, std::string info) {
      VERBOSE("Registering Hook %s @ %p", info.c_str(), &hook);
      const auto uid = counter++;
      hooks.push_back({uid, info, hook});
      return uid;
    }
    inline void remove(UID uid) {
      if (uid == 0)
        return;
      // Search from back
      for (auto it = hooks.rbegin(); it != hooks.rend(); ++it) {
        if (it->uid == uid) {
          VERBOSE("Removing Hook %s @ %p", it->info.c_str(), &it->callback);
          hooks.erase(std::next(it).base());
          return;
        }
        if (it->uid < uid) {
          break; // Not found
        }
      }
    }
  };

private:
  // Leaked on purpose: after an abnormal exit node skips the env teardown, and
  // threads still running may add or remove a hook while the static objects go.
  // Hooks run only through `clear`, from the env teardown or `core.cleanup()`; a
  // crash runs none, and putting the hardware to rest is then the janitor's
  // job (janitor.ts).
  static inline Threading::Guard<Map<napi_env, Registry>> &registry =
      *new Threading::Guard<Map<napi_env, Registry>>();

  static inline Registry &
  get(Napi::Env env, Threading::Guard<Map<napi_env, Registry>>::Ref &ref) {
    if (!ref->has(env)) {
      ref->try_emplace(env);
      auto &reg = ref->get(env);
      env.AddCleanupHook(clear, static_cast<napi_env>(env));
      return reg;
    } else {
      return ref->get(env);
    }
  }

public:
  static inline UID add(Napi::Env env, Hook hook,
                        std::string info = "<unknown>") {
    auto ref = registry.ref();
    auto &reg = get(env, ref);
    return reg.add(hook, info);
  }
  static inline void remove(Napi::Env env, UID &uid) {
    auto ref = registry.ref();
    if (ref->has(env))
      ref->get(env).remove(uid);
    uid = 0;
  }
  // A hook runs without the registry's lock: it takes others that another
  // thread may hold while it adds or removes a hook.
  static inline void clear(Napi::Env env) {
    VERBOSE("Calling the hooks for Env %p", static_cast<napi_env>(env));
    for (;;) {
      Entry entry;
      {
        auto ref = registry.ref();
        if (!ref->has(env))
          return;
        entry = ref->get(env).pop();
        if (!entry.uid) {
          ref->erase(env);
          return;
        }
      }
      try {
        VERBOSE("Calling Hook %s", entry.info.c_str());
        entry.callback();
      } catch (const std::exception &e) {
        ERROR("Error calling %s: %s", entry.info.c_str(), e.what());
        VERBOSE("Stack trace:\n%s", Stacktrace::capture().c_str());
      }
    }
  }
};
