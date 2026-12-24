#pragma once

#include <mutex>

namespace Arv {

/** Whether a camera is acquiring, and the one way to write a setting that it
 *  only takes reliably while it is not. The callables issue the commands. */
class Acquisition {
public:
  template <typename Start> void start(Start &&startCommand) {
    std::scoped_lock lock(mutex_);
    startCommand();
    running_ = true;
  }

  template <typename Stop> void stop(Stop &&stopCommand) {
    std::scoped_lock lock(mutex_);
    running_ = false;
    stopCommand();
  }

  /** Runs `write` with a running acquisition stopped, and starts it again
   *  even when `write` throws. */
  template <typename Stop, typename Write, typename Start>
  void whileStopped(Stop &&stopCommand, Write &&write, Start &&startCommand) {
    std::scoped_lock lock(mutex_);
    if (!running_)
      return write();
    stopCommand();
    try {
      write();
    } catch (...) {
      startCommand();
      throw;
    }
    startCommand();
  }

private:
  std::mutex mutex_;
  bool running_ = false;
};

} // namespace Arv
