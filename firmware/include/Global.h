// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <Arduino.h>

#include <COBS/RX.h>
#include <COBS/TX.h>
#include <Protocol/Packet.h>
#include <crash.h>

// Not Time.h: on a case-insensitive filesystem that name shadows <time.h> in
// the host simulator build.
#include <TimeCounter.h>

// Unrecoverable: drops the rail and the trigger lines, reports `err` and
// restarts into safe mode.
[[noreturn]] void crash(const char *err);

namespace COBS {

extern RX rx;
extern TX tx;

} // namespace COBS

namespace Global {

// Controller clock in µs since boot. Safe at every interrupt priority.
uint64_t now();

extern Packet::LogLevel::Level log_level;
// DAC code the electrode pairs centre on.
extern uint16_t bias;

// LOG lines leave at most LOG_BURST at once and LOG_PER_SECOND on average;
// the rest are counted as FAULT LogDropped.
constexpr uint32_t LOG_BURST = 16;
constexpr uint32_t LOG_PER_SECOND = 200;
void log(const char *text, size_t size);

} // namespace Global

extern char log_buffer[COBS::MaxPacketSize];
#define LOG(LV, TP, ...)                                                       \
  if (::Global::log_level >= ::Packet::LogLevel::LV) {                         \
    const int length = snprintf(log_buffer, sizeof(log_buffer),               \
                                "[" #LV "] " TP __VA_OPT__(, __VA_ARGS__));    \
    if (length > 0)                                                            \
      ::Global::log(log_buffer, size_t(length) < sizeof(log_buffer)           \
                                    ? size_t(length)                           \
                                    : sizeof(log_buffer) - 1);                 \
  }

#define ERR(...) LOG(ERR, __VA_ARGS__)
#define WARN(...) LOG(WARN, __VA_ARGS__)
#define INFO(...) LOG(INFO, __VA_ARGS__)
#define VERB(...) LOG(VERB, __VA_ARGS__)
