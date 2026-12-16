// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Portable thread naming. The pthread signatures diverge by platform:
//   - macOS: pthread_setname_np(const char *) names the CALLING thread.
//   - Linux (glibc): pthread_setname_np(pthread_t, const char *) and the name
//     is truncated to 15 bytes + NUL (longer names return ERANGE — harmless,
//     the return value is ignored since this is only a debugging aid).
// Callers always name the current thread, so wrap both forms behind one call.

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
#elif defined(__APPLE__)
  pthread_setname_np(name);
#else
  pthread_setname_np(pthread_self(), name);
#endif
}
