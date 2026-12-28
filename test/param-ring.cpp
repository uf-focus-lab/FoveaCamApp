// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The history of homographies: a time between two samples is interpolated, one
// outside them takes the nearest, and a full ring forgets the oldest.
#include "../core/lib/Aravis/ParamRing.h"
#include <cstdio>

using Arv::ParamRing;

static int failures = 0;
#define EXPECT(cond)                                                           \
  do {                                                                         \
    if (!(cond)) {                                                             \
      std::printf("line %d: %s\n", __LINE__, #cond);                           \
      failures++;                                                              \
    }                                                                          \
  } while (0)

static ParamRing::Params entry(double v) {
  ParamRing::Params p{};
  for (size_t i = 0; i < p.size(); ++i)
    p[i] = v + double(i);
  return p;
}

int main() {
  ParamRing ring(4);
  const auto is = [&](int64_t at, double v) {
    ParamRing::Params out{};
    return ring.lookup(at, out) && out == entry(v);
  };
  ParamRing::Params none{};
  EXPECT(!ring.lookup(0, none));

  const auto push = [&](int64_t at, double v) { ring.push(at, entry(v).data()); };
  push(1000, 10);
  push(2000, 20);
  EXPECT(is(1000, 10) && is(2000, 20));
  EXPECT(is(500, 10) && is(9000, 20));
  EXPECT(is(1500, 15) && is(1250, 12.5));

  push(3000, 30);
  push(4000, 40);
  push(5000, 50);
  EXPECT(ring.size() == 4);
  EXPECT(is(1000, 20) && is(5000, 50) && is(4500, 45));

  // A sample stamped before the newest is taken at the newest's time.
  push(4000, 60);
  EXPECT(is(5000, 60) && is(4500, 45));
  return failures != 0;
}
