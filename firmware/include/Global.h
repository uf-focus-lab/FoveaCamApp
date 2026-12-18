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

} // namespace Global

extern char log_buffer[COBS::MaxPacketSize];
#define LOG(LV, TP, ...)                                                       \
  if (::Global::log_level >= ::Packet::LogLevel::LV) {                         \
    auto ret = snprintf(log_buffer, sizeof(log_buffer),                        \
                        "[" #LV "] " TP __VA_OPT__(, __VA_ARGS__));            \
    if (ret > 0) {                                                             \
      auto packet = ::Packet::Log::create(std::string(log_buffer));            \
      ::Protocol::push(packet);                                                \
    }                                                                          \
  }

#define ERR(...) LOG(ERR, __VA_ARGS__)
#define WARN(...) LOG(WARN, __VA_ARGS__)
#define INFO(...) LOG(INFO, __VA_ARGS__)
#define VERB(...) LOG(VERB, __VA_ARGS__)
