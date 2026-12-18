// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Writes calibration-records.json: struct sizes and offsets from
// lib/Protocol/Calibration.h and one sealed record of every kind.
// From the repository root:
//   /usr/bin/clang++ -std=c++20 -I lib app/test/fixtures/calibration-records.cpp \
//     -o /tmp/calibration-records && /tmp/calibration-records \
//     > app/test/fixtures/calibration-records.json

#include <cstdio>
#include <cstring>

#include "Protocol/Calibration.h"

using namespace Calibration;

static void hex(const void *data, size_t size) {
  const auto *bytes = static_cast<const uint8_t *>(data);
  for (size_t i = 0; i < size; ++i) std::printf("%02x", bytes[i]);
}

template <typename T>
static void record(const char *name, Subject subject, uint8_t idSeed, uint32_t serial, const T &payload, bool last = false) {
  Header header{};
  header.subject = uint8_t(subject);
  for (size_t i = 0; i < ID_BYTES; ++i) header.id[i] = uint8_t(idSeed + i);
  header.camera_serial = serial;
  seal(header, payload);
  std::printf("    \"%s\": \"", name);
  hex(&header, sizeof(header));
  hex(&payload, sizeof(payload));
  std::printf("\"%s\n", last ? "" : ",");
}

static Bounded bounded(float v) { return {v, v * 0.5f, v * 1.5f}; }

int main() {
  std::printf("{\n  \"sizes\": {\"Header\": %zu, \"Mirror\": %zu, \"Steering\": %zu, \"Camera\": %zu, \"Rig\": %zu, \"Binding\": %zu},\n",
              sizeof(Header), sizeof(Mirror), sizeof(Steering), sizeof(Camera), sizeof(Rig), sizeof(Binding));
  std::printf("  \"offsets\": {\"Header.crc32\": %zu, \"Header.camera_serial\": %zu, \"Mirror.filter\": %zu, \"Mirror.voltage_limit\": %zu, "
              "\"Steering.drift_x\": %zu, \"Steering.angle_to_homography\": %zu, \"Binding.revision\": %zu, \"Binding.records\": %zu, "
              "\"Rig.ring_lead_us\": %zu},\n",
              offsetof(Header, crc32), offsetof(Header, camera_serial), offsetof(Mirror, filter), offsetof(Mirror, voltage_limit),
              offsetof(Steering, drift_x), offsetof(Steering, angle_to_homography), offsetof(Binding, revision), offsetof(Binding, records),
              offsetof(Rig, ring_lead_us));
  const char check[] = "123456789";
  std::printf("  \"crc32Check\": %u,\n", crc32(check, 9));
  std::printf("  \"records\": {\n");

  Mirror mirror{};
  mirror.x = {bounded(900.f), bounded(4.f), bounded(0.0125f), {20.f, 0.f, 50.f}, 0.1f};
  mirror.y = {bounded(800.f), bounded(3.5f), bounded(0.0115f), {15.f, 0.f, 45.f}, 0.1f};
  mirror.filter = {uint8_t(FilterModel::Bessel5), 0, 120, {120, 0}, 0.6f};
  mirror.voltage_limit = 85.f;
  mirror.slew_volts_per_ms = 40.f;
  record("mirrorL", Subject::L, 0x10, 0, mirror);

  Steering steering{};
  for (size_t i = 0; i < Cubic::TERMS; ++i) {
    steering.angle_to_volts.x[i] = 0.5f * float(i) - 1.f;
    steering.angle_to_volts.y[i] = 0.25f * float(i);
    steering.volts_to_angle.x[i] = -0.125f * float(i);
    steering.volts_to_angle.y[i] = 1.f / float(i + 1);
  }
  steering.drift_x = 0.01f;
  steering.drift_y = -0.02f;
  steering.magnification = 6.5f;
  for (int e = 0; e < 9; ++e)
    for (size_t t = 0; t < HomographyMap::TERMS; ++t) steering.angle_to_homography.h[e][t] = float(e) + 0.1f * float(t);
  record("steeringR", Subject::R, 0x20, 24155467u, steering);

  Camera camera{1440.f, 1080.f, 1200.5f, 1201.25f, 720.f, 540.f, {-0.1f, 0.05f, 0.001f, -0.002f, 0.f}};
  record("cameraC", Subject::C, 0x30, 22011234u, camera);

  Rig rig{200.f, 0.f, 1500.f, -12.5f, 3.f, 1750.f, 0.f};
  record("rig", Subject::Rig, 0x40, 0, rig);

  Binding binding{};
  binding.serials[0] = 24044020u;
  binding.serials[1] = 24155467u;
  binding.serials[2] = 22011234u;
  binding.revision = 7;
  binding.reassigned = 1u << 1;
  for (size_t s = 0; s < size_t(Slot::COUNT); ++s)
    if (s != size_t(Slot::CameraL))
      for (size_t i = 0; i < ID_BYTES; ++i) binding.records[s][i] = uint8_t(0x80 + 16 * s + i);
  record("binding", Subject::Rig, 0x50, 0, binding, true);
  std::printf("  }\n}\n");
}
