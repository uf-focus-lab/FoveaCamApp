// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// One value per key while anyone holds it, whichever thread lets go last, and
// nothing touches its memory once it is freed.
#include <atomic>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <iterator>
#include <new>
#include <thread>
#include <vector>

#include <utils/ref-count.h>

#define EXPECT(cond)                                                                               \
  do {                                                                                             \
    if (!(cond)) {                                                                                 \
      std::cerr << __FILE__ << ":" << __LINE__ << ": expected " #cond << std::endl;                \
      std::exit(1);                                                                                \
    }                                                                                              \
  } while (0)

// While `watching`, freed memory is kept, with what it held.
constexpr size_t HEAD = 16;
static bool watching = false;
static struct {
  char *at, *held;
  size_t size;
} freed[64];
static size_t freedCount = 0;

void *operator new(size_t size) {
  auto *at = static_cast<char *>(std::malloc(HEAD + size));
  if (!at)
    throw std::bad_alloc();
  std::memcpy(at, &size, sizeof size);
  return at + HEAD;
}
void operator delete(void *p) noexcept {
  if (!p)
    return;
  char *at = static_cast<char *>(p) - HEAD;
  if (!watching || freedCount == std::size(freed))
    return std::free(at);
  size_t size;
  std::memcpy(&size, at, sizeof size);
  auto *held = static_cast<char *>(std::malloc(size));
  std::memcpy(held, p, size);
  freed[freedCount++] = {static_cast<char *>(p), held, size};
}
void operator delete(void *p, size_t) noexcept { operator delete(p); }

static bool untouched() {
  for (size_t i = 0; i < freedCount; i++)
    if (std::memcmp(freed[i].at, freed[i].held, freed[i].size))
      return false;
  return true;
}

static std::atomic<int> alive{0}, most{0};

struct Value {
  explicit Value(const std::string &) {
    const int now = ++alive;
    for (int seen = most; now > seen && !most.compare_exchange_weak(seen, now);) {
    }
  }
  ~Value() { --alive; }
};

int main() {
  RefCount::Map<std::string, Value> values;
  {
    const auto first = values.get("a"), again = values.get("a");
    EXPECT(first.get() == again.get() && alive == 1);
    watching = true;
  }
  watching = false;
  EXPECT(alive == 0 && freedCount > 0 && untouched());

  std::vector<std::thread> threads;
  for (int t = 0; t < 4; t++)
    threads.emplace_back([&] {
      for (int i = 0; i < 2000; i++)
        const auto held = values.get("a"), copy = held;
    });
  for (auto &thread : threads)
    thread.join();
  EXPECT(alive == 0 && most == 1);
  std::cout << "ref-count OK" << std::endl;
}
