// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A stream's lifetime rules under contention: destroying a stream ejects and
// drains its subscribers, a close never waits on the fan-out it interrupts, and
// a stream that fails to start closes its subscribers with the reason.
// spec: docs/spec/orchestration/core-streams.md#lifetime-order

#include <atomic>
#include <cstddef>
#include <cstdio>
#include <semaphore>
#include <memory>
#include <thread>
#include <vector>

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

// Closers unsubscribe while the producer pushes at full rate.
void checkCloseDuringFanout(int rounds, int width) {
  RaceStream stream;
  for (int round = 0; round < rounds; ++round) {
    std::vector<Subscription<RaceSub>> subs;
    for (int i = 0; i < width; ++i)
      subs.push_back(subscribeTo<RaceSub>(&stream));
    std::vector<std::thread> closers;
    for (auto &sub : subs)
      closers.emplace_back([&sub] { sub.reset(); });
    for (auto &closer : closers)
      closer.join();
  }
}

// The stream is destroyed at the same instant its subscribers close.
void checkDestroyDuringClose(int rounds, int width) {
  for (int round = 0; round < rounds; ++round) {
    auto stream = std::make_unique<RaceStream>();
    std::vector<Subscription<RaceSub>> subs;
    for (int i = 0; i < width; ++i)
      subs.push_back(subscribeTo<RaceSub>(stream.get()));
    for (int i = 0; i < 64; ++i)
      std::this_thread::yield();
    std::atomic<bool> go{false};
    const auto racer = [&go](auto step) {
      return std::thread([&go, step = std::move(step)]() mutable {
        while (!go.load(std::memory_order_acquire))
          std::this_thread::yield();
        step();
      });
    };
    std::vector<std::thread> racers;
    racers.push_back(racer([&] { stream.reset(); }));
    for (auto &sub : subs)
      racers.push_back(racer([&sub] { sub.reset(); }));
    go.store(true, std::memory_order_release);
    for (auto &thread : racers)
      thread.join();
  }
}

} // namespace

int main() {
  checkStartupFailure();
  checkRecycledSubscriber();
  checkCloseDuringFanout(1000, 8);
  checkDestroyDuringClose(4000, 6);
  std::puts("stream lifetime: ok");
}
