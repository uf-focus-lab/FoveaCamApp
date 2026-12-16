#pragma once

#include <Arduino.h>
#include <cstddef>
#include <cstdint>
#include <limits>

// Passive diagnostics, identical in bounded and unbounded RX A/B builds.
// Production compiles these hooks away. Counts refer to paired evaluations and
// physical APPLY commits, not LUT points or independent-eye START callbacks.
namespace TrajectoryTiming {
constexpr unsigned HISTOGRAM_BINS = 16;
struct Distribution {
  uint32_t count = 0, min = UINT32_MAX, max = 0;
  uint64_t sum = 0;
  // Upper bounds in CPU cycles: 2^8 .. 2^22, then infinity.
  uint32_t bins[HISTOGRAM_BINS] = {};
  void add(uint32_t cycles) {
    ++count;
    if (cycles < min) min = cycles;
    if (cycles > max) max = cycles;
    sum += cycles;
    unsigned bin = 0;
    while (bin + 1 < HISTOGRAM_BINS && cycles > (uint32_t(1) << (bin + 8))) ++bin;
    ++bins[bin];
  }
};
struct Snapshot {
  uint32_t cpuHz = 0, window = 0;
  uint32_t evaluations = 0, commits = 0, unchanged = 0;
  uint32_t armedEvaluations = 0, armedCommits = 0, longIntervals = 0;
  uint32_t packets = 0, maxHandlerCycles = 0, txCalls = 0, maxTxCycles = 0;
  uint64_t txBytes = 0;
  uint32_t busBursts = 0, maxPrepareCycles = 0, maxTransferCycles = 0;
  uint64_t prepareCycles = 0, transferCycles = 0;
  Distribution intervals, age;
};
// Pure accumulator shared with deterministic tests. The edge hook only latches
// its cycle stamp; histogram work happens after the synchronous bus returns.
struct Accumulator {
  Snapshot stats;
  uint32_t evaluatedAt = 0, edgeAt = 0, previousEdge = 0, previousWall = 0;
  bool measuring = false, playing = false, edge = false, previous = false;
  explicit Accumulator(uint32_t cpuHz = 0) { stats.cpuHz = cpuHz; }
  void begin(bool isPlaying, uint32_t cycles) {
    measuring = true; playing = isPlaying; evaluatedAt = cycles; edge = false;
    if (playing) ++stats.evaluations;
    else { ++stats.armedEvaluations; previous = false; }
  }
  void applied(uint32_t cycles) { if (measuring) { edgeAt = cycles; edge = true; } }
  void complete(uint32_t wallMicros) {
    if (!measuring) return;
    measuring = false;
    if (!playing) { if (edge) ++stats.armedCommits; return; }
    if (!edge) { ++stats.unchanged; return; }
    ++stats.commits;
    stats.age.add(edgeAt - evaluatedAt); // unsigned DWT wrap, short evaluation
    if (previous) {
      // DWT wraps every ~7.16 s at 600 MHz. Do not silently alias a long
      // constant-position interval into a short spacing sample.
      const uint64_t wallCycles = uint64_t(wallMicros - previousWall) * stats.cpuHz;
      if (wallCycles >= (uint64_t(1) << 32) * 1000000ULL) ++stats.longIntervals;
      else stats.intervals.add(edgeAt - previousEdge);
    }
    previous = true; previousEdge = edgeAt; previousWall = wallMicros;
  }
};

#ifdef FOVEA_TRAJECTORY_TIMING
uint32_t cycles();
void start();
void freeze();
void beginEvaluation(bool playing, uint32_t sampledAt);
void appliedEdge(); // final APPLY IRQ window: DWT latch + bounded RAM only
void endEvaluation();
void packetHandled(uint32_t began);
void busBurst(uint32_t prepared, uint32_t transferred);
size_t write(const uint8_t *bytes, size_t size);
void serviceReport(); // emits at most one bounded LOG while scan/capture idle
const Snapshot &snapshot();
#else
inline uint32_t cycles() { return 0; }
inline void start() {}
inline void freeze() {}
inline void beginEvaluation(bool, uint32_t) {}
inline void appliedEdge() {}
inline void endEvaluation() {}
inline void packetHandled(uint32_t) {}
inline void busBurst(uint32_t, uint32_t) {}
inline size_t write(const uint8_t *bytes, size_t size) { return Serial.write(bytes, size); }
inline void serviceReport() {}
#endif
} // namespace TrajectoryTiming
