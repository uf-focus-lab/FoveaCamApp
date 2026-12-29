// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The scenarios of core/test/9x-*.ts and 1xx-*.ts named by their numbers, and
// those only a virtual wire can hold still: lost and corrupted replies, a
// stalled host, the output switched off and on.
#include "scenarios.h"

#include "PortPipe.h"

#include <algorithm>
#include <cinttypes>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <set>

namespace Virtual {

using namespace Motion;

static std::string formatted(const char *format, va_list args) {
  char text[1024];
  std::vsnprintf(text, sizeof text, format, args);
  return text;
}

void Report::say(const char *format, ...) {
  va_list args;
  va_start(args, format);
  text += (text.empty() ? "" : " | ") + formatted(format, args);
  va_end(args);
}

void Report::expect(bool ok, const char *format, ...) {
  va_list args;
  va_start(args, format);
  if (!ok)
    failures.push_back(formatted(format, args));
  va_end(args);
}

namespace {

std::string listed(const std::map<std::string, int> &counts) {
  std::string out;
  for (const auto &[name, n] : counts)
    out += (out.empty() ? "" : " ") + name + " " + std::to_string(n);
  return out.empty() ? "none" : out;
}

// ---- 98: tracks at the range's edge -----------------------------------------

void rangeEdge(Rig &rig, Report &report, const TourCase &c, double missPx = 5) {
  constexpr double CAP_V = 98.05, AGE_MED_MS = 60, AGE_P95_MS = 80, LINE_EDGE_PX = 913;
  rig.strobes(12'300);
  rig.stream().setReadout({0, 8640, 8640});
  rig.watchPeak();
  const TourResult r = fly(rig, c);
  report.say("Ok L %d R %d", r.ok[0], r.ok[1]);
  report.say("%s, faults %s", listed(r.statuses).c_str(), listed(r.faults).c_str());
  report.say("age %.1f / %.1f ms, err %.1f px, peak %.2f V, %d shifted", median(r.ageMs),
             quantile(r.ageMs, 0.95), median(r.errPx), r.peakVolts, int(r.shifts));
  report.expect(!r.refused, "refused");
  for (int e = 0; e < 2; e++)
    report.expect(r.okLate[e] >= 4, "eye %d starved", e);
  report.expect(!r.planFaults && !r.faultedProbes, "%d plan faults", r.planFaults);
  report.expect(!r.underruns, "%d underruns", int(r.underruns));
  for (const auto &[name, n] : r.faults)
    report.expect(name.rfind("guardClamped/", 0) && name.rfind("refused/", 0), "guarded: %s %d", name.c_str(), n);
  report.expect(r.peakVolts <= CAP_V, "peak %.2f V", r.peakVolts);
  report.expect(median(r.ageMs) <= AGE_MED_MS && quantile(r.ageMs, 0.95) <= AGE_P95_MS, "samples too old");
  if (c.shape != TourCase::Shape::LineX)
    return;
  double farthest = 0;
  std::vector<double> misses;
  bool inward = false;
  for (const auto &a : r.aims) {
    if (a.eye == 0)
      farthest = std::max(farthest, a.drawnPx);
    if (!a.shiftPx)
      continue;
    inward |= *a.shiftPx <= 0;
    misses.push_back(std::fabs(a.truePx - a.drawnPx - *a.shiftPx));
  }
  report.say("edge %.1f px, %zu shifted records miss by %.1f px", farthest, misses.size(), median(misses));
  report.expect(!misses.empty() && !inward, "shifts missing or inward");
  report.expect(farthest >= LINE_EDGE_PX, "moved too far in: %.1f px", farthest);
  if (c.motion.kind == SegmentMotion::Kind::Sine)
    report.expect(median(misses) <= missPx, "shifted centres miss by %.2f px", median(misses));
}

void addRangeEdge(std::vector<Scenario> &out) {
  using Shape = TourCase::Shape;
  using Kind = SegmentMotion::Kind;
  const double PI = 180 * DEG;
  const struct {
    const char *name;
    Shape shape;
    SegmentMotion motion;
  } cases[] = {
      {"tri250-liney-0", Shape::LineY, {Kind::Triangle, 0}},
      {"tri250-liney-1.6", Shape::LineY, {Kind::Triangle, PI / 2}},
      {"tri250-liney-3.1", Shape::LineY, {Kind::Triangle, PI}},
      {"tri250-point", Shape::Point, {Kind::Triangle, 0}},
      {"sine-linex", Shape::LineX, {Kind::Sine, 2.2}},
      {"tri250-linex", Shape::LineX, {Kind::Triangle, 0}},
      {"sine-ring", Shape::Ring, {Kind::Sine, 2.2}},
      {"tri250-ring", Shape::Ring, {Kind::Triangle, 0}},
  };
  for (const bool imm : {true, false})
    for (const auto &c : cases)
      out.push_back({std::string("98/") + (imm ? "imm-" : "set-") + c.name, {},
                     [c, imm](Rig &rig, Report &report) {
                       rangeEdge(rig, report, {c.shape, imm, c.motion});
                     }});
  // What a slow host's older samples add is the tracking filter's velocity: with
  // the true one it stays within the 5 px.
  for (const auto &[name, imm, missPx] : {std::tuple("imm", true, 8.0), std::tuple("set", false, 5.0)})
    out.push_back({std::string("98/") + name + "-sine-linex-slow-host", {.costs = {.readNs = 60 * US}},
                   [imm = imm, missPx = missPx](Rig &rig, Report &report) {
                     rangeEdge(rig, report, {Shape::LineX, imm, {Kind::Sine, 2.2}}, missPx);
                   }});
}


// ---- what every scenario of repeating windows measures ------------------------

struct Mark {
  size_t exposures, faults;
  Metrics metrics;
};
Mark mark(Rig &rig) { return {rig.exposures.size(), rig.faults.size(), rig.stream().probe()}; }

std::vector<const ExposureRecord *> since(const Rig &rig, size_t from,
                                          const std::function<bool(const ExposureRecord &)> &which) {
  std::vector<const ExposureRecord *> out;
  for (size_t i = from; i < rig.exposures.size(); i++)
    if (which(rig.exposures[i]))
      out.push_back(&rig.exposures[i]);
  std::stable_sort(out.begin(), out.end(), [](const auto *a, const auto *b) {
    return a->plannedOpenUs < b->plannedOpenUs;
  });
  return out;
}

std::map<std::string, int> statuses(const std::vector<const ExposureRecord *> &records) {
  std::map<std::string, int> out;
  for (const auto *r : records)
    out[statusOf(*r)]++;
  return out;
}

double longestGapUs(const std::vector<const ExposureRecord *> &records) {
  double gap = 0;
  for (size_t i = 1; i < records.size(); i++)
    gap = std::max(gap, double(records[i]->plannedOpenUs - records[i - 1]->plannedOpenUs));
  return gap;
}

void expectQuiet(Rig &rig, Report &report, const Mark &from, bool restarts = true) {
  const Metrics now = rig.stream().probe();
  report.expect(now.underruns == from.metrics.underruns, "%d underruns",
                int(now.underruns - from.metrics.underruns));
  if (restarts)
    report.expect(now.restarts == from.metrics.restarts, "%d restarts",
                  int(now.restarts - from.metrics.restarts));
  for (size_t i = from.faults; i < rig.faults.size(); i++) {
    const FaultRecord &f = rig.faults[i];
    if (f.source == FaultRecord::Source::Planner)
      report.expect(false, "fault %s %s", f.kind.c_str(), f.detail.c_str());
  }
}

int64_t nextSlot(int64_t firstNs, int64_t periodNs, int64_t fromNs) {
  const int64_t k = firstNs >= fromNs ? -((firstNs - fromNs) / periodNs)
                                      : (fromNs - firstNs + periodNs - 1) / periodNs;
  return firstNs + k * periodNs;
}

// ---- 97: a stalled planner ----------------------------------------------------

void stalledPlanner(Rig &rig, Report &report, TourCase::Shape shape, uint32_t stallMs, bool recalibrate) {
  rig.strobes(12'300);
  rig.stream().setReadout({0, 8640, 8640});
  TourCase c;
  c.shape = shape;
  c.motion = {SegmentMotion::Kind::Sine, 1.6, shape == TourCase::Shape::Ring ? 120.0 : 195.0};
  c.seconds = 2.5;
  constexpr uint32_t EVERY_MS = 230;
  const int64_t from = rig.now() + 1040 * MS;
  rig.world.at(from, [&] { rig.world.stream().stall(stallMs, EVERY_MS, 7); });
  if (recalibrate)
    rig.world.at(from + (2 * EVERY_MS + 40) * MS, [&] {
      rig.calibration.id = "rig again";
      rig.world.stream().setCalibration(rig.calibration);
    });
  const TourResult r = fly(rig, c);
  const PlanningMetrics planning = rig.stream().probe().planning;
  const double bound = 40 + (planning.leadUs + planning.reserveUs) / 1e3 + stallMs;
  report.say("Ok L %d R %d | %s, faults %s | age %.1f / %.1f ms", r.ok[0], r.ok[1],
             listed(r.statuses).c_str(), listed(r.faults).c_str(), median(r.ageMs), quantile(r.ageMs, 0.95));
  report.expect(!r.refused && !r.underruns && !r.restarts && !r.planFaults, "%d underruns, %d restarts",
                int(r.underruns), int(r.restarts));
  report.expect(r.okLate[0] >= 4 && r.okLate[1] >= 4, "starved");
  report.expect(quantile(r.ageMs, 0.95) <= bound, "samples older than %.0f ms", bound);
}

// Every service of the planner outlasts the deepest reserve, through every
// restart: the tour stops with one named fault instead of looping.
void starvedPlanner(Rig &rig, Report &report, uint32_t stallMs) {
  rig.strobes(12'300);
  rig.stream().setReadout({0, 8640, 8640});
  TourCase c;
  c.shape = TourCase::Shape::LineY;
  c.motion = {SegmentMotion::Kind::Sine, 1.6};
  c.seconds = 30;
  const int64_t from = rig.now() + 1040 * MS;
  rig.world.at(from, [&] { rig.world.stream().stall(stallMs, 0, 1'000'000); });
  const size_t first = rig.faults.size();
  const TourResult r = fly(rig, c);
  int named = 0;
  double endedS = 0;
  for (size_t i = first; i < rig.faults.size(); i++)
    if (const FaultRecord &f = rig.faults[i]; f.kind == "lead" || f.kind == "restart") {
      named++;
      endedS = double(f.atNs - from) / SEC;
    }
  report.say("faults %s | %d underruns, %d restarts | ended after %.1f s", listed(r.faults).c_str(), int(r.underruns),
             int(r.restarts), endedS);
  report.expect(named == 1, "%d faults ended it", named);
  report.expect(r.restarts <= 4, "%d restarts", int(r.restarts));
}

// A machine that withholds the processor for some seconds of a tracked tour,
// from `begin` to `end`: what the wall-clock sims fail on when it happens to
// them. `ends`: the tour stops, by name.
void starved(Rig &rig, Report &report, int64_t forMs, const std::function<void(World &)> &begin,
             const std::function<void(World &)> &end, double agedMs, bool ends) {
  rig.strobes(12'300);
  rig.stream().setReadout({0, 8640, 8640});
  TourCase c;
  c.shape = TourCase::Shape::Ring;
  c.imm = true;
  c.motion = {SegmentMotion::Kind::Sine, 2.2};
  c.seconds = 24;
  const int64_t from = rig.now() + 1340 * MS;
  rig.world.at(from, [&] { begin(rig.world); });
  rig.world.at(from + forMs * MS, [&] { end(rig.world); });
  const size_t first = rig.exposures.size();
  const TourResult r = fly(rig, c);
  std::string ages;
  std::map<int64_t, std::vector<double>> bySecond;
  double most = 0;
  for (size_t i = first; i < rig.exposures.size(); i++)
    for (int e = 0; e < 2; e++)
      if (const ExposureRecord &x = rig.exposures[i]; statusOf(x) == "Ok" && x.eyes[e].present && x.triggerNs >= from)
        bySecond[(x.triggerNs - from) / SEC].push_back(x.eyes[e].trackAgeUs / 1e3);
  for (const auto &[second, a] : bySecond) {
    ages += " " + std::to_string(int(median(a)));
    most = std::max(most, median(a));
  }
  report.say("%s, faults %s | %d underruns, %d restarts | age by the second%s ms", listed(r.statuses).c_str(),
             listed(r.faults).c_str(), int(r.underruns), int(r.restarts), ages.c_str());
  report.expect(most >= agedMs, "samples no older than %.0f ms", most);
  const bool named = std::any_of(rig.faults.begin(), rig.faults.end(), [](const FaultRecord &f) { return f.kind == "lead" || f.kind == "restart"; });
  report.expect(named == ends, ends ? "it went on" : "it ended");
}

void addStalls(std::vector<Scenario> &out) {
  const struct {
    const char *name;
    TourCase::Shape shape;
    bool recalibrate;
  } cases[] = {{"liney", TourCase::Shape::LineY, false},
               {"ring", TourCase::Shape::Ring, false},
               {"point", TourCase::Shape::Point, false},
               {"recalibrate", TourCase::Shape::LineY, true}};
  for (const uint32_t ms : {20u, 60u})
    for (const auto &c : cases)
      out.push_back({std::string("97/") + c.name + "-stall" + std::to_string(ms), {},
                     [c, ms](Rig &rig, Report &report) {
                       stalledPlanner(rig, report, c.shape, ms, c.recalibrate);
                     }});
  for (const uint32_t ms : {180u, 300u, 400u})
    out.push_back({"97/liney-starved" + std::to_string(ms), {}, [ms](Rig &rig, Report &report) {
                     starvedPlanner(rig, report, ms);
                   }});
  for (const auto &[ms, ends] : {std::pair(30, false), std::pair(130, true)})
    out.push_back({"starved/controller-" + std::to_string(ms), {}, [ms = ms, ends = ends](Rig &rig, Report &report) {
                     starved(rig, report, 200, [ms](World &w) { w.fallBehind(ms * MS); }, [](World &w) { w.fallBehind(0); }, 0, ends);
                   }});
  out.push_back({"starved/host", {}, [](Rig &rig, Report &report) {
                   starved(rig, report, 10'000, [](World &w) { w.wakeEvery(60 * MS, 10 * MS); }, [](World &w) { w.wakeEvery(0, 0); }, 100, false);
                 }});
}

// ---- A setpoint that meets a halt -------------------------------------------------

// A native source's setpoint takes three steps: it reads the claims, it is judged, it
// reaches the planner. A halt or hold falls between any two of them.
void lateSetpoint(Rig &rig, Report &report, bool hold, uint8_t eyes, int step, int64_t gapNs) {
  constexpr uint8_t BOTH = LEFT | RIGHT;
  const Vec2 from{0.01, 0}, to{-0.03, 0.02};
  Motion::Stream &s = rig.stream();
  const auto stop = [&] { hold ? s.hold(eyes) : s.halt(eyes); };
  const auto set = [&](const Motion::Stream::Claim &claim) {
    Aim aim[2];
    aim[0].target = aim[1].target = Target::angle(to);
    s.follow(claim, aim);
  };
  const auto off = [&](int e) {
    const auto pose = rig.stream().poseAt(rig.now());
    return pose && pose->eyes[e].angles ? std::hypot(pose->eyes[e].angles->x - to.x, pose->eyes[e].angles->y - to.y) : NAN;
  };
  rig.follow(LEFT, from);
  rig.follow(RIGHT, from);
  rig.world.run(200 * MS);
  if (step == 0)
    stop(), rig.world.run(gapNs);
  const Motion::Stream::Claim claim = s.joining(BOTH);
  if (step == 1)
    rig.world.run(gapNs), stop(), rig.world.run(gapNs);
  set(claim);
  if (step == 2)
    rig.world.run(gapNs), stop();
  rig.world.run(100 * MS);
  const double stood[] = {off(0), off(1)};
  if (!hold)
    rig.post(false), rig.world.run(600 * MS), rig.post(true); // sooner is refused
  rig.world.run(400 * MS);
  const double left = off(0), right = off(1);
  report.say("off the setpoint by %.4f and %.4f rad", left, right);
  for (int e = 0; e < 2; e++) {
    const double d = e ? right : left;
    const bool stopped = eyes & (1 << e);
    // Where it stopped, and still not there once the drivers were off and on again.
    const bool stays = stood[e] > 0.04 && d > (hold ? 0.04 : 0.01);
    // Reached before the stop, it may have moved until then.
    if (step == 1 && stopped)
      report.expect(stays, "the %c eye moved after its halt", "LR"[e]);
    if (step == 0 || !stopped)
      report.expect(d < 1e-3, "the %c eye did not take a setpoint of its own time", "LR"[e]);
    if (step == 2 && stopped && gapNs == 0)
      report.expect(stays, "the %c eye went on after its halt", "LR"[e]);
  }
}

// A native servo's OUT port, whose link delivers at the call.
struct Servo {
  struct Wire : PortPipe::Link {
    explicit Wire(std::shared_ptr<void> to) : sink(std::move(to)) {}
    PortPipe::LinkStats stats() const override { return {.open = bool(sink)}; }
    void release() override { sink.reset(); }
    void relink(PortPipe::InPort::Ptr in) override { sink = in->sink; }
    std::shared_ptr<void> sink;
  };
  PortPipe::OutPort port;
  std::shared_ptr<Wire> wire;

  Servo() {
    port.nodeId = port.name = "servo";
    port.tag = SETPOINT_TAG;
    port.payload = std::type_index(typeid(Setpoint::Ptr));
    port.connect = [this](const PortPipe::InPort &in, const PortPipe::LinkOptions &) { return wire = std::make_shared<Wire>(in.sink); };
  }
  void send(Vec2 volts, int64_t atNs) {
    auto s = Setpoint::create();
    s->value[0] = s->value[1] = volts;
    s->atNs = atNs;
    (*std::static_pointer_cast<std::function<void(const Setpoint::Ptr &)>>(wire->sink))(s);
  }
};

// A servo sends every 10 ms, the host dead or not. What stops an eye ends the
// servo's link: only a command, or a new link, moves the eye again.
void servoAfterStop(Rig &rig, Report &report, bool stale) {
  constexpr uint8_t BOTH = LEFT | RIGHT;
  Motion::Stream &s = rig.stream();
  Servo servo;
  s.linkSetpoint(BOTH, servo.port);
  double volts = 10;
  std::function<void()> send = [&] {
    servo.send({volts += 0.2, 0}, rig.now());
    rig.world.at(rig.now() + 10 * MS, send);
  };
  send();
  rig.world.run(300 * MS);
  const auto at = [&] { return s.poseAt(rig.now())->eyes[0].d.x / Protocol::Limits::D_PER_VOLT; };
  report.expect(at() > 12, "the servo does not drive the eye");
  if (stale) {
    rig.responsive = false;
    rig.world.runUntil([&] { return !rig.faults.empty(); }, 3 * SEC);
    report.expect(!rig.faults.empty() && rig.faults[0].kind == "hostStale", "no hostStale fault");
  } else
    s.halt(BOTH);
  rig.world.run(50 * MS);
  uint32_t sent = 0;
  rig.world.relay = [&](const Frame &f) {
    sent += f.toController && f.segments;
    return Fate::Pass;
  };
  const auto moves = [&](const char *when, int64_t forNs) {
    const double from = at();
    const uint32_t before = sent;
    rig.world.run(forNs);
    report.say("%s: %u segment packets, moved %.2f V", when, sent - before, at() - from);
    return sent != before || std::abs(at() - from) > 0.05;
  };
  if (stale) {
    report.expect(!moves("host away", 400 * MS), "it moves with the host away");
    rig.responsive = true;
    s.hostAlive();
    rig.world.link().hostAlive();
  }
  report.expect(!moves("host back", 500 * MS), "it moves without a command");
  if (stale)
    s.stopSeen();
  s.linkSetpoint(BOTH, servo.port);
  report.expect(moves("linked anew", 300 * MS), "a new link moves nothing");
}

// The host is back, and its overdue timers send before it handles the fault:
// nothing moves, then or once it has. The next command does.
void sendsBeforeTheStopIsSeen(Rig &rig, Report &report) {
  constexpr uint8_t BOTH = LEFT | RIGHT;
  Motion::Stream &s = rig.stream();
  rig.responsive = false;
  rig.world.runUntil([&] { return !rig.faults.empty(); }, 3 * SEC);
  report.expect(!rig.faults.empty() && rig.faults[0].kind == "hostStale" && rig.faults[0].stop, "no hostStale fault");
  rig.world.run(200 * MS);
  uint32_t sent = 0;
  rig.world.relay = [&](const Frame &f) {
    sent += f.toController && f.segments;
    return Fate::Pass;
  };
  rig.responsive = true;
  s.hostAlive();
  rig.world.link().hostAlive();

  Aim aims[2];
  aims[0].target = aims[1].target = Target::volts({20, 0});
  Program scans[2];
  for (Program &p : scans) {
    p.kind = Program::Kind::Scan;
    p.aim = aims[0];
    p.shape = ring(20'000, 0.1 * DEG);
  }
  VisitRequest visit;
  visit.eyes = BOTH;
  visit.aim = aims[0];
  visit.dwellUs = 2000;
  Servo servo;
  s.linkSetpoint(BOTH, servo.port);
  for (int i = 0; i < 10; i++) {
    report.expect(s.follow(BOTH, aims).superseded, "a follow is taken");
    report.expect(s.scan(BOTH, scans).superseded, "a scan is taken");
    report.expect(s.visits({visit}, true).superseded, "a tour is taken");
    servo.send({20, 0}, rig.now());
    rig.world.run(33 * MS);
  }
  const uint32_t before = sent;
  s.stopSeen();
  servo.send({20, 0}, rig.now());
  rig.world.run(300 * MS);
  report.say("%u segment packets before the stop is seen, %u after", before, sent - before);
  report.expect(!sent, "it moves without a command");
  report.expect(!s.follow(BOTH, aims).superseded, "a command is refused");
  rig.world.run(300 * MS);
  report.expect(sent, "a command moves nothing");
}

// A servo and a link for each eye, as the apps have them: halting one eye ends
// its own link, and the other eye's servo goes on.
void oneServoHalted(Rig &rig, Report &report, uint8_t eye) {
  Motion::Stream &s = rig.stream();
  Servo servos[2];
  double volts = 10;
  for (int e = 0; e < 2; e++)
    s.linkSetpoint(uint8_t(1 << e), servos[e].port);
  std::function<void()> send = [&] {
    volts += 0.2;
    for (Servo &servo : servos)
      servo.send({volts, 0}, rig.now());
    rig.world.at(rig.now() + 10 * MS, send);
  };
  send();
  rig.world.run(300 * MS);
  s.halt(eye);
  rig.world.run(50 * MS);
  const auto at = [&](int e) { return s.poseAt(rig.now())->eyes[e].d.x / Protocol::Limits::D_PER_VOLT; };
  const double from[2] = {at(0), at(1)};
  rig.world.run(500 * MS);
  const double moved[2] = {at(0) - from[0], at(1) - from[1]};
  const int halted = eye == LEFT ? 0 : 1;
  report.say("moved %.2f and %.2f V", moved[0], moved[1]);
  report.expect(from[halted] > 12, "the servo did not drive the halted eye before");
  report.expect(std::abs(moved[halted]) < 0.05, "the halted eye moves");
  report.expect(moved[!halted] > 8, "the other eye's servo stopped");
  report.expect(rig.faults.empty(), "a fault");
}

void addLateSetpoints(std::vector<Scenario> &out) {
  for (const uint8_t eye : {uint8_t(LEFT), uint8_t(RIGHT)})
    out.push_back({std::string("servo/halt-") + (eye == LEFT ? "L" : "R"), {}, [eye](Rig &rig, Report &report) { oneServoHalted(rig, report, eye); }});
  for (const bool stale : {false, true})
    out.push_back({std::string("servo/") + (stale ? "host-stale" : "halt"), {}, [stale](Rig &rig, Report &report) { servoAfterStop(rig, report, stale); }});
  out.push_back({"servo/host-stale-unseen", {}, sendsBeforeTheStopIsSeen});
  for (const bool hold : {false, true})
    for (const auto &[name, eyes] : {std::pair("both", uint8_t(LEFT | RIGHT)), std::pair("left", LEFT)})
      for (const int step : {0, 1, 2})
        for (const int64_t gapNs : {int64_t(0), 5 * MS})
          out.push_back({std::string(hold ? "hold/" : "halt/") + name + "-step" + std::to_string(step) + (gapNs ? "-late" : ""), {},
                         [=, eyes = eyes](Rig &rig, Report &report) { lateSetpoint(rig, report, hold, eyes, step, gapNs); }});
}

// ---- 100: the app's tours -------------------------------------------------------

struct Member {
  enum class Kind { Object, Ring, Strip } kind;
  uint8_t eyes;
  std::optional<Vec2> at; // none: on the track
  const char *name() const { return kind == Kind::Object ? "object" : kind == Kind::Ring ? "ring" : "strip"; }
};
struct AppTour {
  const char *name;
  std::vector<Member> members;
  double seconds, editsFromS;
  bool restart = false;
  // Its tracker never loses the dot; every visit at least this often.
  double steadyHz = 0;
};

constexpr uint32_t CODE_US = 20'000, APP_READOUT_US = 9000;

VisitRequest visitOf(const Member &m, uint32_t id, uint32_t track, int64_t originNs, double axisRad) {
  VisitRequest v;
  v.id = id;
  v.eyes = m.eyes;
  v.cameras = (m.eyes & LEFT ? CAMERA_L : 0) | (m.eyes & RIGHT ? CAMERA_R : 0);
  if (m.at)
    v.aim.target = Target::direction(*m.at);
  else
    v.aim.track = track;
  if (m.kind == Member::Kind::Object) {
    v.dwellUs = v.pulseUs[0] = v.pulseUs[1] = 2000;
    return v;
  }
  v.shape = m.kind == Member::Kind::Ring ? ring(CODE_US, 0.1 * DEG) : strip(CODE_US, 0.1 * DEG, axisRad);
  v.fastest = m.kind == Member::Kind::Strip;
  v.dwellUs = v.codePeriodUs = v.deadlineUs = CODE_US;
  v.phaseAnchorNs = v.codeAnchorNs = originNs;
  return v;
}

void appTour(Rig &rig, Report &report, const AppTour &tour) {
  constexpr int64_t RESEND = 250 * MS, REACQUIRE = 250 * MS;
  constexpr double GAP_MS = 250 + 60;
  World &world = rig.world;
  rig.strobes(2000);
  rig.stream().setReadout({0, APP_READOUT_US, APP_READOUT_US});
  const bool tracked = std::any_of(tour.members.begin(), tour.members.end(), [](const Member &m) { return !m.at; });
  const uint32_t track = 500;
  std::map<uint32_t, size_t> owner;
  std::vector<int64_t> losses, returns;
  uint32_t nextVisit = 1, seed = 7, edits = 0;
  int64_t origin = rig.now(), stopped = 0, started = 0;
  double axis = 0;
  bool live = !tracked, running = true;
  int refusals = 0;
  ImmTrack imm(150);
  const auto send = [&] {
    std::vector<VisitRequest> visits;
    for (size_t i = 0; i < tour.members.size(); i++)
      if (tour.members[i].at || live) {
        owner[nextVisit] = i;
        visits.push_back(visitOf(tour.members[i], nextVisit++, track, origin, axis + 90 * DEG));
      }
    if (visits.empty())
      rig.stream().halt();
    else
      refusals += rig.stream().visits(std::move(visits), true).fault != Fault::None;
  };
  const int64_t t0 = rig.now();
  // The dot runs 600 to 900 px in 2 s, then starts over; the tracker finds it
  // for 2.6 s, then loses it for 1.4 s.
  const std::function<void()> feed = [&] {
    if (!running)
      return;
    world.at(rig.now() + SEC / 60, feed);
    const bool found = tour.steadyHz || (rig.now() - t0) % (4 * SEC) < 2600 * MS;
    const int64_t at = rig.now() - 20 * MS;
    if (found) {
      const double s = double(at - t0) / 2e9;
      if (const auto t = imm.ingest(600 + 300 * (s - std::floor(s)), WIDE_ROW_PX, at, 150'000))
        rig.stream().setTrack(track, *t);
    } else {
      imm.miss(at);
    }
    if (found == live)
      return;
    live = found;
    (found ? returns : losses).push_back(rig.now());
    if (found && owner.size())
      send();
  };
  if (tracked)
    feed();
  world.run(5 * MS);
  const Mark from = mark(rig);
  send();
  const int64_t begin = rig.now(), end = begin + int64_t(tour.seconds * 1e9);
  int64_t resent = begin - RESEND;
  while (rig.now() < end) {
    world.run(50 * MS);
    const int64_t at = rig.now() - begin;
    if (at < int64_t(tour.editsFromS * 1e9))
      continue;
    if (tour.restart && !stopped && at >= (end - begin) / 2) {
      stopped = rig.now();
      (void)rig.stream().visits({}, true);
      world.run(500 * MS);
      origin = rig.now();
      send();
      started = rig.now();
      continue;
    }
    if (rig.now() - resent < RESEND || !(live || tour.members.size() > 1))
      continue;
    resent = rig.now();
    seed = (seed * 1103515245u + 12345u) & 0x7fffffff;
    axis = (edits++ % 2 ? 180 * (seed / 2147483648.0) - 90 : -90 + 15 * int(edits / 2 % 13)) * DEG;
    send();
  }
  running = false;
  expectQuiet(rig, report, from);
  report.expect(!refusals, "%d refused at the call", refusals);
  const auto absent = [&](int64_t a, int64_t b) {
    for (size_t i = 0; i < losses.size(); i++) {
      const auto back = std::upper_bound(returns.begin(), returns.end(), losses[i]);
      if (a < (back == returns.end() ? end : *back) + REACQUIRE && b > losses[i])
        return true;
    }
    return false;
  };
  for (size_t i = 0; i < tour.members.size(); i++) {
    const Member &m = tour.members[i];
    const auto own = since(rig, from.exposures, [&](const ExposureRecord &r) {
      const auto it = owner.find(r.visitId);
      const std::string status = statusOf(r);
      return r.origin == ExposureRecord::Origin::Visit && it != owner.end() && it->second == i &&
             (status == "Ok" || status == "Short" || status == "Late");
    });
    double longest = 0;
    for (size_t k = 1; k < own.size(); k++) {
      const int64_t a = own[k - 1]->triggerNs, b = own[k]->triggerNs;
      if ((stopped && b > stopped && a < started + REACQUIRE) || (!m.at && absent(a, b)))
        continue;
      longest = std::max(longest, double(b - a) / 1e6);
    }
    const double hz = own.size() / tour.seconds;
    report.say("%s %.1f Hz gap %.0f ms", m.name(), hz, longest);
    report.expect(own.size() >= size_t(tour.seconds * 2), "%s starved (%zu)", m.name(), own.size());
    report.expect(longest <= (tour.steadyHz ? 120 + 61 : GAP_MS), "%s gap %.0f ms", m.name(), longest);
    report.expect(hz >= tour.steadyHz, "%s %.1f Hz", m.name(), hz);
    if (m.at)
      continue;
    for (const int64_t back : returns) {
      if (back < begin || back > end - REACQUIRE || (stopped && back > stopped - REACQUIRE && back < started + REACQUIRE))
        continue;
      const bool soon = std::any_of(own.begin(), own.end(), [&](const auto *r) {
        return r->triggerNs > back && r->triggerNs < back + REACQUIRE;
      });
      report.expect(soon, "%s not back in time after its track's return", m.name());
    }
  }
  const auto all = since(rig, from.exposures, [](const ExposureRecord &r) { return r.origin == ExposureRecord::Origin::Visit; });
  const auto counts = statuses(all);
  report.say("%s", listed(counts).c_str());
  report.expect(!counts.count("Overlap"), "overlaps");
}

void addAppTours(std::vector<Scenario> &out) {
  using Kind = Member::Kind;
  const uint8_t both = LEFT | RIGHT;
  const Vec2 centre{0, 0}, right{0.004, 0}, left{-0.004, 0};
  const AppTour tours[] = {
      {"default", {{Kind::Object, both, left}, {Kind::Ring, LEFT, centre}, {Kind::Strip, RIGHT, right}}, 12, 4},
      {"object", {{Kind::Object, both, {}}, {Kind::Ring, LEFT, centre}, {Kind::Strip, RIGHT, right}}, 12, 0, true},
      {"strip", {{Kind::Strip, both, {}}}, 12, 0, true},
      {"tracked-strip", {{Kind::Strip, both, {}}, {Kind::Ring, LEFT, centre}, {Kind::Strip, RIGHT, right}}, 8, 1e9, false, 9},
  };
  for (const Profile profile : {Profile::Lifted, Profile::Baseline})
    for (AppTour tour : tours) {
      if (profile == Profile::Baseline && tour.steadyHz)
        tour.steadyHz = 7;
      out.push_back({std::string("100/") + tour.name + (profile == Profile::Lifted ? "" : "-baseline"),
                     {.profile = profile},
                     [tour](Rig &rig, Report &report) { appTour(rig, report, tour); }});
    }
}

// ---- 103: MirrorLink's scans ------------------------------------------------------

enum class Pattern { Ellipse, Sawtooth, Snake };
struct ScanCase {
  Pattern pattern;
  double hz, ampDeg, ampYDeg = 0;
  bool alternating = false;
};
constexpr uint32_t MIRROR_LINK_READOUT_US = 8116;
constexpr uint32_t SNAKE_ROWS = 256, SNAKE_ROW_US = 5120, SNAKE_BLANK_US = 2464, SNAKE_BACK_US = 22'571;
constexpr uint32_t SNAKE_PERIOD_US = SNAKE_ROWS * (SNAKE_ROW_US + SNAKE_BLANK_US) + SNAKE_BACK_US;

Program sawtooth(Vec2 at, uint32_t periodUs, double ampDeg, double axisDeg = 90) {
  Program p;
  p.aim.target = Target::angle(at);
  p.fastestPeriodUs = periodUs;
  p.shape = strip(periodUs - 8000, ampDeg * DEG, axisDeg * DEG);
  return p;
}

Program mirrorLinkScan(const ScanCase &c, Vec2 at) {
  if (c.pattern == Pattern::Sawtooth)
    return sawtooth(at, uint32_t(1e6 / c.hz), c.ampDeg);
  Program p;
  p.aim.target = Target::angle(at);
  if (c.pattern == Pattern::Ellipse) {
    p.shape = ring(uint32_t(1e6 / c.hz), c.ampDeg * DEG, 90 * DEG);
    return p;
  }
  p.fastestPeriodUs = SNAKE_PERIOD_US;
  p.shape = Shape::snake(SNAKE_ROWS, SNAKE_ROW_US, SNAKE_BLANK_US, SNAKE_BACK_US, c.ampDeg * DEG, c.ampYDeg * DEG);
  return p;
}

struct Window {
  int64_t offsetUs;
  uint32_t pulseUs;
};
// The windows scan-program.ts places inside the drawn sweeps, and their period.
std::pair<uint32_t, std::vector<Window>> windowsOf(const ScanCase &c, const ScanTiming &t) {
  std::vector<Window> out;
  if (c.pattern == Pattern::Ellipse) {
    for (const auto &s : t.sweeps)
      out.push_back({s.start_us, s.length_us});
    return {2 * t.periodUs, out};
  }
  if (c.pattern == Pattern::Sawtooth) {
    const auto &s = t.sweeps.at(0);
    return {t.periodUs, {{s.start_us, uint32_t(std::lround(0.7993819388699641 * s.length_us))}}};
  }
  constexpr size_t BATCH = 4;
  for (size_t first = 0, k = 0; first < t.sweeps.size(); first += BATCH, k++) {
    const auto &a = t.sweeps[first], &b = t.sweeps[std::min(t.sweeps.size(), first + BATCH) - 1];
    // Every other batch in every other frame: the cameras read out between.
    out.push_back({int64_t(a.start_us) + (k % 2 ? t.periodUs : 0), uint32_t(b.start_us + b.length_us - a.start_us)});
  }
  // Each window closes a readout before the next opens.
  const int64_t frame = 2 * int64_t(t.periodUs);
  std::vector<Window *> order;
  for (Window &w : out) {
    w.offsetUs = (w.offsetUs % frame + frame) % frame;
    order.push_back(&w);
  }
  std::sort(order.begin(), order.end(), [](const Window *a, const Window *b) { return a->offsetUs < b->offsetUs; });
  uint32_t shortest = UINT32_MAX;
  for (size_t k = 0; k < order.size(); k++) {
    const int64_t next = k + 1 < order.size() ? order[k + 1]->offsetUs : order[0]->offsetUs + frame;
    const int64_t room = next - order[k]->offsetUs - MIRROR_LINK_READOUT_US - 20 - frame / 10'000;
    order[k]->pulseUs = uint32_t(std::clamp<int64_t>(room, 1, order[k]->pulseUs));
    shortest = std::min(shortest, order[k]->pulseUs);
  }
  for (Window &w : out)
    w.pulseUs = shortest;
  return {uint32_t(frame), out};
}

void mirrorLink(Rig &rig, Report &report, const ScanCase &c) {
  World &world = rig.world;
  rig.stream().setReadout({0, MIRROR_LINK_READOUT_US, MIRROR_LINK_READOUT_US});
  const Mark from = mark(rig);
  const int64_t anchor = rig.now() + 30 * MS;
  std::vector<uint64_t> requests;
  uint32_t longestUs = 0;
  size_t windows[2];
  std::pair<uint32_t, std::vector<Window>> drawn[2];
  for (int e = 0; e < 2; e++) {
    Program p = mirrorLinkScan(c, directionOf(765, WIDE_ROW_PX));
    p.phaseAnchorNs = anchor;
    const ScanTiming t = rig.scan(e, p);
    drawn[e] = windowsOf(c, t);
    report.say("%c %.0f %% valid, reach %.0f %%, residual %.1f d", "LR"[e], t.validFraction * 100, t.reach * 100, t.residual.error_d);
    const uint32_t asked = c.pattern == Pattern::Snake ? SNAKE_PERIOD_US : uint32_t(1e6 / c.hz);
    report.expect(t.periodUs == asked, "period %u of %u us", t.periodUs, asked);
    if (c.pattern == Pattern::Sawtooth && c.hz == 50 && c.ampDeg <= 1)
      report.expect(t.validFraction >= 0.5 && t.reach == 1 && t.residual.error_d <= 3, "sweeps %.0f %%", t.validFraction * 100);
    // The camera exposes for the shorter of its pulses.
    uint32_t shortest = UINT32_MAX;
    for (const Window &w : drawn[e].second)
      shortest = std::min(shortest, w.pulseUs);
    rig.world.strobes[1 + e] = {true, 30, shortest - 20, 5, 0, 0};
  }
  const int64_t first = rig.now() + 10 * MS;
  for (int e = 0; e < 2; e++) {
    const uint32_t every = drawn[e].first * (c.alternating ? 2 : 1);
    const int64_t shift = c.alternating && e ? drawn[e].first * US : 0;
    longestUs = std::max(longestUs, every);
    windows[e] = drawn[e].second.size();
    for (size_t slot = 0; slot < windows[e]; slot++) {
      const Window &w = drawn[e].second[slot];
      ExposeRequest r;
      r.cameras = e ? CAMERA_R : CAMERA_L;
      r.pulseUs = w.pulseUs;
      r.atNs = nextSlot(anchor + shift + w.offsetUs * US, every * US, first);
      r.everyUs = every;
      r.slot = uint32_t(slot);
      r.program = 1;
      requests.push_back(rig.stream().expose(r));
    }
  }
  world.run(c.pattern == Pattern::Snake ? 2 * longestUs * US + 300 * MS : std::max<int64_t>(SEC, longestUs * US + 500 * MS));
  for (const uint64_t id : requests)
    rig.stream().cancelExposure(id);
  world.run(100 * MS);
  expectQuiet(rig, report, from);
  for (int e = 0; e < 2; e++) {
    auto counts = statuses(since(rig, from.exposures, [&](const ExposureRecord &r) {
      return r.cameras & (e ? CAMERA_R : CAMERA_L);
    }));
    counts.erase("Cancelled");
    report.say("%c %s", "LR"[e], listed(counts).c_str());
    report.expect(counts["Ok"] >= int(windows[e] / 2) && counts.size() == 1, "eye %d: %s", e, listed(counts).c_str());
  }
}

// What the command uses of the mirror's limits as a 50 Hz sawtooth grows
// (app/lib/scan-limit.ts names the one it uses most of).
void scanLimits(Rig &rig, Report &report) {
  const struct {
    double ampDeg;
    // Per eye: none, acceleration or slew.
    char limit[2];
  } sizes[] = {{1, {0, 0}}, {1.5, {'a', 's'}}, {1.8, {'s', 's'}}};
  for (const auto &[ampDeg, limit] : sizes)
    for (int e = 0; e < 2; e++) {
      const ScanTiming t = rig.scan(e, sawtooth(directionOf(720, 560), 20'000, ampDeg));
      const Lane::Residual::Use &u = t.residual.use;
      report.say("%c %.1f deg: %.1f %%, %.2f mrad, accel %.2f slew %.2f range %.2f", "LR"[e], ampDeg,
                 t.validFraction * 100, t.residual.error_rad * 1e3, u.accel, u.slew, u.range);
      report.expect(u.accel <= 1 && u.slew <= 1 && u.range <= 1 && std::max(u.accel, u.slew) > 0.7, "%c %.1f deg use", "LR"[e], ampDeg);
      report.expect((t.validFraction >= 0.5 && t.residual.error_d <= 3) == !limit[e], "%c %.1f deg clean", "LR"[e], ampDeg);
      if (limit[e])
        report.expect((u.slew > u.accel ? 's' : 'a') == limit[e], "%c %.1f deg limit", "LR"[e], ampDeg);
    }
}

void addScans(std::vector<Scenario> &out) {
  out.push_back({"scan-limits", {.eyes = MIRROR_LINK_EYES}, scanLimits});
  const struct {
    const char *name;
    ScanCase c;
  } cases[] = {
      {"ellipse-50hz-0.4", {Pattern::Ellipse, 50, 0.4}},
      {"ellipse-50hz-1", {Pattern::Ellipse, 50, 1}},
      {"ellipse-50hz-2", {Pattern::Ellipse, 50, 2}},
      {"ellipse-20hz-1", {Pattern::Ellipse, 20, 1}},
      {"sawtooth-50hz-0.4", {Pattern::Sawtooth, 50, 0.4}},
      {"sawtooth-50hz-1", {Pattern::Sawtooth, 50, 1}},
      {"sawtooth-50hz-1.22", {Pattern::Sawtooth, 50, 1.22}},
      {"sawtooth-50hz-2", {Pattern::Sawtooth, 50, 2}},
      {"sawtooth-20hz-2", {Pattern::Sawtooth, 20, 2}},
      {"snake-owner", {Pattern::Snake, 0, 1.1, 0.97}},
      {"snake-2x2", {Pattern::Snake, 0, 2, 2}},
      {"ellipse-alternating", {Pattern::Ellipse, 50, 0.4, 0, true}},
      {"sawtooth-alternating", {Pattern::Sawtooth, 50, 0.4, 0, true}},
  };
  for (const auto &c : cases)
    out.push_back({std::string("103/") + c.name, {.eyes = MIRROR_LINK_EYES},
                   [c = c.c](Rig &rig, Report &report) { mirrorLink(rig, report, c); }});
}

// ---- 104: gaps between visits -----------------------------------------------------

void tourJumps(Rig &rig, Report &report, int points) {
  constexpr uint32_t PULSE_US = 8000;
  rig.strobes(PULSE_US);
  std::vector<VisitRequest> visits;
  for (int i = 0; i < points; i++) {
    VisitRequest v;
    v.id = uint32_t(i);
    v.aim.target = Target::direction(points == 2 ? directionOf(640 + 250 * i, WIDE_ROW_PX)
                                                 : directionOf(560 + 100 * i, 520 + 140 * (i % 2)));
    v.dwellUs = v.pulseUs[0] = v.pulseUs[1] = PULSE_US;
    v.cameras = CAMERA_L | CAMERA_R;
    visits.push_back(v);
  }
  double autoGapUs = 0, halfHz = 0, stray = 0;
  const auto flown = [&](const char *name, Jumps jumps, double q) {
    report.expect(rig.stream().visits(visits, true, jumps).fault == Fault::None, "%s refused", name);
    rig.world.run(400 * MS);
    const Mark from = mark(rig);
    rig.world.run(SEC);
    expectQuiet(rig, report, from);
    const auto all = since(rig, from.exposures, [](const ExposureRecord &r) { return r.origin == ExposureRecord::Origin::Visit; });
    std::vector<double> opens, loops, worst{0};
    std::vector<std::vector<double>> gaps(visits.size());
    int kept = 0;
    for (const auto *r : all) {
      if (!r->visitId)
        opens.push_back(double(r->plannedOpenUs));
      gaps[r->visitId].push_back(r->jumpUs);
      worst.push_back(r->strayRad);
      const std::string status = statusOf(*r);
      kept += status == "Ok" || status == "OffPath";
    }
    for (size_t i = 1; i < opens.size(); i++)
      loops.push_back(opens[i] - opens[i - 1]);
    double sum = 0;
    for (const auto &g : gaps)
      sum += median(g);
    if (q == 1)
      autoGapUs = sum;
    const double rule = points * double(PULSE_US) + q * autoGapUs, loop = median(loops);
    const double strayNow = quantile(worst, 1);
    report.say("%s %.1f Hz stray %.1f mdeg", name, 1e6 / loop, strayNow / DEG * 1e3);
    report.expect(std::fabs(rule / loop - 1) <= 0.03, "%s loops at %.1f Hz, rule %.1f", name, 1e6 / loop, 1e6 / rule);
    report.expect(kept == int(all.size()) && !all.empty(), "%s: %d not flown", name, int(all.size()) - kept);
    return std::pair(1e6 / loop, strayNow);
  };
  for (const double q : {1.0, 0.5, 0.25, 0.0}) {
    char name[16];
    std::snprintf(name, sizeof name, "q %.2f", q);
    Jumps jumps;
    jumps.quality = q;
    const auto [hz, now] = flown(name, jumps, q);
    report.expect(now >= stray * 0.99, "%s strays less than the slower gap", name);
    stray = now;
    if (q == 0.5)
      halfHz = hz;
  }
  Jumps half;
  half.manual_us = uint32_t(std::lround(autoGapUs / points / 2));
  const double hz = flown("manual", half, 0.5).first;
  report.expect(std::fabs(hz / halfHz - 1) <= 0.03, "a manual half gap loops at %.1f Hz", hz);
}

// ---- 106, 108: the app's coded strips ------------------------------------------------

VisitRequest codedStrip(uint32_t id, Vec2 at, double ampDeg, int64_t originNs) {
  VisitRequest v;
  v.id = id;
  v.aim.target = Target::direction(at);
  v.cameras = CAMERA_L | CAMERA_R;
  v.shape = strip(CODE_US, ampDeg * DEG, 90 * DEG);
  v.fastest = true;
  v.dwellUs = v.codePeriodUs = v.deadlineUs = CODE_US;
  v.phaseAnchorNs = v.codeAnchorNs = originNs;
  return v;
}
constexpr Vec2 STRIP_A{-0.0638, 0.0187}, STRIP_B{0.0213, 0.02};

void visitPhase(Rig &rig, Report &report, int targets) {
  rig.strobes(CODE_US);
  rig.stream().setReadout({0, APP_READOUT_US, APP_READOUT_US});
  const int64_t origin = rig.now() + 6'667 * US;
  std::vector<VisitRequest> visits{codedStrip(0, STRIP_A, 1, origin)};
  if (targets == 2)
    visits.push_back(codedStrip(1, STRIP_B, 1.02, origin));
  const Mark from = mark(rig);
  report.expect(rig.stream().visits(visits, true).fault == Fault::None, "refused");
  rig.world.run(6 * SEC);
  expectQuiet(rig, report, from);
  const auto mirrorAt = [](const EyeExposure &eye, uint64_t us) {
    const auto &m = eye.mirror;
    size_t next = 1;
    while (next + 1 < m.size() && m[next].tUs <= us)
      next++;
    const auto &a = m[next - 1], &b = m[next];
    const double f = double(int64_t(us - a.tUs)) / double(b.tUs - a.tUs);
    return Vec2{a.d.x + f * (b.d.x - a.d.x), a.d.y + f * (b.d.y - a.d.y)};
  };
  for (const VisitRequest &v : visits) {
    auto own = since(rig, from.exposures, [&](const ExposureRecord &r) {
      return r.origin == ExposureRecord::Origin::Visit && r.visitId == v.id;
    });
    report.expect(own.size() > 32, "visit %u: %zu windows", v.id, own.size());
    own.erase(own.begin(), own.begin() + long(std::min<size_t>(2, own.size())));
    const auto counts = statuses(own);
    std::vector<double> intervals;
    for (size_t i = 1; i < own.size(); i++)
      intervals.push_back(double(own[i]->plannedOpenUs - own[i - 1]->plannedOpenUs));
    double spread = 0;
    for (int e = 0; e < 2; e++)
      for (const bool close : {false, true}) {
        std::vector<double> x, y;
        for (const auto *r : own)
          if (r->eyes[e].mirror.size() > 1) {
            const Vec2 d = mirrorAt(r->eyes[e], close ? r->releaseUs : r->triggerUs);
            x.push_back(d.x), y.push_back(d.y);
          }
        report.expect(x.size() == own.size(), "visit %u: %zu modelled windows", v.id, x.size());
        spread = std::max({spread, quantile(x, 1) - quantile(x, 0), quantile(y, 1) - quantile(y, 0)});
      }
    report.say("%u: %zu every %.0f to %.0f us, %s, mirror within %.1f d", v.id, own.size(), quantile(intervals, 0),
               quantile(intervals, 1), listed(counts).c_str(), spread / 2);
    report.expect(counts.size() == 1 && counts.count("Ok"), "visit %u: %s", v.id, listed(counts).c_str());
    report.expect(quantile(intervals, 1) - quantile(intervals, 0) <= 1, "visit %u: uneven intervals", v.id);
    report.expect(spread / 2 <= 3, "visit %u: opens or closes spread %.1f d", v.id, spread / 2);
  }
}

void tourEdits(Rig &rig, Report &report) {
  rig.strobes(CODE_US);
  rig.stream().setReadout({0, APP_READOUT_US, APP_READOUT_US});
  const int64_t origin = rig.now() + 6'667 * US;
  uint32_t id = 0;
  std::map<uint32_t, int64_t> sent;
  const auto send = [&](std::optional<double> ampDeg) {
    std::vector<VisitRequest> visits;
    if (ampDeg)
      visits.push_back(codedStrip(id++, STRIP_A, *ampDeg, origin));
    visits.push_back(codedStrip(id++, STRIP_B, 1, origin));
    report.expect(rig.stream().visits(visits, true).fault == Fault::None, "refused");
    return visits[0].id;
  };
  const auto during = [&](const char *name, const std::function<void()> &work) {
    const size_t from = rig.exposures.size();
    work();
    const auto all = since(rig, from, [](const ExposureRecord &r) { return r.origin == ExposureRecord::Origin::Visit; });
    const auto counts = statuses(all);
    report.say("%s: %s, longest gap %.1f ms", name, listed(counts).c_str(), longestGapUs(all) / 1e3);
    report.expect(counts.size() == 1 && counts.count("Ok"), "%s: %s", name, listed(counts).c_str());
    return longestGapUs(all);
  };
  const Mark from = mark(rig);
  send(1);
  rig.world.run(1500 * MS);
  const double still = during("still", [&] { rig.world.run(2 * SEC); });
  const double edited = during("edited", [&] {
    for (int k = 1; k <= 100; k++) {
      const uint32_t visit = send(0.6 + 0.4 * std::fabs(1 - 2 * k / 100.0));
      sent[visit] = rig.now();
      rig.world.run(40 * MS);
    }
    rig.world.run(1500 * MS);
  });
  during("relisted", [&] {
    send({});
    rig.world.run(SEC);
    send(1);
    rig.world.run(SEC);
  });
  std::map<uint32_t, double> waits;
  for (const ExposureRecord &r : rig.exposures)
    if (sent.count(r.visitId))
      waits.try_emplace(r.visitId, double(r.triggerNs - sent[r.visitId]) / 1e6);
  double worst = 0;
  for (const auto &[visit, ms] : waits)
    worst = std::max(worst, ms);
  report.say("%zu sizes flown within %.0f ms", waits.size(), worst);
  report.expect(edited < still + 100, "a gap of %.1f ms", edited / 1e3);
  report.expect(waits.size() > 8 && worst < 500, "sizes flown late");
  expectQuiet(rig, report, from);
}

// ---- 107: a dragged scan --------------------------------------------------------------

struct Drag {
  const char *name;
  Program (*at)(double k, bool keepTurns);
  bool stalled = false;
};
constexpr uint32_t SCAN_US = 20'000, SCAN_PULSE_US = 7000;

Program dragged(double x, double ampDeg, double axisDeg, bool keepTurns) {
  Program p = sawtooth(directionOf(x, WIDE_ROW_PX), SCAN_US, ampDeg, axisDeg);
  p.keepTurns = keepTurns;
  return p;
}

// Starts the scan and its exposures, one a period.
uint64_t startExposed(Rig &rig, Program p, int64_t anchor) {
  p.phaseAnchorNs = anchor;
  const ScanTiming t = rig.scan(0, p);
  rig.world.run(300 * MS);
  ExposeRequest r;
  r.cameras = CAMERA_L;
  r.pulseUs = SCAN_PULSE_US;
  r.everyUs = SCAN_US;
  r.atNs = nextSlot(anchor + (t.sweeps.at(0).start_us + 500) * US, SCAN_US * US, rig.now() + 100 * MS);
  r.throughTransfers = true;
  const uint64_t id = rig.stream().expose(r);
  rig.world.run(SEC);
  return id;
}

void dragScan(Rig &rig, Report &report, const Drag &drag) {
  rig.strobes(SCAN_PULSE_US);
  const Mark from = mark(rig);
  const int64_t anchor = rig.now() + 30 * MS;
  const uint64_t request = startExposed(rig, drag.at(0, false), anchor);
  const int64_t begin = rig.now();
  if (drag.stalled)
    rig.stream().stall(120, 300, 5);
  for (int k = 1; k <= 45; k++) {
    Program p = drag.at(k / 45.0, true);
    p.phaseAnchorNs = anchor;
    rig.scan(0, p);
    rig.world.run(33 * MS);
  }
  const int64_t end = rig.now();
  rig.world.run(600 * MS);
  rig.stream().cancelExposure(request);
  rig.world.run(200 * MS);
  auto own = since(rig, from.exposures, [&](const ExposureRecord &r) { return r.requestId == request; });
  auto counts = statuses(own);
  double during = 0, after = 0;
  for (const auto *r : own) {
    double &worst = r->triggerNs > end + 100 * MS ? after : during;
    if (r->triggerNs > begin && (r->triggerNs < end || r->triggerNs > end + 100 * MS))
      worst = std::max(worst, r->eyes[0].residualRad * 1e6);
  }
  report.say("%s, longest gap %.0f us, residual %.0f / %.0f urad", listed(counts).c_str(), longestGapUs(own), during, after);
  report.expect(counts.size() == 1 && counts.count("Ok"), "%s", listed(counts).c_str());
  report.expect(longestGapUs(own) < 1.5 * SCAN_US, "a gap of %.0f us", longestGapUs(own));
  report.expect(during > 5 * after && during < 1000 && after < 50, "residuals");
  expectQuiet(rig, report, from, false);
}

void burstOfEdits(Rig &rig, Report &report) {
  rig.strobes(SCAN_PULSE_US);
  const Mark from = mark(rig);
  const int64_t anchor = rig.now() + 30 * MS;
  const uint64_t request = startExposed(rig, dragged(745, 1, 90, false), anchor);
  for (int k = 0; k < 3; k++) {
    rig.stream().stall(30, 0, 12);
    for (int i = 0; i < 12; i++) {
      Program p = dragged(745, 1 - 0.01 * i, 90, true);
      p.phaseAnchorNs = anchor;
      rig.scan(0, p);
    }
    rig.world.run(800 * MS);
  }
  const auto own = since(rig, from.exposures, [&](const ExposureRecord &r) { return r.requestId == request; });
  const auto counts = statuses(own);
  report.say("%s, longest gap %.0f us", listed(counts).c_str(), longestGapUs(own));
  report.expect(counts.size() == 1 && counts.count("Ok"), "%s", listed(counts).c_str());
  report.expect(longestGapUs(own) < 1.5 * SCAN_US, "a gap of %.0f us", longestGapUs(own));
  expectQuiet(rig, report, from, false);
}

// A planner stalled past the trigger horizon on a still target: the windows
// it lost are told, each once.
void windowsMissed(Rig &rig, Report &report, unsigned requests, uint64_t horizonUs) {
  constexpr uint32_t EVERY_US = 20'000;
  rig.strobes(200);
  ExposeRequest r;
  r.cameras = CAMERA_L;
  r.pulseUs = 200;
  r.everyUs = EVERY_US;
  r.always = true;
  const int64_t at = rig.now() + 50 * MS;
  const uint32_t apartUs = EVERY_US / requests;
  for (unsigned i = 0; i < requests; i++) {
    r.atNs = at + int64_t(i) * apartUs * 1000;
    rig.stream().expose(r);
  }
  rig.world.run(SEC);
  const Mark from = mark(rig);
  const uint64_t before = rig.stream().probe().windowsMissed;
  rig.stream().stall(300);
  rig.world.run(SEC);
  const auto own = since(rig, from.exposures, [](const ExposureRecord &) { return true; });
  uint64_t absent = 0, told = 0;
  for (size_t i = 1; i < own.size(); i++)
    absent += (own[i]->plannedOpenUs - own[i - 1]->plannedOpenUs + apartUs / 2) / apartUs - 1;
  for (size_t i = from.faults; i < rig.faults.size(); i++)
    told += rig.faults[i].kind == "windowsMissed" ? rig.faults[i].count : 0;
  const Metrics now = rig.stream().probe();
  report.say("%zu windows, %d absent, %d told, %d counted, horizon %d us", own.size(), int(absent), int(told), int(now.windowsMissed - before),
             int(now.triggerHorizonUs));
  report.expect(absent > 5 && absent == told && told == now.windowsMissed - before, "not every window lost is told");
  report.expect(now.triggerHorizonUs == horizonUs, "not %d us", int(horizonUs));
}

// ---- 109: a settled edit's exposures replace the ones before ------------------------------

void settledEdit(Rig &rig, Report &report, double ampDeg) {
  constexpr double SHRINK_DEG = 0.3;
  constexpr uint32_t SLACK_US = 1000;
  rig.stream().setReadout({0, APP_READOUT_US, APP_READOUT_US});
  const Mark from = mark(rig);
  const int64_t anchor = rig.now() + 30 * MS;
  uint64_t requests[2] = {0, 0};
  const auto fly = [&](double amp, bool keepTurns) {
    for (int e = 0; e < 2; e++) {
      Program p = dragged(745, amp, 90, keepTurns);
      p.phaseAnchorNs = anchor;
      const ScanTiming t = rig.scan(e, p);
      if (keepTurns)
        continue;
      const auto &sweep = t.sweeps.at(0);
      ExposeRequest r;
      r.cameras = e ? CAMERA_R : CAMERA_L;
      r.pulseUs = std::min(sweep.length_us, SCAN_US - APP_READOUT_US - SLACK_US);
      r.everyUs = SCAN_US;
      r.atNs = std::max(anchor + sweep.start_us * US, nextSlot(anchor + sweep.start_us * US, SCAN_US * US, rig.now()));
      r.throughTransfers = true;
      if (requests[e])
        r.replaces = {requests[e]};
      else
        rig.world.strobes[1 + e] = {true, 30, r.pulseUs - 20, 5, 0, 0};
      requests[e] = rig.stream().expose(r);
    }
  };
  fly(ampDeg, false);
  rig.world.run(700 * MS);
  for (int k = 1; k <= 20; k++) {
    fly(ampDeg - SHRINK_DEG * k / 20, true);
    rig.world.run(33 * MS);
  }
  rig.world.run(270 * MS);
  fly(ampDeg - SHRINK_DEG, false);
  rig.world.run(500 * MS);
  for (int e = 0; e < 2; e++) {
    const auto own = since(rig, from.exposures, [&](const ExposureRecord &r) { return r.cameras & (e ? CAMERA_R : CAMERA_L); });
    std::vector<double> gaps;
    for (size_t i = 1; i < own.size(); i++)
      gaps.push_back(double(own[i]->plannedOpenUs - own[i - 1]->plannedOpenUs));
    const auto counts = statuses(own);
    report.say("%c %s, %.0f to %.0f us apart", "LR"[e], listed(counts).c_str(), quantile(gaps, 0), quantile(gaps, 1));
    report.expect(quantile(gaps, 0) > SCAN_US / 2 && quantile(gaps, 1) < 1.5 * SCAN_US, "eye %d: a period without its exposure", e);
    for (const auto &[status, n] : counts)
      report.expect(status == "Ok" || status == "Short", "eye %d: %s %d", e, status.c_str(), n);
  }
  expectQuiet(rig, report, from, false);
}

// ---- 110: a coded strip on a noisy track ---------------------------------------------------

const EyeModel RAW_EYES[2] = {};

void noisyStrip(Rig &rig, Report &report) {
  constexpr double CUT_D = 10, STRIP_V = 48, NOISE_V = 0.02;
  constexpr Vec2 AIM{-22, 14};
  constexpr uint32_t TRACK = 10;
  rig.strobes(CODE_US);
  rig.stream().setReadout({0, APP_READOUT_US, APP_READOUT_US});
  Aim aims[2];
  aims[0].target = aims[1].target = Target::volts(AIM);
  rig.stream().follow(LEFT | RIGHT, aims);
  rig.world.run(300 * MS);
  uint32_t seed = 11;
  const auto noise = [&] {
    seed = seed * 1103515245u + 12345u;
    return (double(seed >> 8) / (1 << 23) - 1) * NOISE_V;
  };
  const std::function<void()> send = [&] {
    TrackInput t;
    t.direction = {AIM.x + noise(), AIM.y + noise()};
    t.velocity = {20 * noise(), 20 * noise()};
    t.atNs = rig.now() - 20 * MS;
    t.maxAgeUs = 150'000;
    rig.stream().setTrack(TRACK, t);
  };
  send();
  VisitRequest v;
  v.id = 1;
  v.aim.track = TRACK;
  v.cameras = CAMERA_L | CAMERA_R;
  v.shape = strip(CODE_US, STRIP_V, 90 * DEG);
  v.dwellUs = v.pulseUs[0] = v.pulseUs[1] = v.codePeriodUs = CODE_US;
  v.codeAnchorNs = rig.now();
  const Mark from = mark(rig);
  report.expect(rig.stream().visits({v}, true).fault == Fault::None, "refused");
  for (int i = 0; i < 500; i++) {
    send();
    rig.world.run(16 * MS);
  }
  const auto all = since(rig, from.exposures, [](const ExposureRecord &r) { return statusOf(r) == "Ok"; });
  int frames = 0, cut = 0, hidden = 0, shared = 0;
  double worst = 0;
  for (size_t i = 5; i < all.size(); i++)
    for (const EyeExposure &eye : all[i]->eyes) {
      frames++;
      std::vector<std::pair<double, double>> y;
      for (const MirrorSample &m : eye.mirror)
        if (m.tUs >= eye.riseUs && m.tUs <= eye.fallUs)
          y.push_back({double(m.tUs - eye.riseUs), m.d.y});
      const auto after = [&](double t) { return *std::find_if(y.begin(), y.end(), [&](const auto &p) { return p.first > t; }); };
      const auto a = after(3000), b = after(14'000);
      double off = 0;
      for (const auto &[t, d] : y)
        off = std::max(off, std::fabs(d - a.second - (b.second - a.second) * (t - a.first) / (b.first - a.first)));
      worst = std::max(worst, off);
      cut += off > CUT_D;
      hidden += off > CUT_D && eye.residualD <= off / 2;
      shared += eye.trackUpdates.size() != 1;
    }
  report.say("%d eye frames, %d cut short (worst %.1f d off its line), %d on other than one sample", frames, cut, worst, shared);
  report.expect(frames > 200, "%d frames", frames);
  report.expect(!cut && !hidden, "%d cut short, %d not in the residual", cut, hidden);
  report.expect(!shared, "%d frames on other than one sample", shared);
  expectQuiet(rig, report, from);
}

// ---- the wire and the host ------------------------------------------------------------------

// A dragged scan with an exposure a period and then a tracked tour, while
// `disturb` works on the wire or the host for the middle of each.
struct Disturbance {
  const char *name;
  std::function<void(Rig &, bool on)> set;
  // Whether each period keeps its exposure and no lane runs dry.
  bool lossless;
};

std::function<void(Rig &, bool)> each(Protocol::Method method, Protocol::Property property, int nth, Fate fate, int run = 1) {
  return [=](Rig &rig, bool on) {
    if (!on) {
      rig.world.relay = {};
      return;
    }
    rig.world.relay = [=, n = 0](const Frame &f) mutable {
      if (f.method != method || f.property != property)
        return Fate::Pass;
      return ++n % nth < run ? fate : Fate::Pass;
    };
  };
}

// Judges every nth SEGMENTS head by `of`: `run` packets from it on.
std::function<void(Rig &, bool)> eachHead(int nth, int run, int64_t lateNs, std::function<Fate(int at)> of) {
  return [=](Rig &rig, bool on) {
    rig.world.lateNs = lateNs;
    if (!on) {
      rig.world.relay = {};
      return;
    }
    rig.world.relay = [=, next = std::array<uint32_t, 2>{}, heads = 0, at = run](const Frame &f) mutable {
      if (!f.segments)
        return Fate::Pass;
      uint32_t &expected = next[f.segments->lane];
      const bool head = f.segments->first_seq < expected;
      expected = f.segments->first_seq + f.segments->count;
      if (head && ++heads % nth == 0)
        at = 0;
      return at < run ? of(at++) : Fate::Pass;
    };
  };
}

// Drops what `lost` picks for `forNs` out of every `everyNs`.
std::function<void(Rig &, bool)> blackouts(int64_t everyNs, int64_t forNs, std::function<bool(const Frame &, int64_t intoNs)> lost) {
  return [=](Rig &rig, bool on) {
    if (!on) {
      rig.world.relay = {};
      return;
    }
    const int64_t from = rig.now();
    rig.world.relay = [=](const Frame &f) {
      const int64_t into = (f.atNs - from) % everyNs - (everyNs - forNs);
      return into >= 0 && lost(f, into) ? Fate::Drop : Fate::Pass;
    };
  };
}

void disturbedScan(Rig &rig, Report &report, const Disturbance &d) {
  rig.strobes(SCAN_PULSE_US);
  const Mark from = mark(rig);
  const int64_t anchor = rig.now() + 30 * MS;
  const uint64_t request = startExposed(rig, dragged(745, 1, 90, false), anchor);
  d.set(rig, true);
  for (int k = 1; k <= 30; k++) {
    Program p = dragged(745 + k, 1 - 0.01 * k, 90, true);
    p.phaseAnchorNs = anchor;
    rig.scan(0, p);
    rig.world.run(33 * MS);
  }
  rig.world.run(SEC);
  d.set(rig, false);
  rig.world.run(1500 * MS);
  const size_t healed = rig.exposures.size();
  rig.world.run(500 * MS);
  const auto own = since(rig, from.exposures, [&](const ExposureRecord &r) { return r.requestId == request; });
  const Metrics now = rig.stream().probe();
  report.say("%s, longest gap %.0f us, underruns %d restarts %d", listed(statuses(own)).c_str(), longestGapUs(own),
             int(now.underruns - from.metrics.underruns), int(now.restarts - from.metrics.restarts));
  const auto after = statuses(since(rig, healed, [&](const ExposureRecord &r) { return r.requestId == request; }));
  report.expect(after.count("Ok") && after.at("Ok") >= 20 && after.size() == 1, "after it: %s", listed(after).c_str());
  if (!d.lossless)
    return;
  report.expect(longestGapUs(own) < 1.5 * SCAN_US, "a gap of %.0f us", longestGapUs(own));
  expectQuiet(rig, report, from);
}

void disturbedTour(Rig &rig, Report &report, const Disturbance &d) {
  rig.strobes(12'300);
  rig.stream().setReadout({0, 8640, 8640});
  TourCase c;
  c.motion.phase = 2.2;
  c.seconds = 6;
  const TourResult r = fly(rig, c, [&](double s) {
    if (s == 1 || s == 2.5)
      d.set(rig, s == 1);
  });
  report.say("Ok L %d R %d | %s, faults %s, underruns %d restarts %d", r.ok[0], r.ok[1], listed(r.statuses).c_str(),
             listed(r.faults).c_str(), int(r.underruns), int(r.restarts));
  report.expect(r.okLate[0] >= 20 && r.okLate[1] >= 20, "starved after it");
  if (d.lossless)
    report.expect(!r.underruns && !r.restarts && !r.planFaults, "%d underruns, %d restarts", int(r.underruns), int(r.restarts));
}

void addDisturbances(std::vector<Scenario> &out) {
  using namespace Protocol;
  const auto stallHost = [](int64_t ns) {
    return [ns](Rig &rig, bool on) {
      if (on)
        for (int k = 0; k < 2; k++)
          rig.world.at(rig.now() + (100 + k * 700) * MS, [&rig, ns] { rig.world.stallHost(ns); });
    };
  };
  const Disturbance disturbances[] = {
      {"segments-reply-lost", each(ACK, SEGMENTS, 40, Fate::Drop), true},
      {"segments-reply-corrupt", each(ACK, SEGMENTS, 40, Fate::Corrupt), true},
      {"segments-replies-lost", each(ACK, SEGMENTS, 200, Fate::Drop, 12), false},
      {"segments-lost", each(SET, SEGMENTS, 40, Fate::Drop), false},
      {"segments-corrupt", each(SET, SEGMENTS, 4000, Fate::Corrupt), false},
      {"heads-late", eachHead(23, 1, 8 * MS, [](int) { return Fate::Late; }), false},
      {"heads-corrupt", eachHead(97, 1, 0, [](int) { return Fate::Corrupt; }), false},
      {"heads-lost", eachHead(23, 1, 0, [](int) { return Fate::Drop; }), false},
      {"heads-lost-with-tail", eachHead(23, 4, 0, [](int) { return Fate::Drop; }), false},
      // The controller takes the first packets of a burst and not the rest;
      // the host hears of neither.
      {"burst-half-taken", blackouts(300 * MS, 40 * MS, [](const Frame &f, int64_t into) {
         return f.property == SEGMENTS && (f.method == ACK || into > 20 * MS);
       }), false},
      {"requests-lost-150", blackouts(700 * MS, 150 * MS, [](const Frame &f, int64_t) { return f.toController; }), false},
      {"replies-lost-150", blackouts(700 * MS, 150 * MS, [](const Frame &f, int64_t) { return !f.toController; }), false},
      {"segments-lost-300", blackouts(900 * MS, 300 * MS, [](const Frame &f, int64_t) { return f.toController && f.property == SEGMENTS; }), false},
      {"triggers-reply-lost", each(ACK, TRIGGERS, 5, Fate::Drop), true},
      {"triggers-corrupt", each(SET, TRIGGERS, 5, Fate::Corrupt), true},
      {"state-reply-lost", each(ACK, STATE, 3, Fate::Drop), true},
      {"host-stall-40", stallHost(40 * MS), true},
      {"host-stall-250", stallHost(250 * MS), false},
      {"output-off-on",
       [](Rig &rig, bool on) {
         if (!on)
           return;
         rig.world.at(rig.now() + 200 * MS, [&rig] { rig.post(false); });
         rig.world.at(rig.now() + 1300 * MS, [&rig] { rig.post(true); });
       },
       false},
  };
  for (const Disturbance &d : disturbances) {
    out.push_back({std::string("wire/scan-") + d.name, {.eyes = MIRROR_LINK_EYES},
                   [d](Rig &rig, Report &report) { disturbedScan(rig, report, d); }});
    out.push_back({std::string("wire/tour-") + d.name, {},
                   [d](Rig &rig, Report &report) { disturbedTour(rig, report, d); }});
  }
}

// ---- a host that dies ---------------------------------------------------------------------

constexpr int64_t LEASE_NS = int64_t(Protocol::Limits::LEASE_US) * US;

// A scan of the left eye with an exposure a period.
void startDying(Rig &rig) {
  rig.strobes(SCAN_PULSE_US);
  startExposed(rig, dragged(745, 1, 90, false), rig.now() + 30 * MS);
}

// Runs until the lanes rest, at most `limitNs`; how long that took, ms.
double restsWithin(Rig &rig, int64_t limitNs) {
  const int64_t from = rig.now();
  while (!rig.world.atRest() && rig.now() < from + limitNs)
    rig.world.run(MS);
  return double(rig.now() - from) / 1e6;
}

void addDyingHosts(std::vector<Scenario> &out) {
  const auto add = [&](const char *name, std::function<void(Rig &, Report &)> run) {
    out.push_back({name, {.eyes = MIRROR_LINK_EYES}, std::move(run)});
  };
  add("host/js-busy", [](Rig &rig, Report &report) {
    startDying(rig);
    const Mark from = mark(rig);
    rig.responsive = false;
    rig.world.run(1200 * MS);
    rig.responsive = true;
    // The calls that waited in its loop.
    rig.stream().hostAlive();
    rig.world.link().hostAlive();
    rig.world.run(SEC);
    const auto own = since(rig, from.exposures, [](const ExposureRecord &) { return true; });
    report.say("%s, longest gap %.0f us", listed(statuses(own)).c_str(), longestGapUs(own));
    report.expect(longestGapUs(own) < 1.5 * SCAN_US, "a gap");
    expectQuiet(rig, report, from);
  });
  add("host/js-dead", [](Rig &rig, Report &report) {
    startDying(rig);
    const size_t faults = rig.faults.size();
    rig.responsive = false;
    const int64_t from = rig.now();
    const double rest = restsWithin(rig, 2 * SEC);
    const bool named = rig.faults.size() > faults && rig.faults[faults].kind == "hostStale";
    rig.world.runUntil([&] { return !rig.world.rail(); }, 3 * LEASE_NS);
    const double off = double(rig.world.railDroppedNs() - from) / 1e6;
    report.say("at rest after %.0f ms, its rail off after %.0f ms", rest, off);
    report.expect(named, "no hostStale fault");
    report.expect(rest > 1200 && rest < 1800, "at rest after %.0f ms", rest);
    report.expect(!rig.world.rail() && off < 1800 + 3050, "powered after %.0f ms", off);
  });
  add("host/process-dead", [](Rig &rig, Report &report) {
    startDying(rig);
    const int64_t from = rig.now();
    double rest = 0;
    for (; !rig.world.atRest() && rest < 2000; rest++)
      rig.world.stallHost(MS);
    rig.world.stallHost(2900 * MS - (rig.now() - from));
    const bool held = rig.world.rail();
    rig.world.stallHost(200 * MS);
    report.say("at rest after %.0f ms, its rail off after %.0f ms", rest, double(rig.world.railDroppedNs() - from) / 1e6);
    report.expect(rest < 1050, "at rest after %.0f ms", rest);
    report.expect(held && !rig.world.rail(), "the lease did not end at 3 s");
  });
  add("host/planner-hung", [](Rig &rig, Report &report) {
    startDying(rig);
    const Mark from = mark(rig);
    const int64_t begin = rig.now();
    rig.stream().stall(4000);
    int64_t rested = 0;
    const std::function<void()> look = [&] {
      if (!rested && rig.world.atRest())
        rested = rig.world.nowNs();
      if (!rested)
        rig.world.at(rig.world.nowNs() + MS, look);
    };
    look();
    rig.world.run(4000 * MS);
    const bool powered = rig.world.rail();
    rig.world.run(1500 * MS);
    const double rest = double(rested - begin) / 1e6;
    const auto late = statuses(since(rig, from.exposures, [&](const ExposureRecord &r) { return r.triggerNs > begin + 4700 * MS; }));
    report.say("at rest after %.0f ms on a lease the link renews; then %s", rest, listed(late).c_str());
    report.expect(rested && rest < 1050, "at rest after %.0f ms", rest);
    report.expect(powered, "the link let the lease end");
    const auto told = std::find_if(rig.faults.begin(), rig.faults.end(), [](const FaultRecord &f) { return f.kind == "plannerSilent"; });
    report.expect(told != rig.faults.end() && told->atNs < rested + 50 * MS, "nothing told of it as the mirrors braked");
    report.expect(late.count("Ok") && late.size() == 1, "after it: %s", listed(late).c_str());
  });
  // Closed while it moves; every scenario ends in Rig::shutDown.
  add("close/scan", [](Rig &rig, Report &report) {
    startDying(rig);
    rig.world.run(7 * MS);
    report.say("closed mid-scan");
    report.expect(!rig.world.atRest(), "the scan was over");
  });
  add("close/output-off", [](Rig &rig, Report &report) {
    startDying(rig);
    rig.post(false);
    rig.world.run(2 * MS);
    report.say("closed as the output goes off");
  });
  out.push_back({"close/tour", {}, [](Rig &rig, Report &report) {
                   rig.strobes(CODE_US);
                   std::vector<VisitRequest> visits(2);
                   for (uint32_t i = 0; i < 2; i++) {
                     visits[i].id = i;
                     visits[i].aim.target = Target::direction(directionOf(600 + 300 * i, WIDE_ROW_PX));
                     visits[i].dwellUs = 5000;
                   }
                   report.expect(rig.stream().visits(visits, true).fault == Fault::None, "refused");
                   rig.world.run(700 * MS);
                   for (int k = 0; k < 100 && rig.world.atRest(); k++)
                     rig.world.run(MS);
                   report.say("closed mid-tour");
                 }});
}

// ---- clocks that drift apart -----------------------------------------------------------------

// An edit of the size a minute on: the clocks have parted by 3 ms, the windows
// still lie where they lay in the sweep.
void editAfterDrift(Rig &rig, Report &report) {
  rig.strobes(SCAN_PULSE_US);
  const int64_t anchor = rig.now() + 30 * MS;
  const uint64_t request = startExposed(rig, dragged(745, 1, 90, false), anchor);
  rig.world.run(60 * SEC);
  const Mark from = mark(rig);
  for (int k = 1; k <= 10; k++) {
    Program p = dragged(745, 1 - 0.01 * k, 90, true);
    p.phaseAnchorNs = anchor;
    rig.scan(0, p);
    rig.world.run(33 * MS);
  }
  rig.world.run(SEC);
  // Placed anew, as the app does once the drag settles.
  Program p = dragged(745, 0.9, 90, false);
  p.phaseAnchorNs = anchor;
  const ScanTiming t = rig.scan(0, p);
  ExposeRequest r;
  r.cameras = CAMERA_L;
  r.pulseUs = SCAN_PULSE_US;
  r.everyUs = SCAN_US;
  r.atNs = nextSlot(anchor + (t.sweeps.at(0).start_us + 500) * US, SCAN_US * US, rig.now() + 30 * MS);
  r.throughTransfers = true;
  r.replaces = {request};
  rig.stream().expose(r);
  rig.world.run(SEC);
  const auto own = since(rig, from.exposures, [](const ExposureRecord &) { return true; });
  double worst = 0;
  std::set<uint64_t> phases;
  for (const auto *x : own) {
    worst = std::max(worst, x->eyes[0].residualRad * 1e6);
    phases.insert(x->plannedOpenUs % SCAN_US);
  }
  auto counts = statuses(own);
  counts.erase("Cancelled");
  const auto [least, most] = std::minmax_element(phases.begin(), phases.end());
  const uint64_t moved = std::min(*most - *least, SCAN_US - (*most - *least));
  report.say("%s, longest gap %.0f us, windows moved %u us, residual %.0f urad", listed(counts).c_str(), longestGapUs(own), unsigned(moved), worst);
  report.expect(counts.size() == 1 && counts.count("Ok"), "%s", listed(counts).c_str());
  report.expect(longestGapUs(own) < 1.5 * SCAN_US, "a gap of %.0f us", longestGapUs(own));
  report.expect(moved < 400, "the windows moved %u us in the sweep", unsigned(moved));
  expectQuiet(rig, report, from, false);
}

// ---- a scan repeated by the controller --------------------------------------------------------

unsigned asked(const char *variable, unsigned otherwise) {
  const char *value = std::getenv(variable);
  return value ? unsigned(std::atoi(value)) : otherwise;
}

const LaneMetrics leftOf(Rig &rig) { return rig.stream().probe().lanes[0]; }

// How far each window is from the sweep it was placed in, over the laps: every
// one opens a whole number of periods from the first and draws what it drew.
void expectEveryLapAlike(Report &report, const std::vector<const ExposureRecord *> &own, uint32_t periodUs) {
  const ExposureRecord *first = nullptr;
  size_t compared = 0;
  for (const auto *r : own) {
    if (r->status != Protocol::Status::Ok)
      continue;
    if (!first) {
      first = r;
      continue;
    }
    const auto phase = (r->plannedOpenUs - first->plannedOpenUs) % periodUs;
    const auto &a = first->eyes[0].segments, &b = r->eyes[0].segments;
    bool same = !phase && a.size() == b.size() && !a.empty();
    for (size_t k = 0; same && k < a.size(); k++)
      same = b[k].tUs - r->plannedOpenUs == a[k].tUs - first->plannedOpenUs && b[k].p0.x == a[k].p0.x && b[k].p0.y == a[k].p0.y &&
             !std::memcmp(&b[k].segment, &a[k].segment, sizeof(Segment));
    if (!same) {
      report.expect(false, "lap %u is not the first (phase %u us, %zu segments of %zu)", r->occurrence, unsigned(phase), b.size(), a.size());
      return;
    }
    compared++;
  }
  report.expect(compared > 0, "nothing to compare");
  report.say("%zu laps planned alike to the bit", compared + 1);
}

void addLaps(std::vector<Scenario> &out) {
  Motion::Stream::Options repeated;
  repeated.repeatLaps = true;
  const auto add = [&](const char *name, std::function<void(Rig &, Report &)> run, double driftPpm = 0) {
    out.push_back({std::string("laps/") + name, {.eyes = MIRROR_LINK_EYES, .costs = {.driftPpm = driftPpm}, .stream = repeated}, std::move(run)});
  };
  // Unasked, every lap is sent; repeated once asked, from the lap after the
  // next whole one; and sent again, with no window lost on the way.
  out.push_back({"laps/switched", {.eyes = MIRROR_LINK_EYES}, [](Rig &rig, Report &report) {
                   startDying(rig);
                   const Mark from = mark(rig);
                   unsigned repeats = 0;
                   rig.world.relay = [&](const Frame &f) {
                     repeats += f.method == Protocol::SET && f.property == Protocol::REPEAT;
                     return Fate::Pass;
                   };
                   const auto fly = [&](const char *laps, int64_t ns) {
                     repeats = 0;
                     rig.world.run(ns);
                     const std::string now = leftOf(rig).laps;
                     report.say("%s, %u repeats in %.0f ms;", now.c_str(), repeats, double(ns) / 1e6);
                     report.expect(now == laps, "it is %s, not %s", now.c_str(), laps);
                   };
                   fly("streamed", 5 * SEC);
                   report.expect(!repeats, "%u repeats unasked", repeats);
                   for (int k = 0; k < 3; k++) {
                     rig.stream().setRepeatLaps(true);
                     // What is queued already, two laps at most to the end of a
                     // whole one, and a grant.
                     fly("repeated", 300 * MS);
                     fly("repeated", 3 * SEC + 7 * k * MS);
                     report.expect(repeats, "none repeated");
                     rig.stream().setRepeatLaps(false);
                     fly("streamed", 1100 * MS);
                     fly("streamed", 2 * SEC);
                     report.expect(!repeats, "%u repeats after it", repeats);
                   }
                   rig.world.relay = {};
                   const auto own = since(rig, from.exposures, [](const ExposureRecord &) { return true; });
                   report.say("%s, longest gap %.0f us", listed(statuses(own)).c_str(), longestGapUs(own));
                   report.expect(statuses(own).size() == 1 && statuses(own).count("Ok"), "%s", listed(statuses(own)).c_str());
                   report.expect(longestGapUs(own) == SCAN_US, "a gap of %.0f us", longestGapUs(own));
                   expectQuiet(rig, report, from);
                 }});
  // LAPS of them, 500 unless asked.
  const auto stable = [](Rig &rig, Report &report) {
    startDying(rig);
    const Mark from = mark(rig);
    const unsigned laps = asked("LAPS", 500);
    rig.world.run(int64_t(laps) * SCAN_US * US);
    const auto own = since(rig, from.exposures, [](const ExposureRecord &) { return true; });
    const Metrics now = rig.stream().probe();
    report.say("%s of %u segments, %s, %.1f segment packets/s;", now.lanes[0].laps.c_str(), now.lanes[0].lapSegments,
               listed(statuses(own)).c_str(), double(now.segmentPackets - from.metrics.segmentPackets) * 1e6 / (double(laps) * SCAN_US));
    report.expect(now.lanes[0].laps == "repeated", "the scan is not repeated");
    report.expect(statuses(own).size() == 1 && own.size() + 2 >= laps, "%s of %u", listed(statuses(own)).c_str(), laps);
    report.expect(longestGapUs(own) == SCAN_US, "a gap of %.0f us", longestGapUs(own));
    expectEveryLapAlike(report, own, SCAN_US);
    expectQuiet(rig, report, from);
  };
  add("stable", stable);
  add("stable-drift", stable, 50);
  // A new period, carried on in phase, and the exposures placed on it.
  add("frequency-edits", [](Rig &rig, Report &report) {
    rig.strobes(SCAN_PULSE_US);
    int64_t anchor = rig.now() + 30 * MS;
    uint64_t request = startExposed(rig, dragged(745, 0.6, 90, false), anchor);
    const Mark from = mark(rig);
    uint32_t period = SCAN_US;
    for (const uint32_t next : {21'000u, 22'000u, 24'000u, 26'000u, 25'000u, 23'000u, SCAN_US}) {
      const int64_t at = rig.now();
      const int64_t into = ((at - anchor) % (period * US) + period * US) % (period * US);
      anchor = at - into * next / period;
      period = next;
      Program p = sawtooth(directionOf(745, WIDE_ROW_PX), period, 0.6);
      p.phaseAnchorNs = anchor;
      const ScanTiming t = rig.scan(0, p);
      ExposeRequest r;
      r.cameras = CAMERA_L;
      r.pulseUs = SCAN_PULSE_US;
      r.everyUs = period;
      r.atNs = nextSlot(anchor + (t.sweeps.at(0).start_us + 500) * US, period * US, rig.now());
      r.throughTransfers = true;
      r.replaces = {request};
      request = rig.stream().expose(r);
      rig.world.run(400 * MS);
      report.expect(leftOf(rig).laps == "repeated", "at %u us the scan is %s", period, leftOf(rig).laps.c_str());
    }
    const auto own = since(rig, from.exposures, [](const ExposureRecord &) { return true; });
    auto counts = statuses(own);
    counts.erase("Cancelled");
    report.say("%s, longest gap %.0f us", listed(counts).c_str(), longestGapUs(own));
    report.expect(counts.size() == 1 && counts.count("Ok"), "%s", listed(counts).c_str());
    report.expect(longestGapUs(own) < 1.5 * 26'000, "a gap of %.0f us", longestGapUs(own));
    expectQuiet(rig, report, from, false);
  });
  // The planner stalls for less than the laps granted, and for more.
  add("stalled-700", [](Rig &rig, Report &report) {
    startDying(rig);
    const Mark from = mark(rig);
    rig.stream().stall(700, 1500, 4);
    rig.world.run(6 * SEC);
    const auto own = since(rig, from.exposures, [](const ExposureRecord &) { return true; });
    report.say("%s, longest gap %.0f us;", listed(statuses(own)).c_str(), longestGapUs(own));
    report.expect(statuses(own).size() == 1 && longestGapUs(own) == SCAN_US, "a lap without its exposure");
    expectEveryLapAlike(report, own, SCAN_US);
    expectQuiet(rig, report, from);
  });
  add("stalled-1500", [](Rig &rig, Report &report) {
    startDying(rig);
    const Mark from = mark(rig);
    const int64_t begin = rig.now();
    rig.stream().stall(1500);
    int64_t rested = 0;
    const std::function<void()> look = [&] {
      if (!rested && rig.world.atRest())
        rested = rig.world.nowNs();
      if (!rested)
        rig.world.at(rig.world.nowNs() + MS, look);
    };
    look();
    rig.world.run(3 * SEC);
    const Metrics now = rig.stream().probe();
    const auto after = statuses(since(rig, from.exposures, [&](const ExposureRecord &r) { return r.triggerNs > begin + 2 * SEC; }));
    report.say("at rest after %.0f ms, %d underruns; then %s, %s", double(rested - begin) / 1e6,
               int(now.underruns - from.metrics.underruns), now.lanes[0].laps.c_str(), listed(after).c_str());
    report.expect(rested && rested - begin <= 1050 * MS, "it scanned on past its grant");
    report.expect(now.underruns == from.metrics.underruns + 1, "%d underruns", int(now.underruns - from.metrics.underruns));
    report.expect(after.size() == 1 && after.count("Ok") && now.lanes[0].laps == "repeated", "after it: %s", listed(after).c_str());
  });
  // The scan brakes past its grant, and the output goes off before the planner hears of either:
  // the mirror is not shown at the controller's 0/0 before that.
  add("stalled-off", [](Rig &rig, Report &report) {
    startDying(rig);
    const Mark from = mark(rig);
    const int64_t begin = rig.now();
    const int64_t off = begin + 1200 * MS;
    rig.world.at(off, [&] { rig.post(false); });
    rig.stream().stall(1500);
    rig.world.run(2 * SEC);
    const auto shown = [&](int64_t at) {
      const auto pose = rig.stream().poseAt(at);
      return pose && pose->eyes[0].valid ? std::hypot(pose->eyes[0].d.x, pose->eyes[0].d.y) : NAN;
    };
    const double before = shown(off - 50 * MS), after = shown(rig.now());
    const Metrics now = rig.stream().probe();
    report.say("%d underruns, %.0f d shown %.0f ms after the stall began, %.0f d once off",
               int(now.underruns - from.metrics.underruns), before, double(off - 50 * MS - begin) / 1e6, after);
    report.expect(now.underruns == from.metrics.underruns + 1, "%d underruns", int(now.underruns - from.metrics.underruns));
    report.expect(before > 100, "at 0/0 before the output went off");
    report.expect(after == 0, "off, and not at 0/0");
  });
  // An underrun told of only after the output went off leaves no brake to end when it is on again.
  add("underrun-told-off", [](Rig &rig, Report &report) {
    startDying(rig);
    rig.world.run(500 * MS);
    rig.post(false);
    rig.world.runUntil([&] { return !rig.stream().probe().enabled; }, SEC);
    const int64_t moment = rig.now() - 5 * MS;
    const auto shown = [&] {
      const auto pose = rig.stream().poseAt(moment);
      return pose && pose->eyes[0].valid ? pose->eyes[0].d : Vec2{NAN, NAN};
    };
    const Vec2 before = shown();
    rig.world.tellUnderrun(0, 30'000);
    rig.world.run(600 * MS); // on again sooner is refused
    rig.post(true);
    rig.world.run(200 * MS);
    const Vec2 after = shown();
    report.say("(%.0f, %.0f) d shown 5 ms before it went off, (%.0f, %.0f) once on again", before.x, before.y, after.x, after.y);
    report.expect(rig.stream().probe().enabled, "not on again");
    report.expect(std::hypot(after.x - before.x, after.y - before.y) < 20, "another past once on again");
  });
  // Raw volts, as the apps that run before a mirror record steer: once off, the shown mirror comes to
  // rest wherever in its ringing the output went.
  add("raw-off", [](Rig &rig, Report &report) {
    CalibrationInput raw;
    raw.id = "raw";
    rig.stream().setCalibration(raw);
    double worst = 0, aimed = INFINITY;
    for (int k = 0; k < 8; k++) {
      if (k)
        rig.post(true);
      Aim aim[2];
      aim[0].target = aim[1].target = Target::volts({30, -20});
      const Refusal said = rig.stream().follow(LEFT | RIGHT, aim);
      report.expect(said.fault == Fault::None, "refused: fault %d", int(said.fault));
      rig.world.runUntil([&] { return rig.stream().probe().lanes[0].state == "streaming"; }, SEC);
      rig.world.run(300 * MS + k * 130 * US);
      const auto farthest = [&] {
        const auto pose = rig.stream().poseAt(rig.now());
        if (!pose || !pose->eyes[0].mirrorValid || !pose->eyes[1].mirrorValid)
          return double(NAN);
        const Vec2 l = pose->eyes[0].mirror, r = pose->eyes[1].mirror;
        return std::max(std::hypot(l.x, l.y), std::hypot(r.x, r.y)) / double(Protocol::Limits::D_PER_VOLT);
      };
      aimed = std::min(aimed, farthest());
      rig.post(false);
      rig.world.run(600 * MS); // on again sooner is refused
      worst = std::max(worst, farthest());
      report.expect(farthest() < 0.1, "%.2f V shown once off", farthest());
    }
    report.say("%.1f V while on, at most %.2f V shown once off", aimed, worst);
    report.expect(aimed > 30, "%.1f V shown while on", aimed);
  });
  // A drag sends each lap it flies, not the laps the next edit drops.
  add("drag-cost", [](Rig &rig, Report &report) {
    const int64_t anchor = rig.now() + 30 * MS;
    startExposed(rig, dragged(745, 1, 90, false), anchor);
    const auto sentIn = [&](bool edited) {
      uint64_t bytes = 0;
      rig.world.relay = [&](const Frame &f) {
        if (f.segments && !f.segments->lane)
          bytes += f.property == Protocol::REPEAT ? 24 : 26 + 14 * f.segments->count;
        return Fate::Pass;
      };
      for (int k = 1; k <= 60; k++) {
        if (edited) {
          Program p = dragged(745, 1 - 0.005 * k, 90, true);
          p.phaseAnchorNs = anchor;
          rig.scan(0, p);
        }
        rig.world.run(17 * MS);
      }
      rig.world.relay = {};
      return double(bytes) / 1.02 / 1000;
    };
    const double settled = sentIn(false), dragging = sentIn(true);
    report.say("%.1f kB/s settled, %.1f kB/s dragged", settled, dragging);
    report.expect(settled < 1, "%.1f kB/s settled", settled);
    report.expect(dragging < 60, "%.1f kB/s dragged", dragging);
  });
  // The wire takes repeats, and what answers them.
  struct Loss {
    const char *name;
    Protocol::Method method;
    int nth, run;
    Fate fate;
  };
  static const Loss losses[] = {{"repeat-lost", Protocol::SET, 3, 1, Fate::Drop},
                                {"repeat-reply-lost", Protocol::ACK, 3, 1, Fate::Drop},
                                {"repeat-replies-lost", Protocol::ACK, 5, 3, Fate::Drop}};
  for (const Loss &l : losses)
    add(l.name, [l](Rig &rig, Report &report) {
      startDying(rig);
      const Mark from = mark(rig);
      each(l.method, Protocol::REPEAT, l.nth, l.fate, l.run)(rig, true);
      rig.world.run(10 * SEC);
      rig.world.relay = {};
      const auto own = since(rig, from.exposures, [](const ExposureRecord &) { return true; });
      report.say("%s, longest gap %.0f us;", listed(statuses(own)).c_str(), longestGapUs(own));
      report.expect(statuses(own).size() == 1 && longestGapUs(own) == SCAN_US, "a lap without its exposure");
      expectEveryLapAlike(report, own, SCAN_US);
      expectQuiet(rig, report, from);
    });
  // A lap the controller cannot hold.
  add("too-long", [](Rig &rig, Report &report) {
    const Mark from = mark(rig);
    Program p;
    p.aim.target = Target::angle(directionOf(765, WIDE_ROW_PX));
    p.shape = Shape::snake(256, 60'000, SNAKE_BLANK_US, SNAKE_BACK_US, 1.1 * DEG, 0.97 * DEG);
    p.fastestPeriodUs = uint32_t(p.shape.period());
    p.phaseAnchorNs = rig.now() + 30 * MS;
    rig.scan(0, p);
    rig.world.run(int64_t(p.fastestPeriodUs.value()) * US + SEC);
    report.say("a period of %.1f s: %s", double(*p.fastestPeriodUs) / 1e6, leftOf(rig).laps.c_str());
    report.expect(leftOf(rig).laps == "too long", "it is %s", leftOf(rig).laps.c_str());
    expectQuiet(rig, report, from);
  });
  // The longest lap of the app's scans.
  add("longest", [](Rig &rig, Report &report) {
    const Mark from = mark(rig);
    Program p = mirrorLinkScan({Pattern::Snake, 0, 1.1, 0.97}, directionOf(765, WIDE_ROW_PX));
    p.phaseAnchorNs = rig.now() + 30 * MS;
    rig.scan(0, p);
    rig.world.run(3 * int64_t(SNAKE_PERIOD_US) * US);
    const LaneMetrics l = leftOf(rig);
    report.say("%s of %u segments", l.laps.c_str(), l.lapSegments);
    report.expect(l.laps == "repeated", "it is %s", l.laps.c_str());
    expectQuiet(rig, report, from);
  });
  // A scan faster than the caps is flown as near as they allow, every lap
  // otherwise.
  // More windows a second than the controller's queue holds of the time the
  // laps are granted ahead.
  add("many-windows", [](Rig &rig, Report &report) {
    rig.strobes(200);
    const int64_t anchor = rig.now() + 30 * MS;
    for (int e = 0; e < 2; e++) {
      Program p = dragged(745, 1, 90, false);
      p.phaseAnchorNs = anchor;
      rig.scan(e, p);
      ExposeRequest r;
      r.cameras = e ? CAMERA_R : CAMERA_L;
      r.pulseUs = 200;
      r.everyUs = 5000;
      r.atNs = anchor + 100 * MS;
      r.throughTransfers = true;
      rig.stream().expose(r);
    }
    rig.world.run(3 * SEC);
    const Mark from = mark(rig);
    rig.world.run(5 * SEC);
    const auto own = since(rig, from.exposures, [](const ExposureRecord &) { return true; });
    report.say("%s, %s", listed(statuses(own)).c_str(), leftOf(rig).laps.c_str());
    report.expect(statuses(own).size() == 1 && statuses(own).count("Ok") && own.size() > 1900, "windows lost");
    report.expect(leftOf(rig).laps == "repeated", "it is %s", leftOf(rig).laps.c_str());
    expectQuiet(rig, report, from);
  });
  out.push_back({"laps/beyond-the-caps", {.profile = Profile::Baseline, .stream = repeated}, [](Rig &rig, Report &report) {
                   const Mark from = mark(rig);
                   constexpr uint32_t ROWS = 64, PERIOD_US = ROWS * (SNAKE_ROW_US + SNAKE_BLANK_US) + SNAKE_BACK_US;
                   Program p;
                   p.aim.target = Target::angle(directionOf(765, WIDE_ROW_PX));
                   p.shape = Shape::snake(ROWS, SNAKE_ROW_US, SNAKE_BLANK_US, SNAKE_BACK_US, DEG, DEG);
                   p.fastestPeriodUs = PERIOD_US;
                   p.phaseAnchorNs = rig.now() + 30 * MS;
                   rig.scan(0, p);
                   rig.world.run(5 * PERIOD_US * US);
                   report.say("%s", leftOf(rig).laps.c_str());
                   report.expect(leftOf(rig).laps == "streamed", "it is %s", leftOf(rig).laps.c_str());
                   expectQuiet(rig, report, from);
                 }});
}

// ---- an edit moves the phase by what it says ------------------------------------------------

// Where the windows of `cameras` opened, µs of the period past `anchor` as the
// scan's own clock tells it: `base` + the host's time since.
struct Phases {
  double least = 1e18, most = -1e18;
  size_t count = 0;
};
Phases phasesOf(Rig &rig, size_t from, uint8_t cameras, uint32_t everyUs, double originUs) {
  Phases out;
  for (const auto *x : since(rig, from, [&](const ExposureRecord &r) { return r.cameras == cameras && statusOf(r) == "Ok"; })) {
    const double at = std::remainder(double(x->plannedOpenUs) - originUs, double(everyUs));
    out.least = std::min(out.least, at), out.most = std::max(out.most, at);
    out.count++;
  }
  return out;
}

struct Anchored {
  Rig &rig;
  uint64_t requests[2] = {0, 0};
  // Scans eye `e` anchored at `anchorNs`, or where `carry` moves that;
  // exposed 500 µs into each sweep. Answers the anchor.
  int64_t scan(int e, uint32_t periodUs, int64_t anchorNs, std::optional<Program::Carry> carry = {}) {
    Program p = sawtooth(directionOf(745, WIDE_ROW_PX), periodUs, 1, 90);
    p.phaseAnchorNs = anchorNs;
    p.carry = carry;
    const ScanTiming t = rig.scan(e, p, &anchorNs);
    sweepUs[e] = t.sweeps.at(0).start_us + 500;
    expose(e, periodUs, anchorNs);
    return anchorNs;
  }
  void expose(int e, uint32_t periodUs, int64_t anchorNs) {
    ExposeRequest r;
    r.cameras = e ? CAMERA_R : CAMERA_L;
    r.pulseUs = SCAN_PULSE_US;
    r.everyUs = periodUs;
    r.atNs = nextSlot(anchorNs + int64_t(sweepUs[e]) * US, int64_t(periodUs) * US, rig.now() + 30 * MS);
    r.throughTransfers = true;
    if (requests[e])
      r.replaces = {requests[e]};
    requests[e] = rig.stream().expose(r);
  }
  uint32_t sweepUs[2] = {0, 0};
};

// What the owner's eye compares a scan with: an emitter that sweeps on a clock
// of its own, 20 ppm off the host's, and takes a new period at `editNs`.
struct Emitter {
  static constexpr double PPM = 20;
  int64_t editNs = 0;
  uint32_t beforeUs = SCAN_US, afterUs = SCAN_US;
  // How far through its sweeps it is at host time `atNs`, in periods.
  double phase(int64_t atNs) const {
    return double(atNs - editNs) / 1e3 * (1 + PPM * 1e-6) / (atNs < editNs ? beforeUs : afterUs);
  }
};
// Where in the emitter's sweep the scan of `cameras` begins, in periods,
// averaged over the windows opened in [from, until).
double againstEmitter(Rig &rig, const Emitter &emitter, uint8_t cameras, double intoUs, int64_t from, int64_t until) {
  double x = 0, y = 0;
  for (const auto *r : since(rig, 0, [&](const ExposureRecord &r) {
         return r.cameras == cameras && statusOf(r) == "Ok" && r.triggerNs >= from && r.triggerNs < until; })) {
    const double at = 2 * M_PI * emitter.phase(r->triggerNs - int64_t(intoUs * 1e3));
    x += std::cos(at), y += std::sin(at);
  }
  return std::atan2(y, x) / (2 * M_PI);
}

// Minutes of clocks drifting apart, then an edit: the windows, and with them the
// sweeps (the residuals), move by the edit and by nothing else. `edit` answers
// the new anchor and period.
struct AfterDrift {
  int64_t anchorNs;
  uint32_t periodUs;
  // From here the phase goes on under the new period.
  std::optional<Program::Carry> carry;
};
void anchoredEdit(Rig &rig, Report &report, uint8_t eyes, const std::function<AfterDrift(int64_t now, int64_t anchor)> &edit) {
  rig.strobes(SCAN_PULSE_US);
  const int64_t anchor = rig.now() + 30 * MS;
  Anchored a{rig};
  for (int e = 0; e < 2; e++)
    a.scan(e, SCAN_US, anchor);
  rig.world.run(SEC);
  const auto first = since(rig, 0, [](const ExposureRecord &r) { return r.cameras == CAMERA_L && statusOf(r) == "Ok"; });
  if (first.empty())
    return report.expect(false, "nothing exposed");
  // The controller's time of the anchor, from the first window.
  const double originUs = double(first[0]->plannedOpenUs) - double(a.sweepUs[0]);
  rig.world.run(60 * SEC);
  AfterDrift to = edit(rig.now(), anchor);
  const Emitter emitter{rig.now(), SCAN_US, to.periodUs};
  const uint32_t intoUs[2] = {a.sweepUs[0], a.sweepUs[1]};
  // The second eye joins the first at its new anchor.
  for (int e = 0; e < 2; e++)
    if (eyes & (1 << e))
      to.anchorNs = a.scan(e, to.periodUs, to.anchorNs, std::exchange(to.carry, {}));
    else
      a.expose(e, SCAN_US, anchor);
  rig.world.run(500 * MS);
  const Mark from = mark(rig);
  rig.world.run(SEC);
  for (int e = 0; e < 2; e++) {
    const bool edited = eyes & (1 << e);
    const uint32_t every = edited ? to.periodUs : SCAN_US;
    const double origin = originUs + (edited ? double(to.anchorNs - anchor) / 1e3 : 0) + a.sweepUs[e];
    const Phases p = phasesOf(rig, from.exposures, e ? CAMERA_R : CAMERA_L, every, origin);
    double residual = 0;
    for (const auto *x : since(rig, from.exposures, [&](const ExposureRecord &r) { return r.cameras == (e ? CAMERA_R : CAMERA_L); }))
      residual = std::max(residual, x->eyes[e].residualRad * 1e6);
    report.say("%c %s: %zu windows %.0f to %.0f us off, residual %.0f urad", "LR"[e], edited ? "edited" : "kept", p.count, p.least, p.most, residual);
    report.expect(p.count > 20, "eye %d starved", e);
    report.expect(p.least > -5 && p.most < 5, "eye %d slipped", e);
    if (edited && to.periodUs != SCAN_US) {
      const uint8_t camera = e ? CAMERA_R : CAMERA_L;
      const double moved = std::remainder(againstEmitter(rig, emitter, camera, a.sweepUs[e], emitter.editNs + 50 * MS, emitter.editNs + 250 * MS) -
                                          againstEmitter(rig, emitter, camera, intoUs[e], emitter.editNs - 200 * MS, emitter.editNs), 1.0);
      report.say("moved %.4f periods against the emitter;", moved);
      report.expect(std::fabs(moved) < 0.01, "eye %d jumped against the emitter", e);
    }
  }
  expectQuiet(rig, report, from, false);
}

void addAnchors(std::vector<Scenario> &out) {
  const auto add = [&](const std::string &name, uint8_t eyes, std::function<AfterDrift(int64_t, int64_t)> edit, double ppm = 50) {
    out.push_back({"drift/" + name, {.eyes = MIRROR_LINK_EYES, .costs = {.driftPpm = ppm}},
                   [=](Rig &rig, Report &report) { anchoredEdit(rig, report, eyes, edit); }});
  };
  for (const auto &[who, eyes] : {std::pair("one", uint8_t(LEFT)), std::pair("both", uint8_t(LEFT | RIGHT))}) {
    // 50 to 40 Hz with the clocks 30 ms apart, as after 10 minutes of 50 ppm.
    add(std::string("frequency-") + who, eyes, [](int64_t, int64_t anchor) {
      constexpr uint32_t TO_US = 25'000;
      return AfterDrift{anchor, TO_US, Program::Carry{SCAN_US, TO_US}};
    }, 500);
    add(std::string("phase-trim-") + who, eyes, [](int64_t, int64_t anchor) { return AfterDrift{anchor + 700 * US, SCAN_US}; });
    add(std::string("lock-step-") + who, eyes, [](int64_t now, int64_t anchor) {
      return AfterDrift{nextSlot(anchor, SCAN_US * US, now) - 40 * US, SCAN_US};
    });
  }
  // Edits of one eye, accepted or refused, leave the other's phase alone.
  out.push_back({"drift/other-eye-edited", {.eyes = MIRROR_LINK_EYES, .costs = {.driftPpm = 50}}, [](Rig &rig, Report &report) {
                   anchoredEdit(rig, report, LEFT, [&rig](int64_t, int64_t anchor) {
                     for (int k = 1; k <= 3; k++) {
                       Program p = dragged(745, 1, 90, true);
                       p.phaseAnchorNs = anchor + k * 100 * US;
                       rig.scan(0, p);
                       rig.world.run(33 * MS);
                     }
                     return AfterDrift{anchor + 300 * US, SCAN_US};
                   });
                 }});
}

// ---- searches off the caller's thread -------------------------------------------------------

// A scan of both eyes searched for while `newer` comes in the middle of it.
struct Search {
  Refusal answer;
  Program programs[2];
};
Search searchDuring(Rig &rig, uint8_t eyes, const std::function<void()> &newer) {
  Search s;
  for (Program &p : s.programs) {
    p = dragged(745, 0.8, 90, false);
    p.kind = Program::Kind::Scan;
  }
  const Motion::Stream::Claim claim = rig.stream().claim(eyes);
  rig.world.meanwhile = newer;
  s.answer = *rig.stream().scan(claim, s.programs, Motion::Stream::Find::Search);
  return s;
}

void addSearches(std::vector<Scenario> &out) {
  const auto add = [&](const std::string &name, std::function<void(Rig &, Report &)> run) {
    out.push_back({"search/" + name, {.eyes = MIRROR_LINK_EYES}, std::move(run)});
  };
  const auto programs = [](Rig &rig) {
    const Metrics m = rig.stream().probe();
    const auto of = [](const LaneMetrics &l) { return l.state == "idle" ? l.state : l.program; };
    return of(m.lanes[0]) + "/" + of(m.lanes[1]);
  };
  // Whether both commands hold one pose for the next 60 ms.
  const auto still = [](Rig &rig) {
    const auto first = rig.stream().poseAt(rig.now());
    for (int i = 0; i < 20; i++) {
      rig.world.run(3 * MS);
      const auto pose = rig.stream().poseAt(rig.now());
      for (int e = 0; e < 2; e++)
        if (first && pose && std::hypot(pose->eyes[e].d.x - first->eyes[e].d.x, pose->eyes[e].d.y - first->eyes[e].d.y) > 1)
          return false;
    }
    return true;
  };
  add("known", [=](Rig &rig, Report &report) {
    Program p[2] = {dragged(745, 1, 90, false), dragged(745, 1, 90, false)};
    p[0].kind = p[1].kind = Program::Kind::Scan;
    const auto missed = rig.stream().scan(rig.stream().claim(LEFT), p, Motion::Stream::Find::Known);
    rig.world.run(200 * MS);
    const std::string before = programs(rig);
    report.expect(rig.stream().prepareScan(LEFT, p).fault == Fault::None, "refused");
    const auto found = rig.stream().scan(rig.stream().claim(LEFT), p, Motion::Stream::Find::Known);
    rig.world.run(200 * MS);
    report.say("never found: %s; found: %s", before.c_str(), programs(rig).c_str());
    report.expect(!missed && before == "follow/follow", "an unknown scan changed the lanes");
    report.expect(found && found->fault == Fault::None && programs(rig) == "scan/follow", "a known scan did not start");
  });
  const struct {
    const char *name;
    std::function<void(Rig &)> run;
    const char *left;
    bool rests;
  } newer[] = {
      {"halt", [](Rig &rig) { rig.stream().halt(); }, "idle/idle", true},
      {"halt-one", [](Rig &rig) { rig.stream().halt(LEFT); }, "idle/scan", false},
      {"hold", [](Rig &rig) { rig.stream().hold(LEFT | RIGHT); }, nullptr, true},
      {"follow", [](Rig &rig) { rig.home(); }, "follow/follow", true},
      {"follow-one", [](Rig &rig) { rig.follow(LEFT, directionOf(765, WIDE_ROW_PX)); }, "follow/scan", false},
      {"scan", [](Rig &rig) { rig.scan(0, dragged(745, 0.5, 90, false)), rig.scan(1, dragged(745, 0.5, 90, false)); }, "scan/scan", false},
      {"visits", [](Rig &rig) { 
         VisitRequest v;
         v.aim.target = Target::direction(directionOf(765, WIDE_ROW_PX));
         v.dwellUs = 5000;
         rig.stream().visits({v}, true);
       }, "tour/tour", true},
  };
  for (const auto &n : newer)
    add(std::string("then-") + n.name, [=](Rig &rig, Report &report) {
      const bool one = std::strstr(n.name, "-one");
      const uint64_t revision = rig.stream().probe().lanes[1].revision;
      const Search s = searchDuring(rig, LEFT | RIGHT, [&] { n.run(rig); });
      rig.world.run(SEC);
      const Metrics m = rig.stream().probe();
      report.say("%s, then %s", s.answer.superseded ? "superseded" : "started", programs(rig).c_str());
      report.expect(s.answer.superseded != one, "%s", s.answer.superseded ? "dropped for both eyes" : "not dropped");
      report.expect(!n.left || programs(rig) == n.left, "it flies %s", programs(rig).c_str());
      report.expect(!n.rests || still(rig), "it moves");
      report.expect(std::strcmp(n.name, "scan") || m.lanes[1].revision == revision + 1, "it started twice");
    });
  add("then-close", [=](Rig &rig, Report &report) {
    const Search s = searchDuring(rig, LEFT | RIGHT, [&] { rig.world.close(); });
    rig.world.run(500 * MS);
    report.say("%s", s.answer.superseded ? "superseded" : "started");
    report.expect(s.answer.superseded && rig.world.atRest(), "it moves");
  });
  // A halted eye moves only on a command issued after the halt, whether a
  // visit list was still searched for or on trial then.
  for (const uint8_t eye : {uint8_t(LEFT), uint8_t(RIGHT)})
    for (const char *when : {"searched", "on-trial", "accepted"})
      add(std::string("visits-") + when + "-then-halt-" + (eye == LEFT ? "L" : "R"), [=](Rig &rig, Report &report) {
        std::vector<VisitRequest> list(1);
        list[0].aim.target = Target::direction(directionOf(745, WIDE_ROW_PX));
        list[0].shape = strip(CODE_US, 0.4 * DEG, 0);
        list[0].dwellUs = CODE_US;
        const bool searched = !std::strcmp(when, "searched");
        const Motion::Stream::Claim claim = rig.stream().claim(LEFT | RIGHT);
        if (searched)
          rig.world.meanwhile = [&] { rig.stream().halt(eye); };
        const Refusal answer = *rig.stream().visits(claim, list, true, {}, Motion::Stream::Find::Search);
        if (!searched) {
          if (!std::strcmp(when, "on-trial"))
            rig.world.run(2 * MS);
          rig.stream().halt(eye);
        }
        rig.world.run(SEC);
        report.say("%s, then %s", answer.superseded ? "superseded" : "started", programs(rig).c_str());
        report.expect(answer.superseded == searched, "answered otherwise");
        const Metrics m = rig.stream().probe();
        report.expect(m.lanes[eye == LEFT ? 0 : 1].state == "idle" && programs(rig).find("tour") == std::string::npos && still(rig), "it moves");
      });
  // Commands every 100 us around the time the planner halts by itself: the
  // last it accepted before then waits in the inbox behind the halt.
  out.push_back({"search/accepted-as-host-goes-stale", {.eyes = MIRROR_LINK_EYES, .costs = {.readNs = 60 * US}},
                 [=](Rig &rig, Report &report) {
                   rig.responsive = false;
                   std::function<void()> command = [&] {
                     if (std::any_of(rig.faults.begin(), rig.faults.end(), [](const FaultRecord &f) { return f.kind == "hostStale"; }))
                       return;
                     rig.follow(LEFT | RIGHT, directionOf(765, WIDE_ROW_PX));
                     rig.world.at(rig.now() + 100 * US, command);
                   };
                   rig.world.at(rig.now() + 1450 * MS, command);
                   rig.world.run(2500 * MS);
                   rig.responsive = true;
                   rig.stream().hostAlive();
                   rig.world.run(SEC);
                   report.say("then %s", programs(rig).c_str());
                   report.expect(programs(rig) == "idle/idle" && still(rig), "it moves");
                 }});
  add("then-host-stale", [=](Rig &rig, Report &report) {
    rig.responsive = false;
    const Search s = searchDuring(rig, LEFT | RIGHT, [&] { rig.world.run(2 * SEC); });
    rig.responsive = true;
    rig.stream().hostAlive();
    rig.world.run(SEC);
    report.say("%s, then %s", s.answer.superseded ? "superseded" : "started", programs(rig).c_str());
    report.expect(s.answer.superseded && programs(rig) == "idle/idle" && still(rig), "it moves");
  });
  add("then-calibration", [=](Rig &rig, Report &report) {
    const Search s = searchDuring(rig, LEFT | RIGHT, [&] {
      CalibrationInput c = rig.calibration;
      for (EyeModel &eye : c.eyes)
        eye = S23_EYES[&eye - c.eyes];
      rig.stream().setCalibration(c);
    });
    rig.world.run(SEC);
    const uint64_t generation = s.programs[0].prepared ? s.programs[0].prepared->generation : 0;
    report.say("drawn for calibration %d, then %s", int(generation), programs(rig).c_str());
    report.expect(generation == 2 && programs(rig) == "scan/scan", "drawn for the old calibration");
  });
  out.push_back({"search/track-moves-on", {}, [=](Rig &rig, Report &report) {
                   const auto at = [&](double x) {
                     TrackInput t;
                     t.direction = directionOf(x, WIDE_ROW_PX);
                     t.atNs = rig.now();
                     rig.stream().setTrack(1, t);
                   };
                   at(765);
                   rig.world.run(20 * MS);
                   std::vector<VisitRequest> list(1);
                   list[0].aim.track = 1;
                   list[0].shape = strip(CODE_US, 0.4 * DEG, 0);
                   list[0].dwellUs = CODE_US;
                   const Motion::Stream::Claim claim = rig.stream().claim(LEFT | RIGHT);
                   at(1000);
                   const Refusal answer = *rig.stream().visits(claim, list, true, {}, Motion::Stream::Find::Search);
                   at(765);
                   rig.world.run(300 * MS);
                   report.say("%s, then %s", answer.fault == Fault::None ? "started" : faultName(answer.fault), programs(rig).c_str());
                   report.expect(answer.fault == Fault::None && programs(rig) == "tour/tour",
                                 "refused for where the track went meanwhile");
                 }});
  add("exposed-meanwhile", [=](Rig &rig, Report &report) {
    rig.strobes(SCAN_PULSE_US);
    const Mark from = mark(rig);
    Program p[2] = {dragged(745, 1, 90, false), dragged(745, 1, 90, false)};
    p[0].kind = p[1].kind = Program::Kind::Scan;
    const Motion::Stream::Claim claim = rig.stream().claim(LEFT);
    ExposeRequest r;
    r.cameras = CAMERA_L;
    r.pulseUs = SCAN_PULSE_US;
    r.everyUs = SCAN_US;
    r.atNs = rig.now() + 50 * MS;
    r.throughTransfers = true;
    rig.stream().expose(r);
    rig.world.run(600 * MS);
    const size_t before = rig.exposures.size() - from.exposures;
    rig.stream().scan(claim, p, Motion::Stream::Find::Search);
    rig.world.run(SEC);
    const auto own = since(rig, from.exposures, [](const ExposureRecord &) { return true; });
    report.say("%zu before the scan, %s in all, longest gap %.0f us", before, listed(statuses(own)).c_str(), longestGapUs(own));
    report.expect(before > 20 && longestGapUs(own) < 1.5 * SCAN_US, "the exposures waited for the search");
    report.expect(programs(rig) == "scan/follow", "%s", programs(rig).c_str());
    expectQuiet(rig, report, from, false);
  });
}

// Both eyes follow a still track; its next samples move and are stamped a day
// ahead of the host clock, then as they should be.
void stampedAhead(Rig &rig, Report &report) {
  constexpr uint32_t TRACK = 1;
  const auto sample = [&](int64_t aheadNs, double xPx = 900, double velocity = 0.05) {
    TrackInput t;
    t.direction = directionOf(xPx, WIDE_ROW_PX);
    t.velocity = {velocity, 0};
    t.atNs = rig.now() + aheadNs;
    t.maxAgeUs = 150'000;
    rig.stream().setTrack(TRACK, t);
  };
  const auto leftVolts = [&] { return rig.stream().poseAt(rig.now())->eyes[0].d.x / Protocol::Limits::D_PER_VOLT; };
  const auto feed = [&](int64_t aheadNs, double &least, double &most) {
    for (int i = 0; i < 60; i++) {
      sample(aheadNs);
      rig.world.run(16 * MS);
      least = std::min(least, leftVolts()), most = std::max(most, leftVolts());
    }
  };
  sample(0, 765, 0);
  Aim aims[2];
  aims[0].track = aims[1].track = TRACK;
  report.expect(rig.stream().follow(LEFT | RIGHT, aims).fault == Fault::None, "the follow is refused");
  rig.world.run(500 * MS);
  const double home = leftVolts();
  double least = home, most = home;
  feed(24 * 3600 * SEC, least, most);
  report.say("ahead: %.3f to %.3f V from %.3f V", least, most, home);
  report.expect(most - least < 0.01, "the eye moved %.2f V", most - least);
  std::map<std::string, int> faults;
  for (const FaultRecord &f : rig.faults)
    faults[f.kind + "/" + f.detail]++;
  report.say("faults %s", listed(faults).c_str());
  report.expect(rig.faults.size() == 1 && rig.faults[0].kind == "trackAhead" && rig.faults[0].seq == TRACK,
                "not one trackAhead fault");

  feed(0, least, most);
  report.say("on time: at %.3f V", leftVolts());
  report.expect(std::fabs(leftVolts() - home) > 1, "the track on time does not fly");
  report.expect(rig.faults.size() == 1, "a fault on time");
  sample(24 * 3600 * SEC);
  rig.world.run(16 * MS);
  report.expect(rig.faults.size() == 2, "the next episode tells nothing");
}

// Both eyes, on a range that is the controller's own clamp, go to the edge of it
// and from corner to corner.
void toTheEdge(Rig &rig, Report &report) {
  const auto volts = [&](int e) { return rig.stream().poseAt(rig.now())->eyes[e].d / Protocol::Limits::D_PER_VOLT; };
  double slowest = 0, off = 0;
  for (const Vec2 to : {Vec2{0, 0}, Vec2{1, 0}, Vec2{0, 0}, Vec2{0, 1}, Vec2{-1, -1}, Vec2{1, 1}}) {
    Aim aims[2];
    Vec2 at[2];
    for (int e = 0; e < 2; e++)
      at[e] = to * rig.stream().probe().lanes[e].edgeVolts, aims[e].target = Target::volts(at[e]);
    report.expect(rig.stream().follow(LEFT | RIGHT, aims).fault == Fault::None, "the follow is refused");
    const int64_t asked = rig.now();
    while (rig.now() < asked + 3 * SEC && std::max(peak(volts(0) - at[0]), peak(volts(1) - at[1])) > 0.05)
      rig.world.run(MS);
    slowest = std::max(slowest, double(rig.now() - asked) / 1e6);
    rig.world.run(200 * MS);
    off = std::max({off, peak(volts(0) - at[0]), peak(volts(1) - at[1])});
  }
  report.say("edge at %.3f V: there within %.0f ms, at rest %.3f V off, faults %zu", rig.stream().probe().lanes[0].edgeVolts,
             slowest, off, rig.faults.size());
  report.expect(slowest < 120 && off < 0.05 && rig.faults.empty(), "slow, off it, or a fault");
}

// A still target inside, at and past the edge, on one axis and on both, is flown
// as far as the edge, the answer says how far short, and the program keeps it:
// asked under a narrower calibration, it goes on to the wider one's edge.
void pastTheEdge(Rig &rig, Report &report) {
  const double edge = rig.stream().probe().lanes[0].edgeVolts;
  const auto rests = [&](Vec2 asked, double at) {
    rig.world.run(500 * MS);
    const Vec2 to{std::clamp(asked.x, -at, at), std::clamp(asked.y, -at, at)};
    double off = 0;
    for (const auto &eye : rig.stream().poseAt(rig.now())->eyes)
      off = std::max(off, peak(eye.d / Protocol::Limits::D_PER_VOLT - to));
    report.say("asked %.1f, %.1f V: rests %.3f V off", asked.x, asked.y, off);
    report.expect(off < 0.05, "not at the target or its edge");
  };
  const Vec2 targets[] = {{40, -40}, {edge, -edge}, {edge + 30, 10}, {-10, -edge - 30}, {edge + 5, edge + 60}};
  for (const Vec2 asked : targets) {
    Aim aims[2];
    aims[0].target = aims[1].target = Target::volts(asked);
    const Followed answer = rig.stream().follow(LEFT | RIGHT, aims);
    const Vec2 past = asked - Vec2{std::clamp(asked.x, -edge, edge), std::clamp(asked.y, -edge, edge)};
    report.expect(answer.fault == Fault::None, "the follow is refused");
    report.expect(std::max(peak(answer.shortVolts[0] - past), peak(answer.shortVolts[1] - past)) < 1e-3, "a wrong shortfall");
    rests(asked, edge);
  }
  rig.home();
  rig.world.run(500 * MS);
  // As a mirror record of 60 V makes it.
  CalibrationInput narrow = rig.calibration;
  for (int e = 0; e < 2; e++) {
    narrow.controllerRange[e] = int16_t(60 * Protocol::Limits::D_PER_VOLT);
    for (auto &profile : narrow.limits)
      profile[e].range_d = narrow.controllerRange[e];
  }
  rig.stream().setCalibration(narrow);
  rig.world.run(500 * MS);
  Aim aims[2];
  aims[0].target = aims[1].target = Target::volts(targets[4]);
  report.expect(rig.stream().follow(LEFT | RIGHT, aims).fault == Fault::None, "the follow is refused");
  const double nearer = rig.stream().probe().lanes[0].edgeVolts;
  report.expect(nearer < 60, "the edge is not the narrower one's");
  rests(targets[4], nearer);
  rig.stream().setCalibration(rig.calibration);
  rests(targets[4], edge);
  report.expect(rig.faults.empty(), "%zu faults", rig.faults.size());
}

// The shortfall of a setpoint between the edge and the range, which a source's
// link takes: it ends with every stop, the planner's own too, and a setpoint
// claimed before the stop does not bring it back.
void linkedPastTheEdge(Rig &rig, Report &report) {
  constexpr uint8_t BOTH = LEFT | RIGHT;
  Motion::Stream &s = rig.stream();
  const double edge = s.probe().lanes[0].edgeVolts, past = 0.02;
  Aim aims[2];
  aims[0].target = aims[1].target = Target::volts({edge + past, 0});
  const auto shortOf = [&](const char *when, double left, double right) {
    const Vec2 l = s.shortfall(0), r = s.shortfall(1);
    report.expect(peak(l - Vec2{left, 0}) < 1e-3 && peak(r - Vec2{right, 0}) < 1e-3, "%s: short by %.3f and %.3f V", when, l.x, r.x);
  };
  const auto linked = [&] { report.expect(s.follow(s.joining(BOTH), aims).fault == Fault::None, "the setpoint is refused"); };
  for (const bool hold : {false, true})
    for (const uint8_t eyes : {LEFT, BOTH}) {
      linked();
      shortOf("linked", past, past);
      const Motion::Stream::Claim before = s.joining(BOTH);
      hold ? s.hold(eyes) : s.halt(eyes);
      const double right = eyes & RIGHT ? 0 : past;
      shortOf("stopped", 0, right);
      s.follow(before, aims);
      shortOf("a setpoint from before the stop", 0, right);
      rig.world.run(200 * MS);
      rig.home();
      rig.world.run(200 * MS);
    }
  linked();
  rig.world.run(200 * MS);
  shortOf("before the host goes stale", past, past);
  report.expect(rig.faults.empty(), "a fault");
  rig.responsive = false;
  rig.world.runUntil([&] { return !rig.faults.empty(); }, 3 * SEC);
  report.expect(!rig.faults.empty() && rig.faults[0].kind == "hostStale", "no hostStale fault");
  shortOf("the host stale", 0, 0);
}

// A follow is judged by the profile last asked for, before the planner took it.
void judgedByTheProfileAskedFor(Rig &rig, Report &report) {
  Motion::Stream &s = rig.stream();
  const double lifted = s.probe().lanes[0].edgeVolts;
  Aim aims[2];
  aims[0].target = aims[1].target = Target::volts({lifted + 10, 0});
  s.setProfile(Profile::Baseline);
  report.expect(s.probe().lanes[0].edgeVolts == lifted, "the planner took the profile at the call");
  const double flown = lifted + 10 - s.follow(LEFT | RIGHT, aims).shortVolts[0].x;
  // The controller, still lifted, says so.
  rig.world.run(500 * MS);
  const double after = lifted + 10 - s.shortfall(0).x;
  report.say("edge at %.3f V lifted, %.3f V asked baseline, %.3f V once the controller says lifted", lifted, flown, after);
  report.expect(flown < lifted - 0.005 && flown > lifted - 0.05, "not judged by the baseline");
  report.expect(std::abs(after - lifted) < 1e-3, "not judged by the profile the controller has");
}

// A track's sample that is not finite is refused at the door, named once.
void brokenTrack(Rig &rig, Report &report) {
  const auto sample = [&](double x, double velocity, double distanceMm) {
    TrackInput t;
    t.direction = {x, 0};
    t.velocity = {velocity, 0};
    t.distanceMm = distanceMm;
    t.atNs = rig.now();
    t.maxAgeUs = 150'000;
    rig.stream().setTrack(1, t);
    rig.world.run(10 * MS);
  };
  Aim aims[2];
  aims[0].track = aims[1].track = 1;
  sample(0.01, 0, PARALLEL);
  report.expect(rig.stream().follow(LEFT | RIGHT, aims).fault == Fault::None, "the follow is refused");
  rig.world.run(100 * MS);
  report.expect(rig.faults.empty(), "a fault");
  sample(NAN, 0, 1000);
  sample(0.01, NAN, 1000);
  sample(0.01, 0, NAN);
  report.expect(rig.faults.size() == 1 && rig.faults[0].kind == "trackNotFinite" && rig.faults[0].seq == 1, "not named once");
  sample(0.01, 0, PARALLEL);
  sample(0.01, 0, NAN);
  report.expect(rig.faults.size() == 2, "not named anew after a good one");
  for (const auto &lane : rig.stream().probe().lanes)
    report.expect(lane.program == "follow", "it flies %s", lane.program.c_str());
}

// Both eyes, away from the centre, follow a track whose every sample is stamped
// a day ahead of the host clock, so none is taken; then one on time.
void followsNothing(Rig &rig, Report &report) {
  constexpr uint32_t TRACK = 1;
  const auto sample = [&](int64_t aheadNs) {
    TrackInput t;
    t.direction = directionOf(900, WIDE_ROW_PX);
    t.velocity = {0.05, 0};
    t.atNs = rig.now() + aheadNs;
    t.maxAgeUs = 150'000;
    rig.stream().setTrack(TRACK, t);
  };
  const auto volts = [&](int e) { return rig.stream().poseAt(rig.now())->eyes[e].d / Protocol::Limits::D_PER_VOLT; };
  rig.home();
  rig.world.run(500 * MS);
  const Vec2 home[2] = {volts(0), volts(1)};
  report.expect(peak(home[0]) > 1 && peak(home[1]) > 1, "an eye starts at 0 V, where holding shows nothing");
  Aim aims[2];
  aims[0].track = aims[1].track = TRACK;
  report.expect(rig.stream().follow(LEFT | RIGHT, aims).fault == Fault::None, "the follow is refused");
  double moved = 0;
  for (int i = 0; i < 60; i++) {
    sample(24 * 3600 * SEC);
    for (int k = 0; k < 16; k++) {
      rig.world.run(MS);
      for (int e = 0; e < 2; e++)
        moved = std::max(moved, peak(volts(e) - home[e]));
    }
  }
  report.say("no sample taken: moved %.4f V from %.2f and %.2f V", moved, home[0].x, home[1].x);
  report.expect(moved < 0.01, "an eye moved %.2f V", moved);

  sample(0);
  rig.world.run(300 * MS);
  report.say("first sample: at %.2f and %.2f V", volts(0).x, volts(1).x);
  report.expect(peak(volts(0) - home[0]) > 1 && peak(volts(1) - home[1]) > 1, "the first sample does not fly");
}

} // namespace

std::vector<Scenario> scenarios() {
  std::vector<Scenario> out;
  out.push_back({"track/stamped-ahead", {}, stampedAhead});
  out.push_back({"track/no-sample", {}, followsNothing});
  addStalls(out);
  addRangeEdge(out);
  addAppTours(out);
  addScans(out);
  for (const int points : {2, 5})
    out.push_back({"104/" + std::to_string(points) + "-point", {},
                   [points](Rig &rig, Report &report) { tourJumps(rig, report, points); }});
  for (const int targets : {1, 2})
    out.push_back({"106/" + std::to_string(targets) + "-target", {},
                   [targets](Rig &rig, Report &report) { visitPhase(rig, report, targets); }});
  static const Drag drags[] = {
      {"centre", [](double k, bool keep) { return dragged(745 + 40 * k, 1, 90, keep); }},
      {"size", [](double k, bool keep) { return dragged(745, 1 - 0.3 * k, 90, keep); }},
      {"axis", [](double k, bool keep) { return dragged(745, 1, 90 + 30 * k, keep); }},
      {"stalled", [](double k, bool keep) { return dragged(745, 1 - 0.3 * k, 90, keep); }, true},
  };
  for (const Drag &drag : drags)
    out.push_back({std::string("107/") + drag.name, {.eyes = MIRROR_LINK_EYES},
                   [&drag](Rig &rig, Report &report) { dragScan(rig, report, drag); }});
  for (const auto &[requests, horizonUs] : {std::pair{1u, uint64_t(168'000)}, std::pair{32u, uint64_t(120'000)}})
    out.push_back({"exposures/windows-missed-" + std::to_string(requests), {.eyes = MIRROR_LINK_EYES},
                   [requests, horizonUs](Rig &rig, Report &report) { windowsMissed(rig, report, requests, horizonUs); }});
  out.push_back({"107/burst", {.eyes = MIRROR_LINK_EYES}, burstOfEdits});
  out.push_back({"108/edits", {}, tourEdits});
  for (const auto &[name, ampDeg] : {std::pair("1", 1.0), std::pair("1.22", 1.22), std::pair("1.5", 1.5)})
    out.push_back({std::string("109/") + name, {.eyes = MIRROR_LINK_EYES},
                   [ampDeg = ampDeg](Rig &rig, Report &report) { settledEdit(rig, report, ampDeg); }});
  out.push_back({"edge/170", {.rangeVolts = 170}, toTheEdge});
  out.push_back({"edge/past", {.rangeVolts = 170}, pastTheEdge});
  out.push_back({"edge/past-baseline", {.profile = Profile::Baseline, .rangeVolts = 170}, pastTheEdge});
  out.push_back({"edge/linked", {.rangeVolts = 170}, linkedPastTheEdge});
  out.push_back({"edge/asked-profile", {}, judgedByTheProfileAskedFor});
  out.push_back({"track/not-finite", {}, brokenTrack});
  out.push_back({"110/noisy-strip", {.eyes = RAW_EYES, .rangeVolts = 120}, noisyStrip});
  addDisturbances(out);
  addDyingHosts(out);
  out.push_back({"drift/edit", {.eyes = MIRROR_LINK_EYES, .costs = {.driftPpm = 50}}, editAfterDrift});
  addLaps(out);
  addAnchors(out);
  addSearches(out);
  addLateSetpoints(out);
  return out;
}

} // namespace Virtual
