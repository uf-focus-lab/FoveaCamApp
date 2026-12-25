// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include "Packet.h"
#include "Protocol.h"
#include <array>
#include <cstddef>

// The host's names of the wire's status codes and fault kinds.
namespace Protocol::Names {

constexpr std::array<const char *, 19> STATUS = {
    "Ok",    "Malformed", "Unknown",      "Disabled", "Busy",      "Range",     "Late",
    "Full",  "Timeout",   "Stale",        "Slew",     "Acceleration", "Join",  "Gap",
    "Cancelled", "Throttled", "SafeMode", "Storage",  "Overlap"};
static_assert(STATUS.size() == size_t(Status::Overlap) + 1);

constexpr std::array<const char *, ::Packet::FAULT_KINDS> FAULT = {
    "unknown", "underrun",    "lateSplice", "guardClamped", "lateTick",
    "unknown", "storeRecord", "txDropped",  "logDropped",
    "frameTimeout", "usbCount"};
static_assert(size_t(::Packet::FaultKind::UsbCount) + 1 == ::Packet::FAULT_KINDS);

template <size_t N>
constexpr const char *nameOf(const std::array<const char *, N> &names, unsigned value) {
  return value < N ? names[value] : "unknown";
}

constexpr const char *status(Status s) { return nameOf(STATUS, unsigned(s)); }
constexpr const char *fault(uint8_t kind) { return nameOf(FAULT, kind); }

} // namespace Protocol::Names
