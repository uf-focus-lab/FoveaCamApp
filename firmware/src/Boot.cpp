// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Boot.h"

#include <Arduino.h>

#include "Platform.h"

namespace Boot {

namespace {

// Retained word: MAGIC in the top half, the WATCHING and SAFE flags, the
// consecutive count.
constexpr uint32_t MAGIC = 0xFCA5u << 16;
constexpr uint32_t MAGIC_MASK = 0xFFFFu << 16;
constexpr uint32_t WATCHING = 1u << 9;
constexpr uint32_t SAFE = 1u << 8;
constexpr uint32_t COUNT = 0xFFu;

bool watchdog = false;
bool safe = false;
bool watching = false;
uint8_t resets = 0;

void store(bool safeNext) {
  Platform::retain(MAGIC | (watching ? WATCHING : 0) | (safeNext ? SAFE : 0) |
                   resets);
}

} // namespace

void start() {
  const uint8_t cause = Platform::resetCause();
  const uint32_t word = Platform::retained();
  const bool valid = (word & MAGIC_MASK) == MAGIC;
  const uint8_t previous = valid ? uint8_t(word & COUNT) : 0;
  watchdog = (cause & Platform::WATCHDOG) && valid && (word & WATCHING);
  resets = !watchdog ? 0 : previous < COUNT ? previous + 1 : COUNT;
  safe = (cause & Platform::FAULT) ||
         (valid && (word & SAFE) && (cause & Platform::SOFTWARE));
  watching = true;
  store(false);
  Platform::watchdogStart(WATCHDOG_TIMEOUT_MS);
}

void feed() { Platform::watchdogFeed(); }

void handoff() {
  if (!watching) return;
  watching = false;
  store(false);
}

bool fromWatchdog() { return watchdog; }

uint8_t watchdogResets() { return resets; }

void clearWatchdogResets() {
  resets = 0;
  store(false);
}

bool safeMode() { return safe; }

void restartSafe() {
  store(true);
  Platform::restart();
}

void restart() {
  store(false);
  Platform::restart();
}

void hang() {
  while (true) delayMicroseconds(1000);
}

} // namespace Boot
