// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cmath>
#include <cstddef>
#include <cstdint>

#include "Limits.h"

// Calibration records kept in the controller's store. Every record is a
// Header followed by `length` payload bytes. Little-endian, float32 values.
// Spec: docs/spec/controller/serial-protocol.md#calibration-records
namespace Calibration {

enum class Kind : uint16_t {
  None = 0,
  Mirror = 1,
  Steering = 2,
  Camera = 3,
  Rig = 4,
  Binding = 5,
};

// Camera roles L, R, C double as record subjects; Rig names the whole rig.
enum class Subject : uint8_t { L = 0, R = 1, C = 2, Rig = 3 };
constexpr uint8_t ROLES = 3;

constexpr size_t ID_BYTES = 16;

#pragma pack(push, 1)

struct Header {
  uint16_t kind; // Kind
  uint8_t schema;
  uint8_t subject; // Subject
  uint16_t length; // payload bytes
  uint8_t id[ID_BYTES];
  uint32_t camera_serial; // 0 for Rig subjects
  uint32_t crc32;         // over the header up to this field, then the payload
};
static_assert(sizeof(Header) == 30);
static_assert(offsetof(Header, crc32) == 26);

struct Bounded {
  float value, min, max;
};
static_assert(sizeof(Bounded) == 12);

// Mechanical response of one axis from the drive after the driver filter to
// the tilt: a pole pair and a pure delay. Bounds are the measurement's
// uncertainty; value lies within them.
struct MirrorAxis {
  Bounded resonance_hz;
  Bounded q;
  Bounded gain_rad_per_volt;
  Bounded delay_us;
  float tilt_limit_rad;
};
static_assert(sizeof(MirrorAxis) == 52);

enum class FilterModel : uint8_t {
  None = 0,    // no driver filter between the DAC and the mirror
  Bessel5 = 1, // fifth-order Bessel, -3 dB at corner_per_setting x setting
};

// The driver filter: the model the axis fit removed, the setting it was
// measured at, and the setting each profile drives at (Packet::Profile
// order: baseline, lifted). Settings are in Hz (FCLK = 60 x setting).
struct MirrorFilter {
  uint8_t model; // FilterModel
  // Volts a transient command may pass the voltage limit by; 0 is off.
  uint8_t headroom_volts;
  uint16_t measured_hz;
  uint16_t profile_hz[2];
  float corner_per_setting;
};
static_assert(sizeof(MirrorFilter) == 12);

// Subject L or R. Volts are differential.
struct Mirror {
  static constexpr Kind KIND = Kind::Mirror;
  static constexpr uint8_t SCHEMA = 1;
  MirrorAxis x, y;
  MirrorFilter filter;
  float voltage_limit;
  float slew_volts_per_ms;
};
static_assert(sizeof(Mirror) == 124);

// Bivariate cubic in (x, y). Term order: x^3, x^2 y, x y^2, y^3, x^2, x y,
// y^2, x, y, 1.
struct Cubic {
  static constexpr size_t TERMS = 10;
  float x[TERMS], y[TERMS];
};
static_assert(sizeof(Cubic) == 80);

// Bivariate quadratic per homography element (row-major 3x3). Term order:
// x^2, x y, y^2, x, y, 1.
struct HomographyMap {
  static constexpr size_t TERMS = 6;
  float h[9][TERMS];
};
static_assert(sizeof(HomographyMap) == 216);

// Subject L or R. Angles in the extrinsic fit's angle space, volts
// differential. Magnification 0 means unmeasured.
struct Steering {
  static constexpr Kind KIND = Kind::Steering;
  static constexpr uint8_t SCHEMA = 1;
  Cubic angle_to_volts;
  Cubic volts_to_angle;
  float drift_x, drift_y;
  float magnification;
  HomographyMap angle_to_homography;
};
static_assert(sizeof(Steering) == 388);

// Subject L, R or C. Pinhole intrinsics and OpenCV k1, k2, p1, p2, k3.
struct Camera {
  static constexpr Kind KIND = Kind::Camera;
  static constexpr uint8_t SCHEMA = 1;
  float width, height;
  float fx, fy, cx, cy;
  float distortion[5];
};
static_assert(sizeof(Camera) == 44);

// Subject Rig. Zoom override 0 means none. Reserved is written 0.
struct Rig {
  static constexpr Kind KIND = Kind::Rig;
  static constexpr uint8_t SCHEMA = 1;
  float baseline_mm;
  float zoom_override;
  float settle_us;
  float reserved;
  float trigger_delay_us;
  float response_delay_us;
  float ring_lead_us;
};
static_assert(sizeof(Rig) == 28);

// Records named by a Binding, one per slot. An all-zero ID leaves the slot
// out of the calibration.
enum class Slot : uint8_t {
  MirrorL,
  MirrorR,
  SteeringL,
  SteeringR,
  CameraL,
  CameraR,
  CameraC,
  Rig,
  COUNT,
};

// Subject Rig. Serials and the reassigned bits (1 << role) are indexed by
// Subject L, R, C.
struct Binding {
  static constexpr Kind KIND = Kind::Binding;
  static constexpr uint8_t SCHEMA = 1;
  uint32_t serials[ROLES];
  uint32_t revision;
  uint8_t reassigned;
  uint8_t reserved[3];
  uint8_t records[size_t(Slot::COUNT)][ID_BYTES];
};
static_assert(sizeof(Binding) == 148);

#pragma pack(pop)

static_assert(sizeof(Header) + sizeof(Steering) <=
              Protocol::Limits::STORE_RECORD_BYTES);
static_assert(sizeof(Header) + sizeof(Binding) <=
              Protocol::Limits::STORE_RECORD_BYTES);

constexpr Slot slot(Kind kind, Subject subject) {
  switch (kind) {
  case Kind::Mirror:
    return subject == Subject::L   ? Slot::MirrorL
           : subject == Subject::R ? Slot::MirrorR
                                   : Slot::COUNT;
  case Kind::Steering:
    return subject == Subject::L   ? Slot::SteeringL
           : subject == Subject::R ? Slot::SteeringR
                                   : Slot::COUNT;
  case Kind::Camera:
    return subject == Subject::L   ? Slot::CameraL
           : subject == Subject::R ? Slot::CameraR
           : subject == Subject::C ? Slot::CameraC
                                   : Slot::COUNT;
  case Kind::Rig: return subject == Subject::Rig ? Slot::Rig : Slot::COUNT;
  default: return Slot::COUNT;
  }
}

// CRC-32/ISO-HDLC (zlib): reflected 0xEDB88320, init and final XOR all ones.
// Feed `state` from crc32Begin() and finish with crc32End().
constexpr uint32_t crc32Begin() { return 0xFFFFFFFFu; }
constexpr uint32_t crc32End(uint32_t state) { return ~state; }
inline uint32_t crc32Update(uint32_t state, const void *data, size_t size) {
  const auto *bytes = static_cast<const uint8_t *>(data);
  for (size_t i = 0; i < size; ++i) {
    state ^= bytes[i];
    for (int bit = 0; bit < 8; ++bit)
      state = (state >> 1) ^ (0xEDB88320u & (0u - (state & 1u)));
  }
  return state;
}
inline uint32_t crc32(const void *data, size_t size) {
  return crc32End(crc32Update(crc32Begin(), data, size));
}

inline uint32_t checksum(const Header &header, const void *payload) {
  uint32_t state =
      crc32Update(crc32Begin(), &header, offsetof(Header, crc32));
  return crc32End(crc32Update(state, payload, header.length));
}

// Bounds and CRC only; a record of an unknown kind or schema can be valid.
inline bool valid(const Header &header, const void *payload, size_t size) {
  return header.kind != uint16_t(Kind::None) &&
         header.subject <= uint8_t(Subject::Rig) && header.length == size &&
         sizeof(Header) + size <= Protocol::Limits::STORE_RECORD_BYTES &&
         checksum(header, payload) == header.crc32;
}

inline bool plausible(const Bounded &b, bool positive) {
  return std::isfinite(b.value) && std::isfinite(b.min) && std::isfinite(b.max) &&
         b.min <= b.value && b.value <= b.max && (!positive || b.min > 0);
}

// Values a model can use: finite, ordered bounds, positive rates.
inline bool plausible(const Mirror &m) {
  const MirrorAxis *axes[] = {&m.x, &m.y};
  for (const MirrorAxis *a : axes)
    if (!plausible(a->resonance_hz, true) || !plausible(a->q, true) ||
        !plausible(a->gain_rad_per_volt, true) ||
        !plausible(a->delay_us, false) || a->delay_us.min < 0 ||
        !std::isfinite(a->tilt_limit_rad) || !(a->tilt_limit_rad > 0))
      return false;
  const MirrorFilter &f = m.filter;
  if (f.model > uint8_t(FilterModel::Bessel5)) return false;
  if (f.model == uint8_t(FilterModel::Bessel5) &&
      !(std::isfinite(f.corner_per_setting) && f.corner_per_setting > 0))
    return false;
  return std::isfinite(m.voltage_limit) && m.voltage_limit > 0 &&
         m.voltage_limit + f.headroom_volts <= Protocol::Limits::DAC_FULL_SCALE_VOLTS &&
         std::isfinite(m.slew_volts_per_ms) && m.slew_volts_per_ms > 0;
}

// The headroom of `m` above a range of `range_d`, d, within the rails at
// `bias`.
inline int16_t headroomD(const Mirror &m, int16_t range_d, uint16_t bias) {
  const float wanted = m.filter.headroom_volts * Protocol::Limits::D_PER_VOLT;
  const float rails = float(Protocol::Limits::railD(bias) - range_d);
  return int16_t(std::fmax(0.0f, std::fmin(wanted, rails)));
}

template <typename T> constexpr bool is(const Header &header) {
  return header.kind == uint16_t(T::KIND) && header.schema == T::SCHEMA &&
         header.length == sizeof(T);
}

// Fills kind, schema, length and crc32; the caller sets subject, id and
// camera_serial first.
template <typename T> void seal(Header &header, const T &payload) {
  header.kind = uint16_t(T::KIND);
  header.schema = T::SCHEMA;
  header.length = sizeof(T);
  header.crc32 = checksum(header, &payload);
}

} // namespace Calibration
