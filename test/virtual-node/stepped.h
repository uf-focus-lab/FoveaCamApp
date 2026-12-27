// Force-included before every core source. Threads the core starts itself run
// for real, but virtual time stands while any of them does: each wait and
// sleep of theirs goes through here, so the world knows when all are idle.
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
struct Waiter;
struct Thread; // one the core started

// Blocks the caller until woken, or until virtual `deadlineNs` when >= 0.
// `release` runs once the waiter can be found by a wake. Whether it was woken.
bool block(std::vector<Waiter *> *queue, int64_t deadlineNs, const std::function<void()> &release);
void wake(std::vector<Waiter *> &queue, bool all);
int64_t nowNs();
void sleepUntil(int64_t atNs);
std::shared_ptr<Thread> starting();
void run(const std::shared_ptr<Thread> &self, const std::function<void()> &body);
void joining(const std::shared_ptr<Thread> &thread, const std::function<void()> &join);
}

namespace std {
class stepped_condition_variable {
  std::vector<Stepped::Waiter *> queue_;
public:
  void notify_one() noexcept { Stepped::wake(queue_, false); }
  void notify_all() noexcept { Stepped::wake(queue_, true); }
  void wait(unique_lock<mutex> &lock) {
    Stepped::block(&queue_, -1, [&] { lock.unlock(); });
    lock.lock();
  }
  template <class P> void wait(unique_lock<mutex> &lock, P done) {
    while (!done())
      wait(lock);
  }
  template <class R, class U> cv_status wait_for(unique_lock<mutex> &lock, const chrono::duration<R, U> &d) {
    const int64_t at = Stepped::nowNs() + chrono::duration_cast<chrono::nanoseconds>(d).count();
    const bool woken = Stepped::block(&queue_, at, [&] { lock.unlock(); });
    lock.lock();
    return woken ? cv_status::no_timeout : cv_status::timeout;
  }
  template <class R, class U, class P> bool wait_for(unique_lock<mutex> &lock, const chrono::duration<R, U> &d, P done) {
    const int64_t at = Stepped::nowNs() + chrono::duration_cast<chrono::nanoseconds>(d).count();
    while (!done()) {
      const bool woken = Stepped::block(&queue_, at, [&] { lock.unlock(); });
      lock.lock();
      if (!woken)
        return done();
    }
    return true;
  }
  template <class D> cv_status wait_until(unique_lock<mutex> &lock, const chrono::time_point<chrono::steady_clock, D> &t) {
    return wait_for(lock, t - chrono::steady_clock::now());
  }
  template <class D, class P> bool wait_until(unique_lock<mutex> &lock, const chrono::time_point<chrono::steady_clock, D> &t, P done) {
    return wait_for(lock, t - chrono::steady_clock::now(), done);
  }
};

class stepped_thread {
  std::shared_ptr<Stepped::Thread> state_;
  thread thread_;
public:
  using id = thread::id;
  stepped_thread() noexcept = default;
  template <class F, class... A, class = enable_if_t<!is_same_v<decay_t<F>, stepped_thread>>>
  explicit stepped_thread(F &&f, A &&...args) : state_(Stepped::starting()) {
    auto body = std::bind(std::forward<F>(f), std::forward<A>(args)...);
    thread_ = thread([state = state_, body = std::make_shared<decltype(body)>(std::move(body))] {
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
  Stepped::sleepUntil(Stepped::nowNs() + chrono::duration_cast<chrono::nanoseconds>(d).count());
}
template <class C, class D> void stepped_sleep_until(const chrono::time_point<C, D> &t) { stepped_sleep_for(t - C::now()); }
}
}
#define condition_variable stepped_condition_variable
#define thread stepped_thread
#define sleep_for stepped_sleep_for
#define sleep_until stepped_sleep_until
#endif
