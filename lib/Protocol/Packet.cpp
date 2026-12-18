// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <convert.h>

#include "Packet.h"

template <> std::string convert(const Packet::LogLevel::Level &level) {
  switch (level) {
  case Packet::LogLevel::Level::OFF:
    return "OFF";
  case Packet::LogLevel::Level::ERR:
    return "ERR";
  case Packet::LogLevel::Level::WARN:
    return "WARN";
  case Packet::LogLevel::Level::INFO:
    return "INFO";
  case Packet::LogLevel::Level::VERB:
    return "VERB";
  default:
#if defined(__EXCEPTIONS) || defined(__cpp_exceptions)
    throw std::invalid_argument("Unknown Packet::LogLevel::Level: " +
                                std::to_string(static_cast<uint8_t>(level)));
#else
    return "OFF";
#endif
  }
}

template <> Packet::LogLevel::Level convert(const std::string &level) {
  if (level == "OFF")
    return Packet::LogLevel::Level::OFF;
  if (level == "ERR")
    return Packet::LogLevel::Level::ERR;
  if (level == "WARN")
    return Packet::LogLevel::Level::WARN;
  if (level == "INFO")
    return Packet::LogLevel::Level::INFO;
  if (level == "VERB")
    return Packet::LogLevel::Level::VERB;
#if defined(__EXCEPTIONS) || defined(__cpp_exceptions)
  throw std::invalid_argument("Unknown log level: " + level);
#else
  return Packet::LogLevel::Level::OFF;
#endif
}
