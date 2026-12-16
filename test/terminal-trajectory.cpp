// Deterministic real-firmware simulation: exact P-1/P states cannot be tested
// reliably by scheduling a desktop process one microsecond before a boundary.
#include "../firmware/include/Board.h"
#include "../firmware/include/Capture.h"
#include "../firmware/include/Dac.h"
#include "../firmware/include/Trajectory.h"
#include "fw-sim/sim.h"
#include <cassert>
#include <cstring>
#include <fcntl.h>
#include <iostream>
#include <unistd.h>
#include <vector>

namespace {
namespace Cmd = Packet::Command;
using Cmd::MirrorPosition;
constexpr uint32_t P = 101;
constexpr uint64_t EPOCH =
    (1ULL << 32) - 50; // the first cycle crosses micros() wrap
struct Trigger {
  uint64_t at;
  MirrorPosition left, right;
};
std::vector<Trigger> triggers;
int responseRead = -1;
MirrorPosition pos(uint16_t n) { return {{n, uint16_t(65535 - n), n, uint16_t(65535 - n)}}; }
MirrorPosition leftPose(), rightPose();
void step(uint64_t t) {
  Sim::setManualClock(t);
  Global::time.update();
  Dac::tick();
  Trajectory::tick();
  Capture::tick();
}
void strobe(uint64_t t, bool exposing) {
  step(t);
  const auto pin = Board::camera[1].strobe.number;
  Sim::setInputPin(pin, exposing ? Board::STROBE_ACTIVE_LEVEL
                                 : !Board::STROBE_ACTIVE_LEVEL);
  Sim::fireIsr(pin);
  Capture::tick();
}
MirrorPosition leftPose() {
  MirrorPosition l, r;
  Dac::committed(l, r);
  return l;
}
MirrorPosition rightPose() {
  MirrorPosition l, r;
  Dac::committed(l, r);
  return r;
}
std::vector<Cmd::TrajectoryFrame> pushes() {
  COBS::RX rx;
  std::vector<Cmd::TrajectoryFrame> out;
  uint8_t buf[512];
  ssize_t n;
  while ((n = read(responseRead, buf, sizeof(buf))) > 0)
    for (ssize_t i = 0; i < n; ++i)
      if (rx.recv(buf[i])) {
        Protocol::RawPacket packet(rx.get());
        assert(packet.validate() ==
               Protocol::header(Protocol::SYN, Protocol::CMD_TRAJECTORY));
        assert(packet.dataSize() == sizeof(Cmd::TrajectoryFrame));
        Cmd::TrajectoryFrame frame;
        std::memcpy(&frame, packet.data(), sizeof(frame));
        out.push_back(frame);
      }
  return out;
}
void upload(uint8_t id, const std::vector<Cmd::TrajectorySample> &samples,
            uint8_t flags) {
  assert(!Trajectory::begin(id, samples.size(), P, flags));
  assert(!Trajectory::data(id, 0, samples.size(),
                           reinterpret_cast<const uint8_t *>(samples.data())));
}
std::vector<Cmd::TrajectorySample> ramp(uint16_t first, uint16_t last) {
  return {{0, pos(first), pos(0)}, {P, pos(last), pos(0)}};
}
} // namespace
namespace Sim {
void onDacWord(uint8_t, const uint8_t *, size_t) {}
void onPinWrite(unsigned pin, uint8_t value) {
  if (pin == Board::camera[1].trigger.number && value == HIGH) {
    MirrorPosition l, r;
    Dac::committed(l, r);
    triggers.push_back({Global::time.now(), l, r});
  }
}
} // namespace Sim
int main() {
  namespace T = Trajectory;
  Global::log_level = Packet::Config::Log::OFF;
  Global::system_enabled = true;
  Global::bias_voltage = 32768;
  Sim::setManualClock(EPOCH - 10);
  Global::time.reset(EPOCH - 10);
  Board::init();
  Capture::init();
  int pipeEnds[2];
  assert(pipe(pipeEnds) == 0);
  responseRead = pipeEnds[0];
  Sim::serialFd = pipeEnds[1];
  fcntl(responseRead, F_SETFL, O_NONBLOCK);
  // Invalid endpoints are rejected at COMMIT using the unchanged DATA format.
  upload(0, {{P, pos(1), pos(0)}}, Cmd::Trajectory::LEFT_ONLY);
  assert(T::commit(0));
  upload(0, {{1, pos(1), pos(0)}, {P, pos(2), pos(0)}},
         Cmd::Trajectory::LEFT_ONLY);
  assert(T::commit(0));
  upload(0, {{0, pos(1), pos(0)}, {P, pos(2), pos(0)}, {P + 1, pos(3), pos(0)}},
         Cmd::Trajectory::LEFT_ONLY);
  assert(T::commit(0));
  // The ordinary legacy wrap remains: phase P-1 approaches sample zero.
  upload(0, {{0, pos(1000), pos(0)}, {50, pos(30000), pos(0)}},
         Cmd::Trajectory::LEFT_ONLY);
  assert(!T::commit(0));
  assert(!T::start(0, EPOCH, 0));
  step(EPOCH + P - 1);
  assert(leftPose().ch[0] < 2000);
  assert(!T::stop(0));
  assert(!T::remove(0));
  // Restart a fresh clock domain and use the one-sided P endpoint.
  Sim::setManualClock(EPOCH - 10);
  Global::time.reset(EPOCH - 10);
  upload(0, ramp(1000, 60000), Cmd::Trajectory::LEFT_ONLY);
  assert(!T::mark(0, 0, P - 1, Cmd::CAM_L, 3));
  assert(!T::commit(0));
  assert(!T::begin(1, 2, 137, Cmd::Trajectory::RIGHT_ONLY, true));
  const MirrorPosition right[] = {pos(2000), pos(4000)};
  assert(!T::data(1, 0, 2, reinterpret_cast<const uint8_t *>(right), true));
  assert(!T::commit(1));
  assert(!T::start(0, EPOCH, 0));
  assert(!T::start(1, EPOCH, 0));
  step(EPOCH - 1);
  assert(leftPose().ch[0] == 1000 && rightPose().ch[0] == 2000);
  step(EPOCH + P - 1);
  assert(leftPose().ch[0] == 59416); // nearest(1000+59000*100/101)
  assert(triggers.size() == 1 && triggers[0].at == EPOCH + 100 &&
         triggers[0].left.ch[0] == 59416);
  strobe(EPOCH + 100, true);
  step(EPOCH + P);
  assert(leftPose().ch[0] == 1000);
  assert(rightPose().ch[0] > 3000 &&
         rightPose().ch[0] < 3100); // independent right phase
  // A second table cannot replace an active eye, even at the same
  // period and epoch. The original marker completes across the seam.
  upload(2, ramp(9000, 50000), Cmd::Trajectory::LEFT_ONLY);
  assert(!T::mark(2, 0, P - 1, Cmd::CAM_L, 3));
  assert(!T::commit(2));
  const auto refused = T::start(2, EPOCH, 0);
  assert(refused && refused->code == Protocol::RejectCode::Owned);
  step(EPOCH + P + 1);
  assert(leftPose().ch[0] == 1584);
  strobe(EPOCH + P + 2, false);
  const auto old = pushes();
  assert(old.size() == 1 && old[0].id == 0 && old[0].cycle == 0 &&
         old[0].marker == 0 && old[0].status == Cmd::TrajectoryFrame::OK);
  assert(old[0].result.t_trigger == EPOCH + 100 &&
         old[0].result.t_exposure == EPOCH + 100);
  assert(triggers.size() == 1);
  assert(!T::stop(0));
  assert(!T::start(2, EPOCH + 2 * P, 0));
  step(EPOCH + 2 * P);
  assert(leftPose().ch[0] == 9000);
  strobe(EPOCH + 3 * P - 1, true);
  assert(leftPose().ch[0] == 49594 && triggers.size() == 2);
  strobe(EPOCH + 3 * P + 2, false);
  const auto next = pushes();
  assert(next.size() == 1 && next[0].id == 2 && next[0].cycle == 0 &&
         next[0].marker == 0 && next[0].status == Cmd::TrajectoryFrame::OK);
  assert(next[0].result.t_trigger == EPOCH + 3 * P - 1);
  assert(!T::stop(2));
  const auto held = leftPose();
  step(EPOCH + 4 * P);
  assert(leftPose().ch[0] == held.ch[0]);
  assert(T::running());
  assert(!T::stop(1));
  close(responseRead);
  close(pipeEnds[1]);
  std::cout << "terminal trajectory P-1/P, micros wrap, paired markers, "
               "cross-reset capture and explicit restart: OK\n";
}
