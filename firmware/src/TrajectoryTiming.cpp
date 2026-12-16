#include "TrajectoryTiming.h"
#ifdef FOVEA_TRAJECTORY_TIMING
#include "Capture.h"
#include "Global.h"
#include "SerialService.h"
#include "Trajectory.h"
#include <core_pins.h>

namespace TrajectoryTiming {
namespace {
Accumulator current;
Snapshot frozen;
bool recording = false, pending = false;
uint8_t reportLine = 0;
uint32_t reportsDropped = 0, nextWindow = 0;
void distribution(const char *name, const Distribution &d, unsigned part) {
  if (part == 0) {
    INFO("TT1 w=%lu dist=%s n=%lu min=%lu max=%lu sum=%llu unit=cycles", (unsigned long)frozen.window, name,
         (unsigned long)d.count, (unsigned long)(d.count ? d.min : 0),
         (unsigned long)d.max, (unsigned long long)d.sum);
  } else {
    const unsigned b = part == 1 ? 0 : 8;
    INFO("TT1 w=%lu hist=%s first=%u bins=%lu,%lu,%lu,%lu,%lu,%lu,%lu,%lu", (unsigned long)frozen.window, name, b,
         (unsigned long)d.bins[b], (unsigned long)d.bins[b+1],
         (unsigned long)d.bins[b+2], (unsigned long)d.bins[b+3],
         (unsigned long)d.bins[b+4], (unsigned long)d.bins[b+5],
         (unsigned long)d.bins[b+6], (unsigned long)d.bins[b+7]);
  }
}
} // namespace
uint32_t cycles() { return ARM_DWT_CYCCNT; }
void start() {
  if (recording) return; // independent eye joins and hot swaps keep the window
  current = Accumulator(F_CPU_ACTUAL); current.stats.window = ++nextWindow; recording = true;
}
void freeze() {
  if (!recording) return;
  recording = false; current.measuring = false;
  if (pending) ++reportsDropped;
  frozen = current.stats; pending = true; reportLine = 0;
}
void beginEvaluation(bool playing, uint32_t sampledAt) { if (recording) current.begin(playing, sampledAt); }
void appliedEdge() {
  if (current.measuring) { current.edgeAt = ARM_DWT_CYCCNT; current.edge = true; }
}
void endEvaluation() { if (recording) current.complete(micros()); }
void packetHandled(uint32_t began) {
  if (!recording) return;
  const uint32_t duration = cycles() - began;
  ++current.stats.packets;
  if (duration > current.stats.maxHandlerCycles) current.stats.maxHandlerCycles = duration;
}
void busBurst(uint32_t prepared, uint32_t transferred) {
  if (!recording || !current.measuring || !current.playing) return;
  auto &s = current.stats;
  ++s.busBursts; s.prepareCycles += prepared; s.transferCycles += transferred;
  if (prepared > s.maxPrepareCycles) s.maxPrepareCycles = prepared;
  if (transferred > s.maxTransferCycles) s.maxTransferCycles = transferred;
}
size_t write(const uint8_t *bytes, size_t size) {
  if (!recording) return Serial.write(bytes, size);
  const uint32_t began = cycles();
  const auto written = Serial.write(bytes, size);
  const uint32_t duration = cycles() - began;
  ++current.stats.txCalls; current.stats.txBytes += written;
  if (duration > current.stats.maxTxCycles) current.stats.maxTxCycles = duration;
  return written;
}
const Snapshot &snapshot() { return current.stats; }
void serviceReport() {
  if (!pending || Trajectory::running() || !Capture::idle() || Global::log_level < Packet::Config::Log::INFO) return;
  // INFO is an existing bounded COBS LOG packet. Diagnostics do no periodic
  // logging; a report drains only after both lanes and all captures are idle.
  if (reportLine == 0) {
    INFO("TT1 w=%lu cfg hz=%lu rx=%s scope=active_reads bytes=%u packets=%u hist=pow2cycles8..22,inf dropped=%lu",
         (unsigned long)frozen.window, (unsigned long)frozen.cpuHz, SerialService::BOUNDED ? "bounded" : "unbounded",
         SerialService::BOUNDED ? unsigned(SerialService::RX_BYTES_PER_PASS) : 0,
         SerialService::BOUNDED ? 1 : 0, (unsigned long)reportsDropped);
  } else if (reportLine == 1) {
    INFO("TT1 w=%lu count eval=%lu commit=%lu noop=%lu armed_eval=%lu armed_commit=%lu long_gap=%lu",
         (unsigned long)frozen.window, (unsigned long)frozen.evaluations, (unsigned long)frozen.commits,
         (unsigned long)frozen.unchanged, (unsigned long)frozen.armedEvaluations,
         (unsigned long)frozen.armedCommits, (unsigned long)frozen.longIntervals);
  } else if (reportLine == 2) {
    INFO("TT1 w=%lu io packets=%lu handler_max=%lu tx_calls=%lu tx_bytes=%llu tx_max=%lu unit=cycles",
         (unsigned long)frozen.window, (unsigned long)frozen.packets, (unsigned long)frozen.maxHandlerCycles,
         (unsigned long)frozen.txCalls, (unsigned long long)frozen.txBytes,
         (unsigned long)frozen.maxTxCycles);
  } else if (reportLine == 3) {
    INFO("TT1 w=%lu bus n=%lu prep_sum=%llu prep_max=%lu postencode_sum=%llu postencode_max=%lu unit=cycles",
         (unsigned long)frozen.window, (unsigned long)frozen.busBursts, (unsigned long long)frozen.prepareCycles,
         (unsigned long)frozen.maxPrepareCycles, (unsigned long long)frozen.transferCycles,
         (unsigned long)frozen.maxTransferCycles);
  } else if (reportLine < 7) distribution("apply_interval", frozen.intervals, reportLine - 4);
  else distribution("sample_to_apply", frozen.age, reportLine - 7);
  if (++reportLine == 10) pending = false;
}
} // namespace TrajectoryTiming
#endif
