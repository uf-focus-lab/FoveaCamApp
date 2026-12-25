// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Names the calling thread. A name over the platform's limit keeps its tail:
// node ids share their head (`camera/<serial>/...`) and differ at the end.

#include <cstring>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <pthread.h>
#endif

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
  const size_t length = std::strlen(name);
  const char *tail = length > LIMIT ? name + (length - LIMIT) : name;
#if defined(__APPLE__)
  pthread_setname_np(tail);
#else
  pthread_setname_np(pthread_self(), tail);
#endif
#endif
}
