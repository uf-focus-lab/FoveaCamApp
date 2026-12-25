// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Names the calling thread. spec: docs/spec/orchestration/core-streams.md#dispatch-cost

#include <algorithm>
#include <string>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <pthread.h>
#endif

/** `name` within `limit` characters. A camera node's id is cut to the end of its
 *  serial, which tells two eyes apart, and the end of the rest. */
inline std::string short_thread_name(const std::string &name, size_t limit) {
  if (name.size() <= limit)
    return name;
  constexpr size_t SERIAL = 4;
  const std::string camera = "camera/";
  const auto rest = name.find('/', camera.size());
  if (name.starts_with(camera) && rest != std::string::npos && limit > SERIAL + 1) {
    const auto serial = name.substr(camera.size(), rest - camera.size());
    const auto head = serial.substr(serial.size() - std::min(serial.size(), SERIAL)) + ":";
    const auto tail = name.substr(rest + 1);
    const auto room = limit - head.size();
    return head + (tail.size() > room ? tail.substr(tail.size() - room) : tail);
  }
  return name.substr(name.size() - limit);
}

inline void set_thread_name(const char *name) {
#if defined(_WIN32)
  // Resolve dynamically so naming remains optional on older Windows hosts.
  using SetName = HRESULT(WINAPI *)(HANDLE, PCWSTR);
  const auto setName = reinterpret_cast<SetName>(GetProcAddress(
      GetModuleHandleW(L"kernel32.dll"), "SetThreadDescription"));
  if (setName) {
    wchar_t wide[64] = {};
    if (MultiByteToWideChar(CP_UTF8, 0, name, -1, wide, 64))
      setName(GetCurrentThread(), wide);
  }
#else
#if defined(__APPLE__)
  constexpr size_t LIMIT = 63;
#else
  constexpr size_t LIMIT = 15;
#endif
  const auto shortened = short_thread_name(name, LIMIT);
#if defined(__APPLE__)
  pthread_setname_np(shortened.c_str());
#else
  pthread_setname_np(pthread_self(), shortened.c_str());
#endif
#endif
}
