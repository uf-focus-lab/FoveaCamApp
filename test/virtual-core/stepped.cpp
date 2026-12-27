// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The turns. Built without stepped.h's names: the waits here are real.
#include "stepped.h"
#undef mutex
#undef condition_variable
#undef thread
#undef sleep_for
#undef sleep_until
#undef yield
#undef steady_clock

#include <cstdio>
#include <cstdlib>
#include <deque>
#include <pthread.h>

#include "stepped-world.h"

namespace Stepped {

struct Thread {
  std::condition_variable turn;
  bool granted = false;
  pthread_t handle{};
  std::vector<Waiter *> joining;
  // What it waits for, for the watchdog.
  const char *what = "its turn";
  Lock *lock = nullptr;
};
struct Waiter {
  Thread *thread = nullptr;
  std::condition_variable cv; // of a thread that takes no turns
  bool woken = false, expired = false;
  int64_t deadlineNs = -1;
  std::vector<Waiter *> *queue = nullptr;
};

namespace {
// Real time the world waits for the core's threads before it calls them stuck.
constexpr auto STUCK = std::chrono::seconds(30);
// Virtual time JavaScript's thread waits without a deadline.
constexpr int64_t STUCK_NS = 60'000'000'000;

std::mutex &mtx = *new std::mutex;
using Held = std::unique_lock<std::mutex>;
std::vector<Thread *> &alive = *new std::vector<Thread *>;
std::vector<Waiter *> &sleepers = *new std::vector<Waiter *>;
std::deque<Thread *> &ready = *new std::deque<Thread *>;
Thread *running = nullptr;
Thread *world = nullptr;
bool worldRests = false; // until every other thread waits
thread_local Thread *self = nullptr;

template <class T> void drop(std::vector<T> &v, T item) { v.erase(std::remove(v.begin(), v.end(), item), v.end()); }

std::string nameOf(Thread *t) {
  if (!t)
    return "a thread the core did not start";
  if (t == world)
    return "JavaScript";
  char name[64] = "";
  if (t->handle)
    pthread_getname_np(t->handle, name, sizeof name);
  return *name ? name : "a thread not named yet";
}

[[noreturn]] void stuck(const char *why) {
  std::fprintf(stderr, "virtual core: stuck: %s\n", why);
  if (running && running != world)
    std::fprintf(stderr, "  %s has the turn and does not pass it on\n", nameOf(running).c_str());
  for (Thread *t : alive)
    if (t != running || t == world) {
      std::fprintf(stderr, "  %s waits for %s", nameOf(t).c_str(), t->what);
      if (t->lock)
        std::fprintf(stderr, " that %s holds", nameOf(t->lock->by).c_str());
      std::fprintf(stderr, "\n");
    }
  std::abort();
}

void grant() {
  if (running)
    return;
  Thread *next = nullptr;
  if (!ready.empty()) {
    next = ready.front();
    ready.pop_front();
  } else if (worldRests) {
    next = world;
    worldRests = false;
  }
  if (!next)
    return;
  running = next;
  next->granted = true;
  next->turn.notify_one();
}
void leave() {
  running = nullptr;
  grant();
}
void awaitTurn(Held &lk) {
  const auto granted = [] { return self->granted; };
  if (self != world)
    self->turn.wait(lk, granted);
  else if (!self->turn.wait_for(lk, STUCK, granted))
    stuck("30 s of real time");
  self->granted = false;
  self->what = "its turn";
  self->lock = nullptr;
}

void rouse(Waiter *w, bool expired) {
  if (w->queue)
    drop(*w->queue, w);
  if (w->deadlineNs >= 0)
    drop(sleepers, w);
  w->woken = true;
  w->expired = expired;
  if (!w->thread)
    return w->cv.notify_one();
  ready.push_back(w->thread);
  grant();
}

bool expireOne(int64_t nowNs) {
  Waiter *due = nullptr;
  for (Waiter *w : sleepers)
    if (w->deadlineNs <= nowNs && (!due || w->deadlineNs < due->deadlineNs))
      due = w;
  if (due)
    rouse(due, true);
  return due;
}

void settle(Held &lk) {
  self->what = "every thread to wait";
  worldRests = true;
  leave();
  awaitTurn(lk);
}

// Whether it was woken before `deadlineNs`.
bool block(Held &lk, std::vector<Waiter *> *queue, int64_t deadlineNs, const char *what, Lock *lock = nullptr) {
  Waiter w;
  w.thread = self;
  w.queue = queue;
  if (queue)
    queue->push_back(&w);
  const auto expired = [&] {
    if (queue)
      drop(*queue, &w);
    return false;
  };
  if (!self) {
    const auto woken = [&] { return w.woken; };
    if (deadlineNs < 0)
      w.cv.wait(lk, woken);
    else if (!w.cv.wait_for(lk, std::chrono::nanoseconds(std::max<int64_t>(0, deadlineNs - nowNs())), woken))
      return expired();
    return true;
  }
  if (deadlineNs >= 0 && deadlineNs <= nowNs())
    return expired();
  if (self == world) {
    // The world's own thread waits by letting time pass.
    w.thread = nullptr;
    self->lock = lock;
    const int64_t untilNs = deadlineNs < 0 ? nowNs() + STUCK_NS : deadlineNs;
    for (settle(lk); !w.woken && nowNs() < untilNs; settle(lk)) {
      lk.unlock();
      const bool passed = pass();
      lk.lock();
      self->what = what;
      if (!passed)
        stuck("JavaScript's thread waits inside a pass of the world, where no time can go by");
    }
    if (w.woken)
      return true;
    self->what = what;
    if (deadlineNs < 0)
      stuck("JavaScript waited a virtual minute");
    return expired();
  }
  if (deadlineNs >= 0) {
    w.deadlineNs = deadlineNs;
    sleepers.push_back(&w);
  }
  self->what = what;
  self->lock = lock;
  leave();
  awaitTurn(lk);
  return !w.expired;
}

void take(Held &lk, Lock &lock) {
  if (lock.taken && lock.again && lock.by == self) {
    lock.depth++;
    return;
  }
  while (lock.taken)
    block(lk, &lock.waiting, -1, "a lock", &lock);
  lock.taken = true;
  lock.by = self;
}
void release(Lock &lock) {
  if (lock.depth) {
    lock.depth--;
    return;
  }
  lock.taken = false;
  lock.by = nullptr;
  if (!lock.waiting.empty())
    rouse(lock.waiting.front(), false);
}
} // namespace

void lock(Lock &lock) {
  Held lk(mtx);
  take(lk, lock);
}
bool tryLock(Lock &lock) {
  std::scoped_lock lk(mtx);
  if (lock.taken) {
    const bool again = lock.again && lock.by == self;
    lock.depth += again;
    return again;
  }
  lock.by = self;
  return lock.taken = true;
}
void unlock(Lock &lock) {
  std::scoped_lock lk(mtx);
  release(lock);
}

bool wait(std::vector<Waiter *> &queue, Lock &lock, int64_t deadlineNs) {
  Held lk(mtx);
  release(lock);
  const bool woken = block(lk, &queue, deadlineNs, "a signal");
  take(lk, lock);
  return woken;
}
void wake(std::vector<Waiter *> &queue, bool all) {
  std::scoped_lock lk(mtx);
  while (!queue.empty()) {
    rouse(queue.front(), false);
    if (!all)
      break;
  }
}

void sleepUntil(int64_t atNs) {
  Held lk(mtx);
  block(lk, nullptr, std::max<int64_t>(0, atNs), "a time");
}
void yield() {
  if (!self)
    return std::this_thread::yield();
  Held lk(mtx);
  ready.push_back(self);
  leave();
  awaitTurn(lk);
}

std::shared_ptr<Thread> starting() {
  std::scoped_lock lk(mtx);
  auto thread = std::make_shared<Thread>();
  alive.push_back(thread.get());
  ready.push_back(thread.get());
  grant();
  return thread;
}
void run(const std::shared_ptr<Thread> &thread, const std::function<void()> &body) {
  self = thread.get();
  {
    Held lk(mtx);
    self->handle = pthread_self();
    awaitTurn(lk);
  }
  body();
  std::scoped_lock lk(mtx);
  drop(alive, self);
  while (!thread->joining.empty())
    rouse(thread->joining.front(), false);
  leave();
}
void joining(const std::shared_ptr<Thread> &thread, const std::function<void()> &join) {
  if (!self)
    return join();
  {
    Held lk(mtx);
    if (std::find(alive.begin(), alive.end(), thread.get()) != alive.end())
      block(lk, &thread->joining, -1, "a thread to end");
  }
  join();
}

void enter() {
  std::scoped_lock lk(mtx);
  world = running = self = new Thread;
  alive.push_back(world);
}
void settle() {
  Held lk(mtx);
  settle(lk);
}
void settleDue(int64_t nowNs) {
  Held lk(mtx);
  do
    settle(lk);
  while (expireOne(nowNs));
}

} // namespace Stepped
