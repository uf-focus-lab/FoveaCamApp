// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// The few helper threads of one brick whose picture is too much for one thread. They
// sleep between pictures. Not synchronized: one brick thread owns it.
// spec: docs/spec/orchestration/core-streams.md#threads

#include <algorithm>
#include <condition_variable>
#include <exception>
#include <functional>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <utils/thread.h>

class Crew {
public:
  static constexpr int SIZE = 4;

  explicit Crew(std::string name) : name_(std::move(name)) {}
  ~Crew() {
    {
      std::scoped_lock lock(mutex_);
      leaving_ = true;
    }
    work_.notify_all();
    for (auto &helper : helpers_)
      helper.join();
  }
  Crew(const Crew &) = delete;

  /** Does `part(0)` to `part(parts - 1)`, the first of them here, and returns when all
   *  are done; rethrows the first failure. The helpers start with the first call. */
  void run(int parts, const std::function<void(int)> &part) {
    if (parts <= 0)
      return;
    while (int(helpers_.size()) < std::min(parts, SIZE) - 1)
      helpers_.emplace_back([this] {
        set_thread_name(name_.c_str());
        help();
      });
    std::unique_lock lock(mutex_);
    part_ = &part;
    next_ = 0;
    parts_ = left_ = parts;
    failure_ = nullptr;
    work_.notify_all();
    take(lock);
    done_.wait(lock, [&] { return left_ == 0; });
    if (failure_)
      std::rethrow_exception(failure_);
  }

  /** `rows` in `SIZE` bands: `band(from, to)`. */
  template <typename Band> void bands(int rows, Band &&band) {
    const int step = (rows + SIZE - 1) / SIZE;
    run((rows + step - 1) / std::max(1, step), [&](int i) { band(i * step, std::min(rows, (i + 1) * step)); });
  }

private:
  void help() {
    std::unique_lock lock(mutex_);
    for (;;) {
      work_.wait(lock, [&] { return leaving_ || next_ < parts_; });
      if (leaving_)
        return;
      take(lock);
    }
  }

  void take(std::unique_lock<std::mutex> &lock) {
    while (next_ < parts_) {
      const int mine = next_++;
      const auto &part = *part_;
      lock.unlock();
      std::exception_ptr failed;
      try {
        part(mine);
      } catch (...) {
        failed = std::current_exception();
      }
      lock.lock();
      if (failed && !failure_)
        failure_ = failed;
      if (--left_ == 0)
        done_.notify_one();
    }
  }

  const std::string name_;
  std::mutex mutex_;
  std::condition_variable work_, done_;
  const std::function<void(int)> *part_ = nullptr;
  int next_ = 0, parts_ = 0, left_ = 0;
  std::exception_ptr failure_;
  bool leaving_ = false;
  std::vector<std::thread> helpers_;
};
