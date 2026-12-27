// Built without stepped.h's names: the waits here are real.
#include "stepped.h"
#undef condition_variable
#undef thread
#undef sleep_for
#undef sleep_until

#include "stepped-world.h"

namespace Stepped {

// One core thread runs at a time, in the order they were woken; only the
// world's own thread runs beside it.
struct Thread {
  std::condition_variable turn;
  bool granted = false;
  // Joined: it sleeps no more.
  bool hurried = false;
  Waiter *sleeping = nullptr;
};
struct Waiter {
  std::condition_variable cv; // the world's
  Thread *thread = nullptr;
  bool woken = false, expired = false;
  int64_t deadlineNs = -1;
  std::vector<Waiter *> *queue = nullptr;
};

namespace {
std::mutex &mtx = *new std::mutex;
std::condition_variable &idle = *new std::condition_variable;
std::vector<Waiter *> &timed = *new std::vector<Waiter *>;
std::vector<Thread *> &ready = *new std::vector<Thread *>;
bool taken = false;
thread_local std::shared_ptr<Thread> self;

template <class T> void drop(std::vector<T> &v, T item) { v.erase(std::remove(v.begin(), v.end(), item), v.end()); }

void grant() {
  if (taken)
    return;
  if (ready.empty()) {
    idle.notify_all();
    return;
  }
  Thread *next = ready.front();
  ready.erase(ready.begin());
  taken = next->granted = true;
  next->turn.notify_one();
}
void yield() {
  taken = false;
  grant();
}
void awaitTurn(std::unique_lock<std::mutex> &lk) {
  self->turn.wait(lk, [] { return self->granted; });
  self->granted = false;
}
bool quiet() { return !taken && ready.empty(); }

void rouse(Waiter *w, bool expired) {
  if (w->queue)
    drop(*w->queue, w);
  drop(timed, w);
  w->woken = true;
  w->expired = expired;
  if (w->thread) {
    ready.push_back(w->thread);
    grant();
  } else {
    w->cv.notify_one();
  }
}
} // namespace

bool block(std::vector<Waiter *> *queue, int64_t deadlineNs, const std::function<void()> &release) {
  std::unique_lock lk(mtx);
  Waiter w;
  w.thread = self.get();
  w.queue = queue;
  if (queue)
    queue->push_back(&w);
  if (release)
    release();
  const auto expired = [&] {
    if (queue)
      drop(*queue, &w);
    return false;
  };
  if (!self) {
    if (deadlineNs < 0) {
      w.cv.wait(lk, [&] { return w.woken; });
      return true;
    }
    // The world's own thread cannot wait for time to pass.
    idle.wait(lk, quiet);
    return w.woken || expired();
  }
  if (deadlineNs >= 0) {
    if (self->hurried || deadlineNs <= hostNs())
      return expired();
    w.deadlineNs = deadlineNs;
    timed.push_back(&w);
    self->sleeping = &w;
  }
  yield();
  awaitTurn(lk);
  self->sleeping = nullptr;
  return !w.expired;
}

void wake(std::vector<Waiter *> &queue, bool all) {
  std::scoped_lock lk(mtx);
  while (!queue.empty()) {
    rouse(queue.front(), false);
    if (!all)
      break;
  }
}

void sleepUntil(int64_t atNs) { block(nullptr, atNs, {}); }

std::shared_ptr<Thread> starting() {
  std::scoped_lock lk(mtx);
  auto thread = std::make_shared<Thread>();
  ready.push_back(thread.get());
  grant();
  return thread;
}
void run(const std::shared_ptr<Thread> &thread, const std::function<void()> &body) {
  self = thread;
  {
    std::unique_lock lk(mtx);
    awaitTurn(lk);
  }
  body();
  std::scoped_lock lk(mtx);
  yield();
}
void joining(const std::shared_ptr<Thread> &thread, const std::function<void()> &join) {
  {
    std::scoped_lock lk(mtx);
    thread->hurried = true;
    if (thread->sleeping && !thread->sleeping->woken)
      rouse(thread->sleeping, true);
    if (self)
      yield();
  }
  join();
  if (self) {
    std::unique_lock lk(mtx);
    ready.push_back(self.get());
    grant();
    awaitTurn(lk);
  }
}

void settle() {
  std::unique_lock lk(mtx);
  idle.wait(lk, quiet);
}
bool expireOne(int64_t nowNs) {
  std::scoped_lock lk(mtx);
  Waiter *due = nullptr;
  for (Waiter *w : timed)
    if (w->deadlineNs <= nowNs && (!due || w->deadlineNs < due->deadlineNs))
      due = w;
  if (due)
    rouse(due, true);
  return due;
}

} // namespace Stepped
