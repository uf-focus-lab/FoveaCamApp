// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Sealed calibration records for the store tests: a plausible mirror, and a
// binding to serials 101, 102, 103 naming the mirror records by ID byte.

#pragma once

#include <cstring>
#include <vector>

#include <Protocol/Calibration.h>

namespace Records {

using Bytes = std::vector<uint8_t>;
using Calibration::Header;
using Calibration::Subject;

inline Bytes record(uint16_t kind, uint8_t schema, Subject subject, uint8_t id,
             const void *payload, size_t size) {
  Header h{};
  h.kind = kind;
  h.schema = schema;
  h.subject = uint8_t(subject);
  h.length = uint16_t(size);
  std::memset(h.id, id, sizeof h.id);
  h.camera_serial = subject == Subject::Rig ? 0 : 1000u + id;
  h.crc32 = Calibration::checksum(h, payload);
  Bytes out(sizeof h + size);
  std::memcpy(out.data(), &h, sizeof h);
  std::memcpy(out.data() + sizeof h, payload, size);
  return out;
}

template <typename T>
inline Bytes record(Subject subject, uint8_t id, const T &p) {
  return record(uint16_t(T::KIND), T::SCHEMA, subject, id, &p, sizeof p);
}

inline Calibration::Mirror mirror(float resonance) {
  Calibration::Mirror m{};
  for (Calibration::MirrorAxis *a : {&m.x, &m.y}) {
    a->resonance_hz = {resonance, resonance * 0.95f, resonance * 1.05f};
    a->q = {20, 15, 25};
    a->gain_rad_per_volt = {0.001f, 0.0009f, 0.0011f};
    a->delay_us = {50, 40, 60};
    a->tilt_limit_rad = 0.1f;
  }
  m.filter = {uint8_t(Calibration::FilterModel::Bessel5), 0, 120, {120, 2000},
              0.6f};
  m.voltage_limit = 170;
  m.slew_volts_per_ms = 8;
  return m;
}

inline Calibration::Binding binding(uint8_t mirrorL, uint8_t mirrorR) {
  Calibration::Binding b{};
  b.serials[0] = 101;
  b.serials[1] = 102;
  b.serials[2] = 103;
  b.revision = 1;
  std::memset(b.records[size_t(Calibration::Slot::MirrorL)], mirrorL, 16);
  std::memset(b.records[size_t(Calibration::Slot::MirrorR)], mirrorR, 16);
  return b;
}

} // namespace Records
