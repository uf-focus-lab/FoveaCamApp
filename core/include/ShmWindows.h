#pragma once
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <atomic>
#include <stdexcept>
#include <string>
#include <windows.h>

namespace ShmRing {
inline std::string uniqueWindowsSegmentName(const std::string &name) {
  static const uint64_t epoch = [] {
    FILETIME creation{}, exit{}, kernel{}, user{};
    if (GetProcessTimes(GetCurrentProcess(), &creation, &exit, &kernel, &user))
      return (static_cast<uint64_t>(creation.dwHighDateTime) << 32) |
             creation.dwLowDateTime;
    return static_cast<uint64_t>(GetTickCount64());
  }();
  static std::atomic<uint64_t> serial{0};
  return name + "." + std::to_string(GetCurrentProcessId()) + "." +
         std::to_string(epoch) + "." + std::to_string(serial.fetch_add(1));
}
inline std::string windowsMappingName(const std::string &name) {
  // The public name stays /fv.* on every platform. Only the OS boundary
  // changes. Local avoids requiring SeCreateGlobalPrivilege in normal desktop
  // sessions.
  if (name.rfind("/fv.", 0) != 0 ||
      name.find_first_of("/\\", 1) != std::string::npos)
    throw std::runtime_error("Invalid Fovea SHM name: " + name);
  return "Local\\" + name.substr(1);
}
inline std::string windowsMappingError(const char *action,
                                       const std::string &name) {
  return std::string(action) + " " + name + ": Windows error " +
         std::to_string(GetLastError());
}
} // namespace ShmRing
#endif
