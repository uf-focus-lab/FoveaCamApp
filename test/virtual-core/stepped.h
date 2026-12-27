// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Force-included before every core source: its threads, locks, waits, sleeps
// and steady_clock are the world's. One thread runs at a time, the world's own
// (JavaScript's) included, and only a wait, a sleep, a taken lock or a yield
// passes the turn on.
// spec: docs/spec/orchestration/virtual-core.md
#pragma once
#ifdef __cplusplus
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <future>
#include <memory>
#include <mutex>
#include <shared_mutex>
#include <thread>
#include <vector>

namespace Stepped {
struct Thread;
struct Waiter;
struct Lock {
  bool taken = false;
  // A recursive one, and how often its owner has it besides.
  bool again = false;
  int depth = 0;
  // Who has it, for the watchdog; null for a thread the core did not start.
  Thread *by = nullptr;
  std::vector<Waiter *> waiting;
};
void lock(Lock &);
bool tryLock(Lock &);
void unlock(Lock &);
// Lets go of `lock` and waits until woken, or until virtual `deadlineNs` when
// >= 0; takes it again. Whether it was woken.
bool wait(std::vector<Waiter *> &queue, Lock &lock, int64_t deadlineNs);
void wake(std::vector<Waiter *> &queue, bool all);
int64_t nowNs();
void sleepUntil(int64_t atNs);
void yield();
std::shared_ptr<Thread> starting();
void run(const std::shared_ptr<Thread> &self, const std::function<void()> &body);
void joining(const std::shared_ptr<Thread> &thread, const std::function<void()> &join);
}

namespace std {
namespace chrono {
struct stepped_clock {
  using duration = nanoseconds;
  using rep = duration::rep;
  using period = duration::period;
  using time_point = chrono::time_point<stepped_clock>;
  static constexpr bool is_steady = true;
  static time_point now() noexcept { return time_point(duration(Stepped::nowNs())); }
};
}

class stepped_mutex {
  friend class stepped_condition_variable;
  Stepped::Lock lock_;
public:
  void lock() { Stepped::lock(lock_); }
  bool try_lock() { return Stepped::tryLock(lock_); }
  void unlock() { Stepped::unlock(lock_); }
};

class stepped_recursive_mutex {
  Stepped::Lock lock_{.again = true};
public:
  void lock() { Stepped::lock(lock_); }
  bool try_lock() { return Stepped::tryLock(lock_); }
  void unlock() { Stepped::unlock(lock_); }
};

class stepped_condition_variable {
  using Lock = unique_lock<stepped_mutex>;
  using Clock = chrono::stepped_clock;
  vector<Stepped::Waiter *> queue_;
  bool woken(Lock &lock, int64_t deadlineNs) { return Stepped::wait(queue_, lock.mutex()->lock_, deadlineNs); }
public:
  void notify_one() noexcept { Stepped::wake(queue_, false); }
  void notify_all() noexcept { Stepped::wake(queue_, true); }
  void wait(Lock &lock) { woken(lock, -1); }
  template <class P> void wait(Lock &lock, P done) {
    while (!done())
      wait(lock);
  }
  template <class D> cv_status wait_until(Lock &lock, const chrono::time_point<Clock, D> &t) {
    return woken(lock, max<int64_t>(0, chrono::ceil<chrono::nanoseconds>(t.time_since_epoch()).count())) ? cv_status::no_timeout : cv_status::timeout;
  }
  template <class D, class P> bool wait_until(Lock &lock, const chrono::time_point<Clock, D> &t, P done) {
    while (!done())
      if (wait_until(lock, t) == cv_status::timeout)
        return done();
    return true;
  }
  template <class R, class U> cv_status wait_for(Lock &lock, const chrono::duration<R, U> &d) {
    return wait_until(lock, Clock::now() + chrono::ceil<chrono::nanoseconds>(d));
  }
  template <class R, class U, class P> bool wait_for(Lock &lock, const chrono::duration<R, U> &d, P done) {
    return wait_until(lock, Clock::now() + chrono::ceil<chrono::nanoseconds>(d), done);
  }
};

class stepped_thread {
  shared_ptr<Stepped::Thread> state_;
  thread thread_;
public:
  using id = thread::id;
  stepped_thread() noexcept = default;
  template <class F, class... A, class = enable_if_t<!is_same_v<decay_t<F>, stepped_thread>>>
  explicit stepped_thread(F &&f, A &&...args) : state_(Stepped::starting()) {
    auto body = std::bind(std::forward<F>(f), std::forward<A>(args)...);
    thread_ = thread([state = state_, body = make_shared<decltype(body)>(std::move(body))] {
      Stepped::run(state, [&] { (*body)(); });
    });
  }
  stepped_thread(stepped_thread &&) noexcept = default;
  stepped_thread &operator=(stepped_thread &&) noexcept = default;
  bool joinable() const noexcept { return thread_.joinable(); }
  void join() { Stepped::joining(state_, [&] { thread_.join(); }); }
  void detach() { thread_.detach(); }
  id get_id() const noexcept { return thread_.get_id(); }
  auto native_handle() { return thread_.native_handle(); }
  static unsigned hardware_concurrency() noexcept { return thread::hardware_concurrency(); }
};

namespace this_thread {
template <class R, class U> void stepped_sleep_for(const chrono::duration<R, U> &d) {
  Stepped::sleepUntil(Stepped::nowNs() + chrono::ceil<chrono::nanoseconds>(d).count());
}
template <class C, class D> void stepped_sleep_until(const chrono::time_point<C, D> &t) { stepped_sleep_for(t - C::now()); }
inline void stepped_yield() { Stepped::yield(); }
}
}
#define mutex stepped_mutex
#define recursive_mutex stepped_recursive_mutex
#define condition_variable stepped_condition_variable
#define thread stepped_thread
#define sleep_for stepped_sleep_for
#define sleep_until stepped_sleep_until
#define yield stepped_yield
#define steady_clock stepped_clock
#endif
