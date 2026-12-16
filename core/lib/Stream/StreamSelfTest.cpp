// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Hardware-free native self-test for the destroyed-mutex teardown race
// (core/test/38-stream-teardown-race.ts). Deliberately isolated from cameras /
// the ClockCalibrator so the ONLY thing under stress is Stream destruction vs
// concurrent Subscriber::close(unsubscribe=true).
//
// The race: Subscriber::close() captures a raw
// Stream* under its state guard, releases the guard, then locks stream->mutex in
// unsubscribe(). If the owning object's ~Stream frees that mutex in the gap, the
// lock hits a destroyed std::mutex — macOS libc++ reports EINVAL -> system_error
// -> thrown from the noexcept ~Subscriber -> std::terminate (exit 6). Pre-fix
// this self-test aborts/segfaults within a few iterations; post-fix (eject-all-
// and-drain in Stream::shutdown + the closes_in_flight_ gate) it runs clean.

#include <atomic>
#include <cstddef>
#include <semaphore>
#include <memory>
#include <thread>
#include <vector>

#include <napi.h>

#include <Stream/Stream.h>

namespace {

using Payload = std::shared_ptr<int>;

struct RaceStream : ::Stream<Payload> {
  ~RaceStream() { shutdown(); }
  void start() override {}
  void stop() override {}
  Payload iterate() override { return payload; }
  void finish() { shutdown(); }
  const Payload payload = std::make_shared<int>(42);
};

struct StartFailureStream : RaceStream {
  ~StartFailureStream() { shutdown(); }
  void start() override { throw std::runtime_error("test startup failure"); }
};

struct RaceSub : Subscriber<Payload> {
  ~RaceSub() override {
    if (!closed)
      std::terminate();
  }
  void push(const Payload &value) override {
    if (*value != *expected || closed)
      std::terminate();
  }
  void onClose(const TracedError::Ptr &) noexcept override {
    if (closed)
      std::terminate();
    closed = true;
  }

  const Payload expected = std::make_shared<int>(42);
  bool closed = false;
};

struct DispatchStream : ::Stream<Payload> {
  ~DispatchStream() { shutdown(); }
  void start() override { ready.acquire(); }
  void stop() override {}
  Payload iterate() override {
    return published++ == 0 ? first : later;
  }
  std::binary_semaphore ready{0};
  const Payload first = std::make_shared<int>(1);
  const Payload later = std::make_shared<int>(2);
  uint64_t published = 0;
};

struct DispatchProbe {
  std::binary_semaphore entered{0};
  std::binary_semaphore resume{0};
  std::binary_semaphore received{0};
  int blockedIndex = -1;
  int replacementFirstItem = 0;
};

struct RecycledSub : Subscriber<Payload> {
  // Use fixed storage so reattachment always reuses the exact address.
  static inline thread_local void *storage = nullptr;
  static void *operator new(size_t) { return storage; }
  static void operator delete(void *) noexcept {}

  RecycledSub(DispatchProbe &probe, int index)
      : probe(probe), index(index) {}

  void push(const Payload &value) override {
    if (index == -1) {
      if (probe.replacementFirstItem == 0) {
        probe.replacementFirstItem = *value;
        probe.received.release();
      }
    } else if (probe.blockedIndex == -1) {
      probe.blockedIndex = index;
      probe.entered.release();
      probe.resume.acquire();
    }
  }

  DispatchProbe &probe;
  const int index;
};

void checkRecycledSubscriber() {
  DispatchProbe probe;
  alignas(RecycledSub) std::byte storage[2][sizeof(RecycledSub)];
  DispatchStream stream;
  Subscription<RecycledSub> subscriptions[2];
  for (int i = 0; i < 2; ++i) {
    RecycledSub::storage = storage[i];
    subscriptions[i] = subscribeTo<RecycledSub>(&stream, probe, i);
  }
  stream.ready.release();
  probe.entered.acquire();
  const int replace = 1 - probe.blockedIndex;
  subscriptions[replace].reset();
  RecycledSub::storage = storage[replace];
  subscriptions[replace] = subscribeTo<RecycledSub>(&stream, probe, -1);
  probe.resume.release();
  probe.received.acquire();
  if (probe.replacementFirstItem != 2)
    throw std::runtime_error("Recycled subscriber received an in-flight frame");
}

void checkStartupFailure() {
  StartFailureStream stream;
  auto sub = subscribeTo<RaceSub>(&stream);
  while (sub->state.snapshot().isActive())
    std::this_thread::yield();
  const auto error = sub->state.snapshot().error;
  if (!error || error->message.find("test startup failure") == std::string::npos)
    throw std::runtime_error(
        "Stream startup failure must close the subscriber with its error");
  stream.finish();
  auto late = subscribeTo<RaceSub>(&stream);
  if (late->state.snapshot().isActive())
    throw std::runtime_error("Terminated stream accepted a subscriber");
}

} // namespace

// __streamTeardownRaceSelfTest(iterations?, closers?) — churns, per iteration:
//   * build a Stream + `closers` subscribers (which start the producer thread),
//   * release ONE destroyer thread (delete stream -> ~Stream) and `closers`
//     closer threads (delete subscriber -> close(unsubscribe=true)) at the SAME
//     instant, so ~Stream and the cross-thread closes genuinely overlap.
// Returns the iteration count. A crash/abort mid-run IS the pre-fix proof; a
// clean return over thousands of iterations is the post-fix soak.
Napi::Value streamTeardownRaceSelfTest(const Napi::CallbackInfo &info) {
  auto env = info.Env();
  const uint32_t iterations = info.Length() > 0 && info[0].IsNumber()
                                  ? info[0].As<Napi::Number>().Uint32Value()
                                  : 4000;
  const uint32_t closers = info.Length() > 1 && info[1].IsNumber()
                               ? info[1].As<Napi::Number>().Uint32Value()
                               : 6;
  checkStartupFailure();
  checkRecycledSubscriber();
  for (uint32_t i = 0; i < iterations; i++) {
    auto *s = new RaceStream();
    std::vector<Subscription<RaceSub>> subs;
    subs.reserve(closers);
    for (uint32_t c = 0; c < closers; c++)
      subs.push_back(subscribeTo<RaceSub>(s));
    // Let the producer fan out for a beat so the stream mutex is hot.
    for (int w = 0; w < 64; w++)
      std::this_thread::yield();
    // Release all racers simultaneously.
    std::atomic<bool> go{false};
    std::vector<std::thread> racers;
    racers.reserve(closers + 1);
    racers.emplace_back([&] {
      while (!go.load(std::memory_order_acquire))
        std::this_thread::yield();
      delete s; // ~Stream: pre-fix leaves subs dangling; post-fix ejects+drains
    });
    for (uint32_t c = 0; c < closers; c++)
      racers.emplace_back([&, c] {
        while (!go.load(std::memory_order_acquire))
          std::this_thread::yield();
        subs[c].reset(); // close + unsubscribe before ~RaceSub
      });
    go.store(true, std::memory_order_release);
    for (auto &t : racers)
      t.join();
  }
  return Napi::Number::New(env, iterations);
}
