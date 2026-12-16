// Exercise actual Streams::drive against a blocking DAC seam. An exposure
// snapshot during apply must see the previous physical pair until completion.
#include "../firmware/include/Global.h"
#include "../firmware/include/MEMS.h"
#include "../firmware/include/Streams.h"
#include <Arduino.h>
#include <cassert>
#include <iostream>

uint32_t micros() { return 0; }
void noInterrupts() {}
void interrupts() {}
HostSerial Serial;
size_t HostSerial::write(const uint8_t *, size_t n) { return n; }
namespace COBS {
RX rx;
TX tx;
} // namespace COBS
namespace Global {
Time<micros, uint64_t> time;
bool system_enabled = true;
Packet::Config::Log::Level log_level = Packet::Config::Log::OFF;
uint16_t bias_voltage = 30000;
} // namespace Global
char log_buffer[COBS::MaxPacketSize];
namespace {
using Packet::Command::MirrorPosition;
MirrorPosition physicalLeft{{30000, 30000, 30000, 30000}},
    physicalRight = physicalLeft;
MirrorPosition staged[2];
unsigned commits = 0;
bool same(const MirrorPosition &a, const MirrorPosition &b) {
  return std::memcmp(&a, &b, sizeof(a)) == 0;
}
} // namespace
namespace MEMS {
void set(Device device, const MirrorPosition &p) {
  if (device & LEFT)
    staged[0] = p;
  if (device & RIGHT)
    staged[1] = p;
}
void apply(AppliedHook applied, void *context) {
  MirrorPosition l, r;
  Streams::snapshot(l, r); // ISR arriving before physical final APPLY
  assert(same(l, physicalLeft) && same(r, physicalRight));
  physicalLeft = staged[0];
  physicalRight = staged[1];
  ++commits;
  if (applied)
    applied(context);
}
} // namespace MEMS
#include "../firmware/src/Streams.cpp"

int main() {
  using namespace Streams;
  claim();
  const MirrorPosition l{{1000, 2000, 3000, 4000}}, r{{5000, 6000, 7000, 8000}};
  drive(l, r);
  MirrorPosition actualLeft, actualRight;
  snapshot(actualLeft, actualRight);
  assert(same(actualLeft, l) && same(actualRight, r) && commits == 1);
  drive(l, r);
  assert(commits == 1); // unchanged pair is coalesced
  touch();
  tick();
  assert(commits == 1); // running refresh waits for paired drive
  drive(l, r);
  assert(commits == 2);
  release();
  snapshot(actualLeft, actualRight);
  assert(same(actualLeft, l) && same(actualRight, r));
  claim();
  release();
  touch();
  tick();
  assert(commits == 3); // STOP before first drive
  std::cout << "paired commit applied-state publication/refresh/hold: OK\n";
}
