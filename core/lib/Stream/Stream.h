// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Threading/Guard.h"
#include "utils/error.h"
#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <exception>
#include <mutex>
#include <thread>
#include <vector>

#include <Demand.h>
#include <ThreadMeter.h>
#include <pointer.h>
#include <type_name.h>
#include <utils/debug.h>
#include <utils/thread.h>
#include <utils/map-set.h>
#include <utils/stacktrace.h>

class StreamError : public std::runtime_error {
public:
  const std::string stack;
  StreamError(const std::exception &e)
      : std::runtime_error(e.what()), stack(Stacktrace::capture()) {}
};

class StopIteration : public std::exception {};

enum class StreamState { Parked, Running, Failed };

struct StreamStatus {
  StreamState state = StreamState::Parked;
  std::string reason; // why a Failed stream stopped for good
};

inline const char *stateName(StreamState s) {
  switch (s) {
  case StreamState::Running:
    return "running";
  case StreamState::Failed:
    return "failed";
  default:
    return "parked";
  }
}

template <SmartPtrLike T> class Stream;
template <SmartPtrLike T> class Subscriber;

struct SubscriptionDeleter {
  template <typename S> void operator()(S *subscriber) const {
    subscriber->close();
    delete subscriber;
  }
};

template <typename S>
using Subscription = std::unique_ptr<S, SubscriptionDeleter>;

// Construct before publishing the subscriber and disconnect before destruction.
template <typename S, SmartPtrLike T, typename... Args>
Subscription<S> subscribeTo(Stream<T> *stream, Args &&...args);

// Shared<Stream> is intentionally not supported:
// Add it to inherited classes if needed.
template <SmartPtrLike T> class Stream {
public:
  using Payload = T;
  friend class Subscriber<T>;
  static inline const std::string NAME = "Stream<" + type_name<T>() + ">";

private:
  // Latching false->true only, so it needs no mutex protection of its own (but
  // see #lost-wakeup: shutdown() still flips it under `mutex`).
  std::atomic<bool> flag_terminate{false};
  std::mutex mutex;
  std::condition_variable unfreeze;
  Map<Subscriber<T> *, uint64_t> subscribers;
  uint64_t next_generation_ = 0;
  std::thread thread;
  std::thread::id producer_id_; // guarded by mutex; join may mutate thread
  // The subscriber the loop is pushing to outside `mutex`; unsubscribe waits
  // until it moves on, so a closed subscriber is never touched after delete.
  Subscriber<T> *dispatching_ = nullptr;
  std::condition_variable dispatched_;
  std::atomic<StreamState> state_{StreamState::Parked};
  std::string failure_; // guarded by `mutex`
  // Teardown gate: close()s holding a provably-live stream pointer, in flight
  // toward unsubscribe(). shutdown() drains this to 0 before ~Stream frees
  // `mutex`. spec: docs/spec/orchestration/core-streams.md#lifetime-order
  std::atomic<int> closes_in_flight_{0};

public:
  StreamStatus status() {
    std::scoped_lock lock(mutex);
    return {state_.load(), failure_};
  }

  bool subscribed() {
    std::scoped_lock lock(mutex);
    return !subscribers.empty();
  }

protected:
  Stream() = default;
  ~Stream() { assert_shutdown_called(); };

  // Derived destructors MUST call shutdown() before their members die — the
  // producer thread may still call into derived virtuals.
  // spec: docs/spec/orchestration/core-streams.md#assert-shutdown
  void assert_shutdown_called() {
    if (thread.joinable()) {
      ERROR("%s [%p] destroyed without calling shutdown(). Aborting...",
            NAME.c_str(), this);
      std::terminate();
    }
  }

  /** Stop the producer thread and sever subscribers; call from derived dtors. */
  void shutdown() {
    VERBOSE("Shutting down Stream<%s> [%p]", type_name<T>().c_str(), this);
    // Flip flag_terminate UNDER `mutex` (never lock-free) so notify_all cannot
    // race the parking thread's predicate check.
    // spec: docs/spec/orchestration/core-streams.md#lost-wakeup
    {
      std::scoped_lock lock(mutex);
      flag_terminate = true;
      if (dispatching_)
        dispatching_->interruptPush();
    }
    unfreeze.notify_all();
    if (thread.joinable())
      thread.join();
    eject_all_and_drain();
  }

  // Sever every remaining subscriber, then wait out any in-flight close().
  // Idempotent, teardown-only. Lock order matches the publisher fan-out (stream
  // `mutex`, then each subscriber's state guard).
  // spec: docs/spec/orchestration/core-streams.md#eject-and-drain
  void eject_all_and_drain() {
    {
      std::scoped_lock lock(mutex);
      clear_subscribers();
    }
    while (closes_in_flight_.load(std::memory_order_acquire) != 0)
      std::this_thread::yield();
  }

  bool subscribe(Subscriber<T> *subscriber) {
    std::scoped_lock lock(mutex);
    if (flag_terminate) {
      WARN("[%s] Subscribing an already terminated stream.", NAME.c_str());
      return false;
    }
    auto state = subscriber->state.ref();
    subscribers.emplace(subscriber, ++next_generation_);
    try {
      if (!thread.joinable()) {
        thread = std::thread(&Stream::thread_main, this);
        producer_id_ = thread.get_id();
      }
    } catch (...) {
      subscribers.erase(subscriber);
      throw;
    }
    subscriber->accepted_ = true;
    state->stream = this;
    unfreeze.notify_all();
    return true;
  };

  void unsubscribe(Subscriber<T> *subscriber) {
    std::unique_lock lock(mutex);
    subscribers.erase(subscriber);
    if (std::this_thread::get_id() != producer_id_)
      dispatched_.wait(lock, [&] { return dispatching_ != subscriber; });
  };

  /** The highest rate any subscriber wants, 0 with none. Asked per frame on the
   *  producer thread; a chained brick answers with its own subscribers' rate. */
  double demandHz() {
    std::scoped_lock lock(mutex);
    double hz = 0;
    for (const auto &[sub, generation] : subscribers)
      hz = std::max(hz, sub->wantedHz());
    return hz;
  }

  // Called by Stream thread
  virtual void start() = 0;
  virtual void stop() = 0;
  virtual T iterate() = 0;
  // Charged with what each dispatch costs this thread; null meters nothing.
  // Only a meter this producer thread alone writes may be returned.
  virtual Meter::ThreadMeter *dispatchMeter() { return nullptr; }
  // The graph node id where the stream has one.
  virtual std::string threadName() {
    const auto *meter = dispatchMeter();
    return meter ? meter->name() : type_name<T>();
  }

  void loop() noexcept {
    try {
      start();
      state_ = StreamState::Running;
    } catch (const std::exception &e) {
      crash(NAME + "::start crashed: " + e.what());
      return;
    } catch (...) {
      crash("Unknown exception at " + NAME + "::start");
      return;
    }
    try {
      while (!flag_terminate) {
        auto item = iterate();
        if (item == nullptr) {
          std::scoped_lock lock(mutex);
          if (subscribers.empty())
            break;
          std::this_thread::yield();
          continue;
        }
        if (!dispatch(item))
          break;
      }
    } catch (StopIteration &) {
      // Normal termination
    } catch (std::exception &e) {
      crash(NAME + "::loop crashed: " + e.what());
    } catch (...) {
      crash("Unknown exception at " + NAME + "::loop");
    }
    try {
      stop();
    } catch (std::exception &e) {
      crash(NAME + "::stop crashed: " + e.what());
      return;
    } catch (...) {
      crash("Unknown exception at " + NAME + "::stop");
      return;
    }
    if (state_ == StreamState::Running)
      state_ = StreamState::Parked;
  }

  // Push one item to every subscriber, each outside `mutex`, so a subscriber
  // blocked on backpressure never stalls an unrelated (un)subscribe. Returns
  // false once no subscriber is left.
  bool dispatch(const T &item) {
    std::vector<std::pair<Subscriber<T> *, uint64_t>> targets;
    {
      std::scoped_lock lock(mutex);
      if (subscribers.empty())
        return false;
      targets.assign(subscribers.begin(), subscribers.end());
    }
    Meter::DispatchScope scope(dispatchMeter());
    for (const auto &[sub, generation] : targets) {
      {
        std::scoped_lock lock(mutex);
        if (flag_terminate)
          return false;
        // A new subscriber at a recycled address is not in this snapshot.
        const auto live = subscribers.find(sub);
        if (live == subscribers.end() || live->second != generation)
          continue;
        dispatching_ = sub;
      }
      bool eject = false;
      TracedError::Ptr error;
      try {
        auto ref = sub->state.ref();
        if (ref->isActive())
          sub->push(item);
      } catch (typename Subscriber<T>::Unsubscribe) {
        eject = true;
      } catch (const std::exception &e) {
        eject = true;
        error = TracedError::create(e);
      } catch (...) {
        eject = true;
        error = TracedError::create("Unknown exception when pushing item");
      }
      {
        std::scoped_lock lock(mutex);
        dispatching_ = nullptr;
        if (eject && subscribers.erase(sub))
          sub->close_from_stream(error);
      }
      dispatched_.notify_all();
    }
    return true;
  }

  void crash(std::string error_message) {
    auto error = TracedError::create(error_message);
    std::scoped_lock lock(mutex);
    flag_terminate = true;
    state_ = StreamState::Failed;
    failure_ = error_message;
    clear_subscribers(error);
  }

  inline bool __activate__() { return !subscribers.empty() || flag_terminate; }

  inline void wait_activate() {
    std::unique_lock lock(mutex);
    if (__activate__())
      return;
    unfreeze.wait(lock, [this] { return __activate__(); });
  }
  void thread_main() {
    set_thread_name(threadName().c_str());
    while (true) {
      VERBOSE("Stream<%s> [%p] waiting", type_name<T>().c_str(), this);
      wait_activate();
      if (flag_terminate)
        break;
      VERBOSE("Stream<%s> [%p] starting", type_name<T>().c_str(), this);
      loop();
      VERBOSE("Stream<%s> [%p] paused", type_name<T>().c_str(), this);
      if (flag_terminate)
        break;
    }
    VERBOSE("Stream<%s> [%p] terminated", type_name<T>().c_str(), this);
  }

  void clear_subscribers(const TracedError::Ptr &error = nullptr) {
    for (const auto &[sub, generation] : subscribers)
      sub->close_from_stream(error);
    subscribers.clear();
  }
};

// Subscriber can be ejected from both end:
// 1. When stream crashes/terminates, stream pops all subscribers
// 2. When subscriber is destructed from the subscribing end, it notifies the
//    stream to pop only this subscriber.
template <SmartPtrLike T> class Subscriber {
  friend class Stream<T>;
  template <typename S, SmartPtrLike P, typename... Args>
  friend Subscription<S> subscribeTo(Stream<P> *stream, Args &&...args);

public:
  class State {
  public:
    // Back-pointer to our stream; nulled on close/detach to notify removal.
    Stream<T> *stream = nullptr;
    TracedError::Ptr error = nullptr;
    inline bool isActive() const { return stream != nullptr && !error; }
  };
  Threading::Guard<State> state;

private:
  bool accepted_ = false;

  void attach(Stream<T> *stream) {
    if (!stream || !stream->subscribe(this))
      onClose(nullptr);
  }

  // The stream holds its mutex and erases the entry itself. Keep the state
  // lock through the hook, so the deleter cannot observe null and destroy the
  // subscriber while this call is still accessing it.
  void close_from_stream(const TracedError::Ptr &error = nullptr) {
    auto ref = state.ref();
    if (!ref->stream)
      return;
    ref->stream = nullptr;
    ref->error = error;
    onClose(error);
  }

protected:
  Subscriber() = default;
  virtual ~Subscriber() = default;

  // The stream calls push only while the subscriber is active.
  virtual void push(const T &item) = 0;

  // Wake a potentially blocking push before close waits for the state guard.
  // Implementations must be idempotent and thread-safe.
  virtual void interruptPush() noexcept {}

  // Called during native teardown as well as explicit close. It must not call
  // into this subscriber's state, the stream or JS, or throw.
  virtual void onClose(const TracedError::Ptr &) noexcept {}

public:
  /** The rate this consumer can use. Called under the stream's mutex: it may
   *  ask a stream downstream, never one upstream. */
  virtual double wantedHz() const { return Demand::EVERY_FRAME; }

  // Result of the original subscription request. A consumer can check it
  // before it starts draining a FIFO whose push may hold the state guard.
  bool wasAccepted() const { return accepted_; }

  // Pin the stream while holding the state guard. Release the guard before
  // taking the stream mutex to match the lock order of push and shutdown.
  // spec: docs/spec/orchestration/core-streams.md#lifetime-order
  void close() {
    interruptPush();
    Stream<T> *stream;
    {
      auto ref = state.ref();
      if (!ref->stream) // Already closed, do nothing
        return;
      stream = ref->stream;
      ref->stream = nullptr;
      stream->closes_in_flight_.fetch_add(1, std::memory_order_acq_rel);
    }
    stream->unsubscribe(this);
    stream->closes_in_flight_.fetch_sub(1, std::memory_order_acq_rel);
    onClose(nullptr);
  }

  // Throw Unsubscribe from push() to unsubscribe self from stream.
  class Unsubscribe {};
};

template <typename S, SmartPtrLike T, typename... Args>
Subscription<S> subscribeTo(Stream<T> *stream, Args &&...args) {
  Subscription<S> subscriber(new S(std::forward<Args>(args)...));
  static_cast<Subscriber<T> *>(subscriber.get())->attach(stream);
  return subscriber;
}
