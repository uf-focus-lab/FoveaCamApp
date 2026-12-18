// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <Arduino.h>
#include <cstdint>

// Masks every interrupt. Nests: restoring returns to the caller's mask, so a
// guard inside an interrupt handler never unmasks early.
namespace Irq {

#ifdef FOVEA_HOST_SIM
inline uint32_t save() {
  noInterrupts();
  return 0;
}
inline void restore(uint32_t) { interrupts(); }
#else
inline uint32_t save() {
  uint32_t primask;
  asm volatile("mrs %0, primask\n\tcpsid i" : "=r"(primask)::"memory");
  return primask;
}
inline void restore(uint32_t primask) {
  asm volatile("msr primask, %0" ::"r"(primask) : "memory");
}
#endif

class Guard {
  uint32_t state;

public:
  Guard() : state(save()) {}
  ~Guard() { restore(state); }
  Guard(const Guard &) = delete;
  Guard &operator=(const Guard &) = delete;
};

} // namespace Irq
