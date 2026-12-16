// Exercise actual Dac::drive against a blocking DAC seam. An exposure
// snapshot during apply must see the previous physical pair until completion.
#include "../firmware/include/Global.h"
#include "../firmware/include/MEMS.h"
#include "../firmware/include/Dac.h"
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
bool samePosition(const MirrorPosition &a, const MirrorPosition &b) {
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
  Dac::committed(l, r); // ISR arriving before physical final APPLY
  assert(samePosition(l, physicalLeft) && samePosition(r, physicalRight));
  physicalLeft = staged[0];
  physicalRight = staged[1];
  ++commits;
  if (applied)
    applied(context);
}
} // namespace MEMS
#include "../firmware/src/Dac.cpp"

int main() {
  using namespace Dac;
  claim(Dac::Owner::PERIODIC);
  const MirrorPosition l{{1000, 59000, 3000, 57000}}, r{{5000, 55000, 7000, 53000}};
  drive(l, r);
  MirrorPosition actualLeft, actualRight;
  committed(actualLeft, actualRight);
  assert(samePosition(actualLeft, l) && samePosition(actualRight, r) && commits == 1);
  drive(l, r);
  assert(commits == 1); // unchanged pair is coalesced
  physicalLeft = physicalRight = {{30000, 30000, 30000, 30000}};
  reinit();
  tick();
  assert(commits == 1); // running refresh waits for paired drive
  drive(l, r);
  assert(commits == 2);
  release();
  committed(actualLeft, actualRight);
  assert(samePosition(actualLeft, l) && samePosition(actualRight, r));
  claim(Dac::Owner::PERIODIC);
  release();
  physicalLeft = physicalRight = {{30000, 30000, 30000, 30000}};
  reinit();
  tick();
  assert(commits == 3); // STOP before first drive
  std::cout << "paired commit applied-state publication/refresh/hold: OK\n";
}
