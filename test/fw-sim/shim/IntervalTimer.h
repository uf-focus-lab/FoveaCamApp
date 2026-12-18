// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Host stand-in for Teensy's IntervalTimer: one periodic interrupt on the
// simulated clock (hal.cpp), dispatched at its priority like the PIT.

#pragma once

#include <Arduino.h>

class IntervalTimer {
public:
  using callback_t = void (*)();
  bool begin(callback_t callback, uint32_t periodUs);
  void end();
  void priority(uint8_t n);

private:
  int slot = -1;
  uint8_t level = 128;
};
