// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The recorder's exposure join writes exposure-join.golden to the byte, which
// app/lib/exposure-record.ts wrote from the same exposures and frames: named,
// unnamed and skipped visits, a lost strobe, a lost frame, a counter that slips
// and an exposure that never met a frame.
#include "ExposureJoin.h"

#include <cstdio>
#include <fstream>
#include <limits>
#include <sstream>

using namespace Motion;
using Record::ExposureJoin;
using Protocol::Status;

static int failures = 0;
#define EXPECT(cond)                                                           \
  do {                                                                         \
    if (!(cond)) {                                                             \
      std::printf("line %d: %s\n", __LINE__, #cond);                           \
      failures++;                                                              \
    }                                                                          \
  } while (0)

constexpr int64_t START_NS = 1'000'000'000'000, EVERY_NS = 10'000'000;
constexpr uint64_t START_US = 5'000'000;

static EyeExposure strobed(int i) {
  EyeExposure e;
  e.present = true;
  e.pulseUs = 2000;
  e.riseUs = START_US + uint64_t(i) * 10'000 + 400;
  e.fallUs = e.riseUs + 2000;
  e.riseNs = START_NS + i * EVERY_NS + 400'000;
  e.fallNs = e.riseNs + 2'000'000;
  return e;
}

static ExposureRecord exposure(int i, uint8_t cameras) {
  ExposureRecord r;
  r.id = uint32_t(40 + i);
  r.cameras = cameras;
  r.triggerUs = START_US + uint64_t(i) * 10'000;
  r.triggerNs = START_NS + i * EVERY_NS;
  r.releaseNs = r.triggerNs + 2'500'000;
  r.pulseUs = 2000;
  r.calibrationId = i < 2 ? "cal-a" : "cal-b";
  for (int eye = 0; eye < 2; eye++)
    if (cameras & (eye ? CAMERA_R : CAMERA_L))
      r.eyes[eye] = strobed(i);
  return r;
}

static ExposureRecord visit(ExposureRecord r, uint32_t id) {
  r.origin = ExposureRecord::Origin::Visit;
  r.visitId = id;
  return r;
}

static std::vector<ExposureRecord> exposures() {
  constexpr uint8_t BOTH = CAMERA_L | CAMERA_R;
  std::vector<ExposureRecord> all;
  ExposureRecord r = visit(exposure(0, BOTH), 11);
  r.eyes[0].segments = {{7, START_US - 500, {100, -200}, {1000, 110, -210, 120, -220, 130, -230}},
                        {8, START_US + 500, {130, -230}, {2500, 140, -240, 150, -250, 160, -260}}};
  r.eyes[0].intended = true;
  r.eyes[0].intendedAngle = {0.0125, -1.5e-7};
  r.eyes[0].intendedVolts = {-12.34567890123, 1.0 / 3};
  r.eyes[0].trackUpdates = {5, 6};
  all.push_back(r);

  r = visit(exposure(1, CAMERA_L), 12);
  r.status = Status::Timeout;
  r.eyes[0].riseNs = r.eyes[0].fallNs = 0;
  all.push_back(r);

  r = exposure(2, BOTH);
  r.profile = Profile::Lifted;
  all.push_back(r);

  r = visit(exposure(3, BOTH), 13);
  r.skipped = true;
  r.triggerNs = r.releaseNs = 0;
  r.eyes[0] = r.eyes[1] = {};
  all.push_back(r);

  r = exposure(4, BOTH);
  r.strobe = ExposureRecord::Strobe::Late;
  all.push_back(r);

  r = exposure(5, BOTH);
  r.offPath = true;
  all.push_back(r);

  r = exposure(6, BOTH);
  r.unrecorded = true;
  r.triggerNs = r.releaseNs = 0;
  r.eyes[1].segments = {{9, START_US + 60'000, {1, 2}, {500, 3, 4, 5, 6, 7, 8}}};
  all.push_back(r);

  all.push_back(exposure(7, BOTH));
  return all;
}

static std::string joined() {
  std::string out;
  std::vector<std::string> calibrations;
  ExposureJoin join({true, true}, true,
                    {.post = [&](std::string json) { out += json + "\n"; },
                     .calibration = [&](const std::string &id) { calibrations.push_back(id); },
                     .slip = [&](std::string detail) { out += detail + "\n"; }});
  join.nameVisit(11, "ring \"one\"\n");
  join.nameVisit(12, "B\u00e9\u0001");
  const auto all = exposures();
  for (int i = 0; i < int(all.size()); i++) {
    const int64_t now = START_NS + (i + 1) * EVERY_NS, tNs = START_NS + i * EVERY_NS + 1'400'000;
    join.addExposure(std::make_shared<ExposureRecord>(all[size_t(i)]), now);
    if (i == 3 || i == 7)
      continue;
    const uint32_t made = uint32_t(i - (i > 3));
    if (i != 5)
      join.addFrame(0, {100 + made - (i > 5), tNs + 3'000'000, tNs}, now);
    if (i != 1 && i != 4)
      join.addFrame(1, {7 + made - (i > 1), tNs + 3'500'000, tNs}, now);
  }
  join.flush(START_NS + 2'000'000'000, true);
  EXPECT((calibrations == std::vector<std::string>{"cal-a", "cal-b"}));
  return out;
}

int main(int argc, char **argv) {
  constexpr double MOST = std::numeric_limits<double>::max();
  const std::pair<double, const char *> numbers[] = {
      {0, "0"}, {-0.0, "0"}, {1, "1"}, {-1.5, "-1.5"}, {0.1, "0.1"}, {100, "100"}, {1e-6, "0.000001"},
      {1e-7, "1e-7"}, {1.5e-7, "1.5e-7"}, {0.000001234, "0.000001234"}, {1.0 / 3, "0.3333333333333333"},
      {123456789012345680000.0, "123456789012345680000"}, {1e20, "100000000000000000000"}, {1e21, "1e+21"},
      {1.25e21, "1.25e+21"}, {5e-324, "5e-324"}, {MOST, "1.7976931348623157e+308"}, {NAN, "null"}, {INFINITY, "null"}};
  for (const auto &[value, text] : numbers)
    EXPECT(Record::jsonNumber(value) == text);

  const std::string text = joined();
  std::ifstream file(argc > 1 ? argv[1] : "exposure-join.golden", std::ios::binary);
  std::stringstream golden;
  golden << file.rdbuf();
  if (text != golden.str()) {
    std::printf("The join wrote:\n%s", text.c_str());
    failures++;
  }
  return failures != 0;
}
