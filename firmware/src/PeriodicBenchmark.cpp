// Build-only standalone DWT harness. This sketch never initializes board pins,
// enables MEMS, or sends DAC words. Do not substitute its numbers for capture-
// loaded scheduler/transport measurements on the actual rig.
#ifdef FOVEA_PERIODIC_BENCHMARK
#include "MEMS-SPI.h"
#include "PeriodicDeadline.h"
#include "UniformTrajectory.h"
#include <Arduino.h>
#include <algorithm>
#include <cmath>

namespace {
using Packet::Command::MirrorPosition;
constexpr uint32_t PERIOD = 100003;
constexpr uint16_t POINTS = 2048, RUNS = 2048;
constexpr float TAU = 6.2831853071795864769f;
DMAMEM MirrorPosition table[POINTS];
float ax[32], bx[32], ay[32], by[32];
uint32_t timings[RUNS];
volatile uint32_t observable = 0;
// Mutable like the uploaded table metadata: avoid constant-divisor folding.
UniformTrajectory::Grid grid(PERIOD, POINTS);
volatile uint32_t runtimePeriod = PERIOD;
struct XY {
  float x, y;
};
// Harmonic recurrence re-seeded at each absolute phase; no accumulated phase
// or callback-count state. This is a candidate evaluator, not deployed code.
__attribute__((noinline)) XY recurrence(uint32_t phase, unsigned harmonics) {
  const float angle = TAU * (float(phase) / runtimePeriod);
  const float c = cosf(angle), s = sinf(angle);
  float ch = c, sh = s, x = 0, y = 0;
  for (unsigned h = 0; h < harmonics; ++h) {
    x += ax[h] * ch + bx[h] * sh;
    y += ay[h] * ch + by[h] * sh;
    const float next = ch * c - sh * s;
    sh = sh * c + ch * s;
    ch = next;
  }
  return {x, y};
}
uint16_t quantize(float voltage) {
  voltage = std::max(0.f, std::min(200.f, voltage));
  return uint16_t(65535.f * voltage /
                  200.f); // controller-codec volt2dac truncation
}
// Explicit benchmark affine composition, voltage split, clamp and quantize.
// User calibration remains host-only; no nonlinear calibration is implied.
MirrorPosition compose(XY p) {
  const float x =
      std::max(-85.f, std::min(85.f, (1.1f * p.x + .03f * p.y + .2f) / 2));
  const float y =
      std::max(-85.f, std::min(85.f, (-.02f * p.x + .9f * p.y - .1f) / 2));
  return {
      {quantize(90 + x), quantize(90 - x), quantize(90 + y), quantize(90 - y)}};
}
__attribute__((noinline)) MirrorPosition lookup(uint32_t phase) {
  const auto s = UniformTrajectory::segment(grid, phase);
  return UniformTrajectory::interpolate(table[s.a], table[s.b], s.fraction);
}
__attribute__((noinline)) uint32_t encode(const MirrorPosition &p) {
  uint32_t words[4];
  for (unsigned c = 0; c < 4; ++c)
    words[c] = MEMS::SPI::Word(c == 3 ? MEMS::SPI::CMD::APPLY_IREG
                                      : MEMS::SPI::CMD::WRITE_IREG,
                               MEMS::SPI::CH::ch[c], p.ch[c])
                   .frame();
  // Force all encoded words to exist; no bus/transmit call in this sketch.
  asm volatile("" : : "m"(words) : "memory");
  return words[0] ^ words[1] ^ words[2] ^ words[3];
}
void measure(unsigned harmonics, bool pipeline, bool mask) {
  // Warm code and RAM2 cache using the same absolute phase distribution.
  for (unsigned i = 0; i < POINTS; ++i) {
    const uint32_t phase = grid.offset(i);
    const MirrorPosition p =
        harmonics ? compose(recurrence(phase, harmonics)) : lookup(phase);
    observable = encode(p);
  }
  for (unsigned i = 0; i < RUNS; ++i) {
    const uint32_t phase = uint64_t(i) * 7919 % PERIOD;
    uint32_t primask;
    asm volatile("mrs %0, primask" : "=r"(primask));
    if (mask)
      __disable_irq();
    asm volatile("dsb\n isb" ::: "memory");
    const uint32_t start = ARM_DWT_CYCCNT;
    if (harmonics) {
      const auto p = recurrence(phase, harmonics);
      observable =
          pipeline ? encode(compose(p)) : uint32_t((p.x + p.y + 1000) * 1000);
    } else {
      const auto p = lookup(phase);
      observable = pipeline ? encode(p)
                            : uint32_t(p.ch[0]) + p.ch[1] + p.ch[2] + p.ch[3];
    }
    asm volatile("dsb\n isb" ::: "memory");
    timings[i] = ARM_DWT_CYCCNT - start;
    if (mask && !primask)
      __enable_irq();
  }
  std::sort(timings, timings + RUNS);
  Serial.printf(
      "%s,H=%u,%s,irq=%s,n=%u,min=%lu,median=%lu,p95=%lu,max=%lu cycles\n",
      harmonics ? "recurrence" : "compact-LUT", harmonics,
      pipeline ? "compose-encode" : "evaluate", mask ? "masked" : "enabled",
      RUNS, (unsigned long)timings[0], (unsigned long)timings[RUNS / 2],
      (unsigned long)timings[RUNS * 95 / 100],
      (unsigned long)timings[RUNS - 1]);
}
} // namespace
void setup() {
  Serial.begin(115200);
  while (!Serial && millis() < 5000) {
  }
  grid = UniformTrajectory::Grid(runtimePeriod, POINTS);
  ARM_DEMCR |= ARM_DEMCR_TRCENA;
  ARM_DWT_CTRL |= ARM_DWT_CTRL_CYCCNTENA;
  for (unsigned h = 0; h < 32; ++h) {
    const float amplitude = 5.f / ((h + 1) * (h + 1));
    ax[h] = amplitude;
    bx[h] = amplitude * .7f;
    ay[h] = amplitude * .3f;
    by[h] = amplitude * .9f;
  }
  for (unsigned i = 0; i < POINTS; ++i)
    table[i] = compose(recurrence(grid.offset(i), 32));
  Serial.printf("Fovea periodic "
                "bench,F_CPU=%lu,F_CPU_ACTUAL=%lu,P=%lu,N=%u,compiler=%s\n",
                (unsigned long)F_CPU, (unsigned long)F_CPU_ACTUAL,
                (unsigned long)PERIOD, POINTS, __VERSION__);
  const auto deadline = PeriodicDeadline::window(
      grid, 123456789ULL, 123456789ULL + PERIOD * 10ULL + 7919);
  Serial.printf("absolute grid helper: cycle=%llu index=%u due=%llu next=%llu "
                "(diagnostic only; no timer armed)\n",
                (unsigned long long)deadline.due.cycle, deadline.due.index,
                (unsigned long long)deadline.due.at,
                (unsigned long long)deadline.next.at);
  Serial.println(
      "warmed RAM2/cache; includes timer/barriers/checksum overhead; no SPI, "
      "camera, nonlinear calibration, or capture load");
  for (bool mask : {true, false})
    for (bool pipeline : {false, true})
      for (unsigned harmonics : {0u, 8u, 16u, 32u})
        measure(harmonics, pipeline, mask);
}
void loop() {}
#endif
