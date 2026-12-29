// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// The units of the core's motion stream, each held to its one rule in
// docs/spec/orchestration/motion-stream.md, on times the test sets.
#include <stdexcept>
#include <string>
#include <thread>
#include <set>
#include <mutex>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <random>
#include <vector>

#include "EyeServo.h"
#include "Vergence.h"
#include "Crew.h"
#include "MarkerServo.h"
#include "MotionClock.h"
#include "MotionFeeder.h"
#include "Aravis/FrameHomography.h"
#include "MotionClaims.h"
#include "MotionJournal.h"
#include "MotionLimits.h"
#include "MotionPlanner.h"
#include "MotionRecords.h"
#include "MotionRepair.h"
#include "MotionTriggers.h"
#include "motion-rig.h"

using namespace Motion;
using Controller::Failure;
using Protocol::Status;

static int failures = 0, checks = 0;
#define EXPECT(cond)                                                           \
  do {                                                                         \
    checks++;                                                                  \
    if (!(cond)) {                                                             \
      failures++;                                                              \
      printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #cond);                    \
    }                                                                          \
  } while (0)

constexpr int64_t MS = 1'000'000;

static Segment flat(uint16_t us, int16_t x) { return {us, x, 0, x, 0, x, 0}; }

static Replacement motion(uint32_t firstSeq, uint64_t atUs, size_t segments, int16_t x = 0) {
  return {firstSeq, atUs, {x, 0}, std::vector<Segment>(segments, flat(1000, x))};
}

static Controller::Response answer(Failure failure, Status status = Status::Ok) {
  Controller::Response r;
  r.failure = failure;
  r.status = status;
  return r;
}

static void reserve() {
  Reserve r(10'000);
  EXPECT(r.us(0) == 15'000);
  r.served(1000 * MS);
  r.served(1040 * MS);
  r.replied(1030 * MS, 1040 * MS);
  EXPECT(std::fabs(r.us(1040 * MS) - 75'000) < 1);
  EXPECT(std::fabs(r.us(1040 * MS + 10'000 * MS) - 67'500) < 1); // the reply's half is gone
  r.excuse(1500 * MS);
  r.served(1501 * MS);
  EXPECT(r.stallUs() < 40'001 && !r.outlasted());
  r.served(1701 * MS);
  EXPECT(r.outlasted() && r.us(1701 * MS) == 150'000);
}

// Two grants wait in the queue: a STATE read before the second overrides neither.
static void askedProfile() {
  AskedProfile p;
  p.ask(Profile::Baseline, 10);
  p.ask(Profile::Lifted, 20);
  EXPECT(!p.reported(Profile::Baseline, 15) && p.now() == Profile::Lifted);
  EXPECT(p.reported(Profile::Baseline, 20) && p.now() == Profile::Baseline);
}

static void claims() {
  constexpr uint8_t BOTH = LEFT | RIGHT;
  // A newer request takes its own eye and leaves the other.
  Claims c;
  const ClaimCounts first = c.claim(BOTH);
  EXPECT(c.newest(BOTH, first) == BOTH && c.newest(LEFT, first) == LEFT);
  const ClaimCounts second = c.claim(LEFT);
  EXPECT(c.newest(BOTH, first) == RIGHT && c.newest(LEFT, second) == LEFT);
  // A native source claims nothing and takes nothing from the newest.
  const ClaimCounts source = c.made();
  EXPECT(c.newest(LEFT, second) == LEFT && c.newest(BOTH, source) == BOTH);

  // What was asked for before the halt stays off its eye, whenever it comes.
  Halts h;
  EXPECT(h.movable(BOTH, first) == BOTH);
  const ClaimCounts halt = c.claim(LEFT);
  h.halt(LEFT, halt);
  EXPECT(h.movable(BOTH, first) == RIGHT && h.movable(LEFT, second) == 0 && h.movable(BOTH, source) == RIGHT);
  // What is asked for after it moves the eye, a source's next setpoint too.
  EXPECT(h.movable(BOTH, c.made()) == BOTH && h.movable(BOTH, c.claim(BOTH)) == BOTH);
  // An older halt that comes late frees nothing.
  h.halt(LEFT, first);
  EXPECT(h.movable(LEFT, second) == 0);
  // A halt of both eyes takes both from a list still on trial.
  const ClaimCounts list = c.claim(BOTH);
  h.halt(BOTH, c.claim(BOTH));
  EXPECT(h.movable(BOTH, list) == 0 && c.newest(BOTH, list) == 0);
}

static void hostGate() {
  HostGate g(250 * MS, 1500 * MS);
  int probes = 0, lost = 0;
  int64_t alive = 1000 * MS;
  // Every 10 ms from `from` to `to`, a host that answers at once or not at all.
  const auto pass = [&](int64_t from, int64_t to, bool answers) {
    for (int64_t t = from; t < to; t += 10) {
      if (g.probes(t * MS, alive)) {
        probes++;
        if (answers)
          alive = t * MS;
      }
      lost += g.lost(t * MS, alive);
    }
  };
  pass(1000, 5000, true);
  EXPECT(probes == 16 && !lost && !g.stale());
  // Unanswered from 5000 on: probed on, and lost once past the limit.
  pass(5000, 6500, false);
  EXPECT(!lost && !g.stale());
  pass(6500, 9000, false);
  EXPECT(lost == 1 && g.stale());
  // One answer lets it back in; the next silence is counted from its own start.
  alive = 9000 * MS;
  pass(9000, 9010, false);
  EXPECT(lost == 1 && !g.stale());
  pass(9010, 10'500, false);
  EXPECT(lost == 1);
  pass(10'500, 11'000, false);
  EXPECT(lost == 2);
}

static void starvedTour() {
  const auto tour = [] { return StarvedTour(50 * MS, 2000 * MS); };
  {
    StarvedTour t = tour();
    EXPECT(!t.ends(10'000 * MS, 0));
    EXPECT(!t.ends(10'040 * MS, 0)); // both lanes tell of the one underrun
    EXPECT(!t.ends(11'000 * MS, 0) && t.ends(12'000 * MS, 0));
    // The next tour is given the same.
    t.ended();
    EXPECT(!t.ends(12'500 * MS, 0) && !t.ends(13'000 * MS, 0) && t.ends(13'500 * MS, 0));
  }
  {
    // However long each restart takes: soon after it is soon enough.
    StarvedTour t = tour();
    EXPECT(!t.ends(10'000 * MS, 0) && !t.ends(15'000 * MS, 13'500 * MS) && t.ends(20'000 * MS, 18'500 * MS));
  }
  {
    // One that flew two seconds clean starts the count over.
    StarvedTour t = tour();
    EXPECT(!t.ends(10'000 * MS, 0) && !t.ends(11'000 * MS, 0) && !t.ends(13'000 * MS, 0));
    EXPECT(!t.ends(14'000 * MS, 0) && t.ends(15'000 * MS, 0));
  }
}

static void restarts() {
  Restarts r(50 * MS, 1000 * MS, 2000 * MS);
  // The first goes at once, and so does one after a clean run.
  EXPECT(r.due(10'000 * MS));
  r.restarted(10'000 * MS);
  EXPECT(r.waitNs() == 0 && r.due(10'000 * MS) && r.inRow() == 1);
  // In a row, each waits twice as long as the last, a second at most.
  int64_t now = 10'000 * MS;
  for (const int64_t wait : {50, 100, 200, 400, 800, 1000, 1000}) {
    now += 1000 * MS;
    r.restarted(now);
    EXPECT(r.waitNs() == wait * MS && !r.due(now + wait * MS - 1) && r.due(now + wait * MS));
  }
  EXPECT(r.inRow() == 8);
  r.ended();
  EXPECT(r.inRow() == 0 && r.waitNs() == 1000 * MS);
  now += 2000 * MS;
  r.restarted(now);
  EXPECT(r.waitNs() == 0 && r.due(now) && r.inRow() == 1 && r.lastNs() == now);
}

static void controllerFaults() {
  // What only came too late, or to an output that is off, is nobody's fault.
  for (const Status s : {Status::Late, Status::Busy, Status::Disabled, Status::Gap})
    EXPECT(!blamed(s));
  for (const Status s : {Status::Malformed, Status::Range, Status::Full, Status::Slew, Status::Acceleration, Status::Join})
    EXPECT(blamed(s));

  using K = Packet::FaultKind;
  EXPECT(stoppedBy(K::Underrun, 0) == LEFT && stoppedBy(K::Underrun, 1) == RIGHT && stoppedBy(K::Underrun, -1) == 0);
  EXPECT(stoppedBy(K::LateSplice, 1) == RIGHT && stoppedBy(K::LateTick, -1) == (LEFT | RIGHT));
  // A clamped command flies on.
  for (const K k : {K::Clamp, K::StoreRecord, K::TxDropped, K::LogDropped, K::FrameTimeout, K::UsbCount})
    EXPECT(stoppedBy(k, 0) == 0);
}

// The phase of a period anchored at `anchorNs` that `t` us is at.
static double phaseAt(const ScanTimes &t, int64_t anchorNs, double us, double period) {
  const double turns = (us - t.toController(anchorNs)) / period;
  return turns - std::floor(turns);
}

static void scanTimes() {
  std::optional<ScanTimes> kept;
  const ScanTimes first{1000 * MS, 5e6}, drifted{61'000 * MS, 65e6 + 6000};
  // The first scan's pair, whatever the clocks do meanwhile; a new one once none flies.
  EXPECT(keepTimes(kept, false, first).us == first.us);
  EXPECT(keepTimes(kept, true, drifted).us == first.us && keepTimes(kept, true, drifted).hostNs == first.hostNs);
  EXPECT(keepTimes(kept, false, drifted).us == drifted.us);

  EXPECT(first.anchorUs(1010 * MS, 700) == 5'009'300 && first.anchorUs(-4000 * MS, 700) == 0);
  // An edit of the anchor moves the phase by what it says.
  EXPECT(first.anchorUs(1012 * MS, 700) - first.anchorUs(1010 * MS, 700) == 2000);

  // A new period goes on with the phase the old one has at that instant.
  for (const double to : {5000.0, 20'000.0, 20'001.0, 33'333.0})
    for (const double at : {5.2e6, 5.2071e6, 6.0e6 - 1, 4.9e6}) {
      const int64_t anchor = 1003 * MS, carried = first.carried(anchor, at, 20'000, to);
      EXPECT(std::fabs(std::remainder(phaseAt(first, anchor, at, 20'000) - phaseAt(first, carried, at, to), 1)) < 1e-3);
    }

  // A grid's instant nearest to when it is asked for, before or behind.
  EXPECT(onGrid(1000, 21'400, 10'000) == 21'000 && onGrid(1000, 26'400, 10'000) == 31'000);
  EXPECT(onGrid(91'000, 21'400, 10'000) == 21'000 && onGrid(1000, -90'000, 10'000) == 0);
}

static void tracksAtTheEdge() {
  const Lane lane(Rig::rigConfig(0, true));
  const Shape ring = Shape::ellipse({12'300, 0.017, 1, 0, false});
  const auto takes = [&](Track &t) { return lane.coast(t, ring) == Fault::None; };
  const auto sample = [](Vec2 at, Vec2 velocity) {
    Track t;
    t.id = 3;
    t.direction = at;
    t.velocity = velocity;
    t.t_ref_us = 7'000'000;
    t.max_age_us = 400'000;
    return t;
  };
  const Track before = sample({0.1, 0.02}, {});
  const auto placed = [&](Track &t, bool first = false, bool reached = true) {
    Track judged = t;
    const Fault f = lane.coast(judged, ring);
    return place(t, f, first, [&] { return reached; }, [&] { return before; }, takes);
  };
  Track inside = sample({0.09, 0.03}, {0.01, 0});
  EXPECT(placed(inside) == Placed::AsMeasured && inside.direction.x == 0.09);

  // Past the edge in x: drawn at the edge, where it was measured in y.
  Track out = sample({0.135, 0.03}, {});
  EXPECT(placed(out) == Placed::Shifted);
  EXPECT(out.direction.x > 0.1 && out.direction.x < 0.135 && out.direction.y == 0.03);
  Track there = out, further = out;
  further.direction.x += 2 * SHIFT_RESOLUTION_RAD;
  EXPECT(takes(there) && !takes(further));

  // Refused: with none before it, or where a lane cannot reach at all.
  Track again = sample({0.135, 0.03}, {});
  EXPECT(placed(again, true) == Placed::Refused && placed(again, false, false) == Placed::Refused);
  EXPECT(place(again, Fault::Slew, false, [] { return true; }, [&] { return before; }, takes) == Placed::Refused);
  // Taken nowhere, the one before stays.
  EXPECT(place(again, Fault::Range, false, [] { return true; }, [&] { return before; },
               [](Track &) { return false; }) == Placed::Held);
  EXPECT(again.direction.x == 0.135);

  // Nor does a lane reach what is not a number, on either axis, though a raw
  // eye keeps the other one.
  LaneConfig c = Rig::rigConfig(0, true);
  c.model = {};
  const Lane raw(c);
  Track good = sample({1, 2}, {1, 1});
  EXPECT(raw.coast(good) == Fault::None);
  for (const auto &[at, velocity] : {std::pair{Vec2{NAN, 2}, Vec2{}}, {Vec2{1, NAN}, Vec2{}},
                                     {Vec2{1, 2}, Vec2{NAN, 0}}, {Vec2{1, 2}, Vec2{0, NAN}}}) {
    Track bad = sample(at, velocity);
    EXPECT(raw.coast(bad) == Fault::Range);
  }
}

static void frameHomography() {
  // A frame belongs to the window nearest to its stamp, and is exposed in its middle.
  ExposureWindows w(2 * MS);
  FrameTime frame{103 * MS, 101 * MS};
  EXPECT(w.midpoint(frame) == std::pair(101 * MS, false));
  w.add({100 * MS, 103 * MS + 500'000});
  w.add({110 * MS, 114 * MS});
  EXPECT(w.midpoint(frame) == std::pair(101 * MS + 750'000, true));
  EXPECT(w.midpoint({109 * MS, 0}) == std::pair(112 * MS, true));
  EXPECT(w.midpoint({116 * MS, 7}) == std::pair(112 * MS, true));
  EXPECT(w.midpoint({116 * MS + 1, 7}) == std::pair(int64_t(7), false));
  EXPECT(w.midpoint({103 * MS, 7, true}) == std::pair(int64_t(7), false));
  for (size_t i = 0; i < ExposureWindows::KEPT; i++)
    w.add({int64_t(200 + i) * MS, int64_t(200 + i) * MS + 1});
  EXPECT(!w.midpoint(frame).second);

  // Volts to angles, then angles to homography.
  auto map = std::make_shared<SteeringMap>();
  map->v2a[0][7] = 0.5; // x
  map->v2a[0][4] = 0.25; // x²
  map->v2a[1][8] = 2;   // y
  map->drift = {1, -1};
  for (int e = 0; e < 9; e++)
    map->a2h[e][e % 6] = e + 1; // one term each: x² xy y² x y 1
  const Vec2 volts{2, 3}, a{3, 5};
  EXPECT(map->angle(volts).x == a.x && map->angle(volts).y == a.y);
  const Homography h = map->homography(volts);
  EXPECT((h == Homography{9, 2 * 15, 3 * 25, 4 * 3, 5 * 5, 6, 7 * 9, 8 * 15, 9 * 25}));

  // Linked, a frame is warped by the pose alone; unlinked, by the pushed sample.
  Arv::ParamRing ring(4);
  const Homography pushed{1, 0, 5, 0, 1, 0, 0, 0, 1};
  ring.push(0, pushed.data());
  std::optional<PoseSample> pose;
  int64_t asked = 0;
  const PoseView view([&](const FrameTime &f) {
    asked = f.stampNs;
    return pose;
  });
  const auto unlinked = Arv::homographyFor(frame, nullptr, ring);
  EXPECT(unlinked.source == Arv::HSource::Ring && unlinked.h == pushed);
  EXPECT(Arv::homographyFor(frame, &view, ring).source == Arv::HSource::None && asked == frame.stampNs);
  pose = PoseSample{.hostNs = 42, .exposed = true, .volts = volts};
  EXPECT(Arv::homographyFor(frame, &view, ring).source == Arv::HSource::None);
  pose->steering = map;
  const auto linked = Arv::homographyFor(frame, &view, ring);
  EXPECT(linked.source == Arv::HSource::Pose && linked.h == h && linked.hostNs == 42 && linked.exposed);
  pose->volts.x = NAN;
  EXPECT(Arv::homographyFor(frame, &view, ring).source == Arv::HSource::None);
}

static void trackStamps() {
  using V = StampGate::Verdict;
  constexpr int64_t DAY = 86'400'000 * MS;
  StampGate g(2 * MS);
  EXPECT(g.sample(1, 0) == V::Taken && g.sample(1, 2 * MS) == V::Taken && g.sample(1, -DAY) == V::Taken);
  // A day ahead: told once, whatever another track does.
  EXPECT(g.sample(1, DAY) == V::Tell && g.sample(1, DAY) == V::Told && g.sample(1, 2 * MS + 1) == V::Told);
  EXPECT(g.sample(2, 0) == V::Taken && g.sample(1, DAY) == V::Told);
  // The next good one is taken, and the next bad one told of again.
  EXPECT(g.sample(1, 0) == V::Taken && g.sample(1, DAY) == V::Tell);
  g.forget(1);
  EXPECT(g.sample(1, DAY) == V::Tell);
  // One refused for another reason is told of alike.
  EXPECT(g.refuse(3) == V::Tell && g.refuse(3) == V::Told && g.sample(3, 0) == V::Taken && g.refuse(3) == V::Tell);
}

static void unsampledTrack() {
  Program p;
  p.kind = Program::Kind::Follow;
  p.aim.track = 7;
  std::map<uint32_t, int> tracks;
  EXPECT(awaitsTrack(p, tracks));
  tracks[7] = 0;
  EXPECT(!awaitsTrack(p, tracks));
  tracks.clear();
  p.kind = Program::Kind::Scan;
  EXPECT(!awaitsTrack(p, tracks));

  // An eye at rest stays there, and one on its way stops short of 0 V.
  const Vec2 off{4000, -2500};
  const auto is = [](Vec2 a, Vec2 b) { return std::hypot(a.x - b.x, a.y - b.y) < 1; };
  Lane still(Rig::rigConfig(0, true)), moving(still);
  still.reset({4000, -2500}, 1'000'000, 0);
  const Target target = stay(still, 1'000'000);
  EXPECT(still.extend(1'100'000) == Fault::None);
  EXPECT(target.kind == Target::Kind::Code && is(target.value, off) && is(still.at(1'090'000), off));

  moving.reset({4000, -2500}, 1'000'000, 0);
  EXPECT(moving.follow({Target::volts({60, 60})}, 1'000'000) == Fault::None && moving.extend(1'003'000) == Fault::None);
  const uint64_t at = moving.tail().t_us;
  stay(moving, at);
  EXPECT(moving.extend(at + 100'000) == Fault::None);
  const Vec2 rest = moving.at(double(at + 90'000));
  EXPECT(std::hypot(rest.x, rest.y) > 1000 && is(rest, moving.at(double(at + 60'000))));
}

static void scanTurns() {
  Lane lane(Rig::rigConfig(0, true));
  draws(lane, true, 0.5);
  EXPECT(!lane.config().scan_turns && lane.config().quality == 0.5);
  // The tour ended: what flies next turns as a scan again.
  draws(lane, false, 1);
  EXPECT(lane.config().scan_turns && lane.config().quality == 1);
}

// A lane moves to its edge as fast as anywhere, on each axis, eye and profile;
// past the edge a blend has no room to turn back.
static void moveToTheEdge() {
  for (const double volts : {100.0, 170.0})
    for (const bool lifted : {true, false})
      for (const int eye : {0, 1}) {
        LaneConfig c = Rig::rigConfig(eye, lifted);
        c.limits.range_d = int16_t(volts * D_PER_VOLT);
        const auto takes = [&](Vec2 to) {
          Lane lane(c);
          lane.reset({0, 0}, 1'000'000, 0);
          return lane.transferTo({Target::code(to)}, 1'000'000);
        };
        const double edge = c.edge();
        EXPECT(edge < c.limits.range_d && edge > c.limits.range_d - 0.1 * D_PER_VOLT);
        for (const Vec2 to : {Vec2{edge, 0}, Vec2{0, -edge}, Vec2{-edge, edge}}) {
          const uint32_t us = takes(to);
          EXPECT(us && us < 100'000 && us <= takes(to * 0.99) + 1000);
        }
        EXPECT(takes({edge + 2, 0}) > 1'000'000);
      }
}

// Whatever range a profile or a calibration gives a lane, its edge lies just
// inside that range.
static void edgeInsideTheRange() {
  for (const bool lifted : {false, true, false})
    for (const double volts : {60.0, 170.0}) {
      LaneConfig c = Rig::rigConfig(0, lifted);
      c.limits.range_d = int16_t(volts * D_PER_VOLT);
      EXPECT(c.edge() < c.limits.range_d && c.edge() > c.limits.range_d - 0.1 * D_PER_VOLT);
    }
}

// A still target past the edge is flown at the edge; the result says how far
// short.
static void stillTargetsPastTheEdge() {
  for (const bool lifted : {false, true})
    for (const bool raw : {false, true}) {
      LaneConfig c = Rig::rigConfig(0, lifted);
      if (raw)
        c.model = {};
      const Lane lane(c);
      const double edge = c.edge();
      const auto near = [](Vec2 a, Vec2 b) { return peak(a - b) < 1e-6; };
      const auto flown = [&](Vec2 asked, Vec2 at) {
        Target t = Target::volts(asked / D_PER_VOLT);
        const Vec2 off = lane.toEdge(t);
        EXPECT(near(off, asked - at));
        EXPECT(near(lane.reference({t}, 0), at) && !lane.leavesRange({t}));
      };
      flown({edge - 1, 1 - edge}, {edge - 1, 1 - edge});
      flown({edge + 1000, 50}, {edge, 50});
      flown({50, -edge - 1000}, {50, -edge});
      flown({-edge - 300, edge + 7000}, {-edge, edge});

      // Inside, and exactly at the edge, the target stays what it was.
      for (Target t : {Target::volts({10, -20}), Target::code({edge, -edge}), Target::angle({0.01, 0.02}), Target::direction({0.01, 0.02}, 1000)}) {
        const Target::Kind kind = t.kind;
        const Vec2 off = lane.toEdge(t);
        EXPECT(off.x == 0 && off.y == 0 && t.kind == kind);
      }
      // An angle past the edge is cut in the volts of its calibration.
      Target wide = Target::angle(raw ? Vec2{300, 0} : Vec2{0.45, 0});
      const Vec2 asked = lane.reference({wide}, 0), off = lane.toEdge(wide);
      EXPECT(asked.x > edge && near(off, asked - lane.reference({wide}, 0)) && near({lane.reference({wide}, 0).x, 0}, {edge, 0}));

      // Neither a target that is not finite nor a track is moved: both are refused.
      Target broken = Target::volts({std::nan(""), 1000});
      const Vec2 none = lane.toEdge(broken);
      EXPECT(none.x == 0 && none.y == 0 && lane.leavesRange({broken}));
      Track far;
      far.direction = raw ? Vec2{300, 0} : Vec2{0.45, 0};
      Target track = Target::tracked(far);
      lane.toEdge(track);
      EXPECT(track.kind == Target::Kind::Track && lane.leavesRange({track}));
    }
}

static void depth() {
  // A quarter of the depth between top-ups.
  const Depth shallow{40'000, 5000};
  EXPECT(shallow.lowWaterUs() == 30'000 && shallow.fillUs() == 40'000);
  EXPECT(shallow.feed(1000, 30'999) == Depth::Feed::TopUp);
  EXPECT(shallow.feed(1000, 31'000) == Depth::Feed::Enough);
  // A lead and reserve past that deepen it; the quarter stays.
  const Depth deep{40'000, 100'000};
  EXPECT(deep.lowWaterUs() == 100'000 && deep.fillUs() == 110'000);
}

static void laneQueue() {
  LaneQueue q;
  q.add(motion(1, 5000, 40), true, 0, {{5000, {}}, {30'000, {}}, {90'000, {}}});
  EXPECT(q.headWaiting() && q.ready());
  const SegmentPacket head = q.take();
  EXPECT(head.head && head.segments.size() == 16 && head.lastSeq() == 16 && head.endUs() == 21'000);
  EXPECT(head.mirror.size() == 1);
  // The rest of the replacement follows without the reply.
  EXPECT(q.ready());
  const SegmentPacket second = q.take();
  EXPECT(!second.head && second.firstSeq == 17 && second.tStart == 21'000 && second.mirror.size() == 1);
  const SegmentPacket last = q.take();
  EXPECT(last.mirror.size() == 1 && q.sentEndUs() == 45'000 && q.inFlight() == 3);
  // A new head waits for everything in flight; what is behind it for the head.
  q.add(motion(41, 50'000, 17), true, 0, {});
  EXPECT(!q.ready());
  q.answered(head);
  q.answered(second);
  EXPECT(!q.ready());
  q.answered(last);
  EXPECT(q.ready());
  q.reported(40, 41, 8);
  EXPECT(!q.ready()); // no room
  q.reported(40, 41, 16);
  EXPECT(q.ready());
  q.halted(90);
  EXPECT(!q.ready() && !q.headWaiting() && q.tail() == 90 && q.sentEndUs() == 0);
}

static SegmentPacket packet(uint32_t firstSeq, uint64_t atUs, bool head, uint64_t replacement, uint64_t sent,
                            int16_t x = 0) {
  const Replacement r = motion(firstSeq, atUs, 4, x);
  return {r.first_seq, r.t_start_us, r.p0, r.segments, head, atUs, {}, replacement, sent};
}

static void repair() {
  using V = LaneRepair::Verdict;
  const SegmentPacket a = packet(1, 1000, false, 1, 1, 5), b = packet(5, 5000, false, 1, 2, 6),
                      c = packet(9, 9000, false, 1, 3, 7);
  const auto reply = [](LaneRepair &r, const SegmentPacket &p, Controller::Response answer) {
    return r.reply(p, answer, 0, 1, false, true, p.sent);
  };
  {
    LaneRepair r;
    EXPECT(reply(r, a, answer(Failure::Lost)).verdict == V::Unknown && r.lost() == 1);
    const LaneRepair::Reply later = reply(r, b, answer(Failure::None));
    EXPECT(later.verdict == V::Taken && later.held.size() == 1 && !r.lost());
  }
  // A STATE splits the lost: held up to its tail, sent again from there on
  // while ahead of playback.
  for (const bool ahead : {true, false}) {
    LaneRepair r;
    reply(r, a, answer(Failure::Lost));
    EXPECT(reply(r, b, answer(Failure::Rejected, Status::Gap)).verdict == V::Unknown);
    reply(r, c, answer(Failure::Rejected, Status::Gap));
    const LaneRepair::Found f = r.reconcile(5, {5, 0}, [&](bool) { return ahead ? 4000.0 : 6000.0; }, false);
    EXPECT(f.held.size() == 1 && f.again.size() == (ahead ? 2 : 0) && f.restart == !ahead);
  }
  {
    LaneRepair r;
    const SegmentPacket head = packet(1, 1000, true, 7, 1), behind = packet(5, 5000, false, 7, 2);
    EXPECT(r.reply(head, answer(Failure::Rejected, Status::Late), 0, 1, false, true, 2).verdict == V::Retry);
    EXPECT(reply(r, behind, answer(Failure::Rejected, Status::Gap)).verdict == V::Moot);
    const LaneRepair::Reply queued = reply(r, behind, answer(Failure::None));
    EXPECT(queued.verdict == V::Restart && queued.orphan);
  }
  // A lost head the STATE does not show is taken back from its start, where
  // the lane has a snapshot to go back to; with its continuations.
  for (const bool snapshot : {true, false}) {
    LaneRepair r;
    reply(r, packet(5, 5000, true, 7, 1), answer(Failure::Lost));
    reply(r, packet(9, 9000, false, 7, 2), answer(Failure::Lost));
    const LaneRepair::Found f = r.reconcile(40, {5, 0}, [](bool) { return 0.0; }, snapshot);
    EXPECT(f.held.empty() && f.again.empty() && f.restart == !snapshot);
    EXPECT(snapshot ? f.takeBackFrom == 5000 : !f.takeBackFrom);
  }
}

static void headLead() {
  HeadLead lead(8000, 50'000);
  LaneRepair r;
  const auto refused = [&](uint32_t seq) {
    return r.reply(packet(seq, 1000 * seq, true, seq, seq), answer(Failure::Rejected, Status::Late), 0, 1, false,
                   !lead.longest(), seq)
        .verdict;
  };
  // A head too late is planned again under twice the lead; at the longest, the
  // lane starts again.
  uint32_t seq = 1;
  for (const uint32_t next : {16'000u, 32'000u, 50'000u}) {
    EXPECT(refused(seq++) == LaneRepair::Verdict::Retry);
    lead.late();
    EXPECT(lead.us() == next);
  }
  EXPECT(lead.longest() && refused(seq) == LaneRepair::Verdict::Restart);
  lead.held();
  EXPECT(lead.us() == 8000 && !lead.longest());
}

static void journal() {
  Journal j;
  j.record(0, packet(1, 1000, true, 1, 1, 5));
  j.record(0, packet(5, 5000, false, 1, 2, 6));
  EXPECT(j.endUs(0) == 9000 && j.endUs(1) == 0 && j.since(0, 5000).size() == 4);
  // A replacement ends what it cuts.
  j.record(0, packet(5, 3000, true, 2, 3, 9));
  EXPECT(j.endUs(0) == 7000);
  EyePose eyes[2];
  j.poses(3500, eyes);
  EXPECT(eyes[0].valid && eyes[0].d.x == 9 && !eyes[1].valid);
  EyeExposure eye;
  j.window(0, 2500, 2500, 3500, eye);
  EXPECT(eye.segments.size() == 2);
  // At rest a brake is a hold where the lane is.
  Journal::BrakeRule rule;
  rule.rangeD = 30'000;
  const auto braked = j.braked(0, 6000, {9, 0}, rule);
  EXPECT(braked && commandAt(braked->path, double(braked->restUs) + 500).x == 9);
  EXPECT(!j.braked(1, 6000, {}, rule));
}

// A lane moving at 1 d/µs from 0, told to brake at 3500.
static void brakes() {
  Journal j;
  SegmentPacket moving = packet(1, 1000, true, 1, 1);
  int16_t x = 0;
  for (Segment &g : moving.segments) {
    const int16_t a = x;
    x = int16_t(x + 1000);
    g = {1000, int16_t(a + 333), 0, int16_t(a + 667), 0, x, 0};
  }
  j.record(0, moving);
  Journal::BrakeRule rule;
  rule.rangeD = 30'000;
  const auto check = [&](Point16 rest) {
    const auto braked = j.braked(0, 3500, rest, rule);
    EXPECT(braked && braked->keptUs == 3000 && braked->restUs > 3500);
    if (!braked)
      return;
    const auto at = [&](double t) { return commandAt(braked->path, t).x; };
    EXPECT(std::fabs(at(2000) - 1000) < 2 && std::fabs(at(3500) - 2500) < 2);
    EXPECT(at(double(braked->restUs)) == rest.x && at(double(braked->restUs) + 5000) == rest.x);
    double last = at(3500);
    for (double t = 3500; t <= double(braked->restUs); t += 50) {
      EXPECT(at(t) >= last - 1 && at(t) <= rest.x + 1);
      last = at(t);
    }
  };
  // Constant deceleration; and lifted, one step over half a period.
  check({3500, 0});
  rule.halfUs[0] = rule.halfUs[1] = 800;
  check({2900, 0});
  const auto lifted = j.braked(0, 3500, {2900, 0}, rule);
  EXPECT(lifted && lifted->restUs == 4300);
}

struct Bench final : TriggerSchedule::Host {
  double us = 10'000;
  std::optional<bool> path = true;
  struct Sent {
    uint32_t firstId;
    std::vector<Trigger> chunk;
    bool resent;
  };
  std::vector<Sent> sent;
  std::vector<std::pair<Status, ExposureJoiner::Source>> published;
  std::vector<FaultRecord> faults;

  double nowUs() const override { return us; }
  int64_t hostNs() const override { return int64_t(us * 1e3); }
  bool halting() const override { return false; }
  uint32_t leadUs() const override { return 3000; }
  uint32_t commandLeadUs() const override { return 0; }
  uint64_t plannedUs() const override { return 0; }
  uint64_t firstOpenUs(const ExposeRequest &r) override { return uint64_t(us) + r.afterSettleUs; }
  std::optional<bool> onPath(uint8_t, uint64_t, uint32_t, uint32_t, bool) override { return path; }
  void stamp(Trigger &) const override {}
  void keepStill(const Trigger &) override {}
  void send(uint32_t firstId, const std::vector<Trigger> &chunk, bool resent) override {
    sent.push_back({firstId, chunk, resent});
  }
  void publish(const Trigger &, const Packet::Exposure &x, ExposureJoiner::Source source) override {
    published.push_back({Status(x.status), source});
  }
  void report(FaultRecord fault) override { faults.push_back(std::move(fault)); }
};

static ExposeRequest pulse(uint32_t afterUs, uint32_t everyUs = 0) {
  ExposeRequest r;
  r.cameras = CAMERA_L;
  r.pulseUs = 1000;
  r.afterSettleUs = afterUs;
  r.everyUs = everyUs;
  return r;
}

static void triggers() {
  {
    Bench b;
    TriggerSchedule t(b, 3000);
    t.expose(pulse(20'000), 1);
    t.expose(pulse(20'500), 2); // inside the first
    t.expose(pulse(1000), 3);   // sooner than the lead
    EXPECT(b.published.size() == 2 && b.published[0].first == Status::Overlap &&
           b.published[1].first == Status::Late);
    t.sync();
    EXPECT(b.sent.size() == 1 && b.sent[0].chunk.size() == 1);
    t.sync(); // one chunk at a time
    EXPECT(b.sent.size() == 1);
    // A lost chunk goes again once, under the same IDs.
    t.replied(0, b.sent[0].chunk, answer(Failure::Lost), 0, false);
    EXPECT(b.sent.size() == 2 && b.sent[1].resent && b.sent[1].firstId == 0);
    t.replied(0, b.sent[1].chunk, answer(Failure::None), 1, true);
    EXPECT(t.queueSize() == 1 && !t.sending());
    // Its record finds it once.
    EXPECT(t.fired(0) && !t.fired(5));
    // Withdrawn before the freeze, it leaves the controller's queue.
    t.cancel(1);
    t.sync();
    EXPECT(b.sent.size() == 3 && b.sent[2].chunk.empty() && b.sent[2].firstId == 0);
  }
  {
    // A gap truncates the controller's queue to learn where it stands.
    Bench b;
    TriggerSchedule t(b, 3000);
    t.expose(pulse(20'000), 1);
    t.sync();
    t.replied(0, b.sent[0].chunk, answer(Failure::Rejected, Status::Gap), 0, false);
    EXPECT(b.faults.size() == 1 && b.sent.back().firstId == 0 && b.sent.back().chunk.empty());
    t.replied(0, {}, answer(Failure::None), 7, false);
    t.expose(pulse(20'000), 2);
    t.sync();
    EXPECT(b.sent.back().firstId == 7);
  }
  {
    // A repeating request keeps its grid; slots off path are passed over.
    Bench b;
    b.path = false;
    TriggerSchedule t(b, 3000);
    t.expose(pulse(0, 10'000), 1);
    t.scheduleRepeats(b.us);
    EXPECT(t.plan().triggers.empty());
    b.path = true;
    b.us += 20'000;
    t.scheduleRepeats(b.us);
    const auto plan = t.plan().triggers;
    EXPECT(plan.size() >= 2);
    for (size_t i = 1; i < plan.size(); i++)
      EXPECT(plan[i].openUs - plan[i - 1].openUs == 10'000);
    EXPECT((plan[0].openUs - 10'000 - TRIGGER_FREEZE_US) % 10'000 == 0);
  }
  {
    // Whatever takes a path back, a visit made on it goes, unless it is queued
    // and opens inside the freeze.
    const auto visits = [](Bench &b, TriggerSchedule &t) {
      for (const uint64_t open : {12'000, 14'500, 30'000}) {
        Trigger v;
        v.openUs = open;
        v.cameras = CAMERA_L;
        v.origin = ExposureRecord::Origin::Visit;
        v.visitIndex = size_t(open);
        v.visitGen = 1;
        t.visit(v, {0, 1000, 0});
      }
      b.us = 8000;
      t.sync();
      t.replied(0, b.sent[0].chunk, answer(Failure::None), 3, false);
      b.us = 10'000;
    };
    {
      Bench b;
      TriggerSchedule t(b, 3000);
      visits(b, t);
      EXPECT(t.replanned(11'000, 1) == 14'500 && t.plan().triggers.size() == 2);
    }
    {
      Bench b;
      TriggerSchedule t(b, 3000);
      visits(b, t);
      t.withdrawVisits(CAMERA_R, 10'000);
      EXPECT(t.plan().triggers.size() == 3);
      t.withdrawVisits(CAMERA_L, 10'000);
      EXPECT(t.plan().triggers.size() == 1 && t.plan().triggers[0].openUs == 12'000);
    }
    {
      Bench b;
      TriggerSchedule t(b, 3000);
      const uint64_t before = t.nextKey();
      visits(b, t);
      const uint64_t after = t.nextKey();
      EXPECT(t.takeBack(CAMERA_L, after).empty() && t.plan().triggers.size() == 3);
      const auto fired = t.takeBack(CAMERA_L, before);
      EXPECT(fired.size() == 1 && fired[0].fromUs == 12'000 && fired[0].untilUs == 13'000);
      EXPECT(t.plan().triggers.size() == 1);
    }
  }
  {
    // A HALT: what the controller had queued it reports itself, what it had
    // not is cancelled here, and the next trigger takes its next ID.
    Bench b;
    TriggerSchedule t(b, 3000);
    t.expose(pulse(20'000), 1);
    t.sync();
    t.replied(0, b.sent[0].chunk, answer(Failure::None), 1, false);
    t.expose(pulse(40'000), 2);
    t.halted(5);
    EXPECT(b.published.size() == 1 && b.published[0].first == Status::Cancelled && !t.queueSize());
    EXPECT(t.fired(0) && t.plan().triggers.empty());
    t.expose(pulse(60'000), 3);
    t.sync();
    EXPECT(b.sent.back().firstId == 5);
  }
  {
    // IDs a HALT gives back name other triggers from then on: each finds its
    // own record, and one that never fired is cancelled, not silent.
    Bench b;
    TriggerSchedule t(b, 3000);
    t.expose(pulse(20'000), 1);
    t.expose(pulse(40'000), 2);
    t.sync();
    t.replied(0, b.sent[0].chunk, answer(Failure::None), 2, false);
    EXPECT(t.fired(0));
    t.halted(0);
    EXPECT(b.published.size() == 1 && b.published[0].first == Status::Cancelled);
    t.expose(pulse(30'000), 3);
    t.sync();
    t.replied(0, b.sent.back().chunk, answer(Failure::None), 1, false);
    const std::optional<Trigger> next = t.fired(0);
    EXPECT(next && next->requestId == 3);
    t.retire(b.us += 3'000'000);
    t.retire(b.us += 3'000'000);
    EXPECT(b.published.size() == 1);
  }
  {
    // A request that replaces another starts behind the last trigger it left.
    Bench b;
    TriggerSchedule t(b, 3000);
    t.expose(pulse(0, 10'000), 1);
    t.scheduleRepeats(b.us);
    ExposeRequest next = pulse(0, 10'000);
    next.replaces = {1};
    t.expose(next, 2);
    t.scheduleRepeats(b.us);
    EXPECT(t.repeatCount() == 1);
    uint64_t lastOld = 0, firstNew = UINT64_MAX;
    for (const Trigger &g : t.plan().triggers)
      (g.requestId == 1 ? lastOld = std::max(lastOld, g.openUs) : firstNew = std::min(firstNew, g.openUs));
    EXPECT(lastOld && firstNew != UINT64_MAX && firstNew >= lastOld + 1000);
  }
  {
    // One that opened without a record is said to be silent.
    Bench b;
    TriggerSchedule t(b, 3000);
    t.expose(pulse(20'000), 1);
    t.sync();
    t.replied(0, b.sent[0].chunk, answer(Failure::None), 1, false);
    t.retire(b.us += 30'000);
    EXPECT(b.published.empty() && t.queueSize() == 0);
    t.retire(b.us += 2'000'000);
    EXPECT(b.published.size() == 1 && b.published[0].second == ExposureJoiner::Source::Silent);
  }
}

// Slots that pass while the planner is held up are missed, told of once with
// their number, and those that follow stay on the grid.
static void missedWindows() {
  Bench b;
  TriggerSchedule t(b, 3000);
  t.expose(pulse(0, 10'000), 1);
  t.scheduleRepeats(b.us);
  EXPECT(b.faults.empty() && !t.plan().triggers.empty());
  const uint64_t first = t.plan().triggers.front().openUs, last = t.plan().triggers.back().openUs;
  b.us = double(last) + 45'000;
  t.scheduleRepeats(b.us);
  EXPECT(b.faults.size() == 1 && b.faults[0].kind == "windowsMissed" && b.faults[0].count == 4);
  const auto plan = t.plan().triggers;
  EXPECT(plan.back().openUs > last && (plan.back().openUs - first) % 10'000 == 0);
  t.scheduleRepeats(b.us);
  EXPECT(b.faults.size() == 1);
}

// However slow the replies, the pair is never further off than its bound; and
// among replies of up to 40 ms one is soon fast enough for a bound of 4 ms.
static void clockPair() {
  std::mt19937 rng(5);
  std::uniform_real_distribution<double> upTo(0, 1);
  const auto controller = [](double hostUs) { return 7e6 + hostUs * (1 + 100e-6); };
  int broken = 0, late = 0;
  EXPECT(std::isinf(ClockModel().errorUs(0)));
  for (int run = 0; run < 300; run++) {
    ClockModel clock;
    double t = 1e6, tight = 0; // host, us
    while (t < 3e6) {
      const double out = upTo(rng) * 20'000, back = upTo(rng) * 20'000;
      clock.add(int64_t(t * 1e3), int64_t((t + out + back) * 1e3), uint64_t(controller(t + out)));
      t += out + back;
      const double bound = clock.errorUs(int64_t(t * 1e3));
      broken += std::fabs(clock.toController(int64_t(t * 1e3)) - controller(t)) > bound + 2;
      if (!tight && bound < 4000)
        tight = t - 1e6;
    }
    late += !tight || tight > 1.5e6;
  }
  EXPECT(broken == 0 && late < 5);
}

static void records() {
  Journal j;
  j.record(0, packet(1, 10'000, true, 1, 1, 5));
  ClockModel clock;
  for (int64_t ms = 0; ms <= 2000; ms += 50)
    clock.add(ms * MS, ms * MS + 200'000, uint64_t(ms) * 1000 + 100);
  ExposureJoiner joiner(j, clock);
  Lane lane(LaneConfig{});
  Trigger t;
  t.openUs = 11'000;
  t.pulseUs = 1000;
  t.cameras = CAMERA_L;
  t.requestId = 3;
  Packet::Exposure x{};
  x.id = 9;
  x.cameras = CAMERA_L;
  x.t_trigger = 11'000;
  x.t_release = 12'000;
  const Lane *const lanes[2] = {&lane, &lane};
  const ExposureRecord ours = joiner.join(t, x, ExposureJoiner::Source::Controller, lanes);
  EXPECT(ours.id == 9 && ours.requestId == 3 && ours.triggerUs == 11'000 && ours.triggerNs);
  EXPECT(!ours.eyes[0].segments.empty() && ours.eyes[1].segments.empty());
  EXPECT(joiner.join(t, x, ExposureJoiner::Source::Silent, lanes).unrecorded);
  // It aims at what its lane aimed at in the middle of its window.
  joiner.aimed(0, 9000, {Target::code({100, 0})}, 0);
  joiner.aimed(0, 11'400, {Target::code({200, 0})}, 0);
  joiner.aimed(0, 11'600, {Target::code({300, 0})}, 0);
  const auto joined = [&] { return joiner.join(t, x, ExposureJoiner::Source::Controller, lanes); };
  EXPECT(joined().eyes[0].intended && std::fabs(joined().eyes[0].intendedVolts.x - dToVolts({200, 0}).x) < 1e-6);
  // Off plan for a span, until it resumes, or not at all.
  joiner.offPlan(0, 5000, 10'500);
  EXPECT(!joined().offPath);
  joiner.offPlan(1, 10'000);
  EXPECT(!joined().offPath);
  joiner.offPlan(0, 11'900);
  EXPECT(joined().offPath);
  joiner.resumes(0, 11'950);
  EXPECT(joined().offPath);
  t.openUs = x.t_trigger = 12'500;
  x.t_release = 13'000;
  t.pulseUs = 500;
  EXPECT(!joined().offPath);
}

static bool near(double a, double b, double by = 1e-9) { return std::fabs(a - b) <= by; }

// The vergence law as docs/spec/application/disparity-scope.md#control-law has it.
static void vergence() {
  using V = Vergence;
  constexpr int64_t MS = 1'000'000;
  const V::Lens lens{{1000, 1000}, {500, 400}};
  const auto px = [&](double x, double y) { return Vec2{500 + 1000 * std::tan(x), 400 + 1000 * std::tan(y)}; };
  const auto law = [&] {
    V v;
    V::Params p;
    p.lens = lens;
    p.share = {{0.5, 0.5}, 0.5, 0.5};
    p.limits = {{0.05, 0.05}, 1, 0.02};
    p.minScore = 0.5;
    v.setParams(p);
    v.aim(px(0.1, 0.05), 0);
    // Each eye has its place already.
    for (int i = 0; i < 2 * V::TAKE_AFTER; ++i)
      v.match(i % 2, {px(0.1, 0.05), 0.9, 0, i}, 0);
    return v;
  };
  const auto pair = [&](V &v, uint64_t seq, Vec2 l, Vec2 r, int64_t now, double score = 0.9) {
    v.match(0, {l, score, seq, now - 50 * MS}, now);
    return v.match(1, {r, score, seq, now - 50 * MS}, now);
  };
  auto v = law();
  // Left right of right: the eyes look past the target and part vertically.
  EXPECT(v.match(0, {px(0.104, 0.049), 0.9, 1, 950 * MS}, 1000 * MS) != V::Verdict::Stepped);
  EXPECT(v.match(1, {px(0.100, 0.052), 0.9, 1, 950 * MS}, 1001 * MS) == V::Verdict::Stepped);
  const auto e = *v.error();
  EXPECT(near(e.pan.x, -0.002) && near(e.pan.y, -0.0005) && near(e.verge, -0.004) && near(e.shift, 0.0015));
  // A step takes its share of the error; verge does not go below parallel.
  EXPECT(near(v.dof().pan.x, -0.002 / 2) && v.dof().verge == 0 && near(v.dof().shift, 0.0015 / 2));
  EXPECT(v.distanceMm() == PARALLEL);
  EXPECT(near(v.offset(0).y - v.offset(1).y, 2 * v.dof().shift));
  // One step a pair, and none before the mirrors stand.
  EXPECT(!v.match(1, {px(0.100, 0.052), 0.9, 1, 950 * MS}, 1002 * MS));
  const double before = v.dof().pan.x;
  EXPECT(!pair(v, 2, px(0.07, 0.05), px(0.13, 0.05), 1080 * MS));
  EXPECT(pair(v, 3, px(0.07, 0.05), px(0.13, 0.05), 1081 * MS) == V::Verdict::Stepped);
  EXPECT(near(v.dof().pan.x, before) && near(v.dof().verge * v.dof().verge, 0.06 / 2));
  EXPECT(near(v.distanceMm(), 200 / (v.dof().verge * v.dof().verge), 1e-3));

  // At parallel one stray pair turns nothing; pairs that go on saying so do.
  v = law();
  pair(v, 1, px(0.095, 0.05), px(0.105, 0.05), 1000 * MS);
  EXPECT(v.dof().verge == 0);
  for (uint64_t i = 2; i <= 6; ++i)
    pair(v, i, px(0.095, 0.05), px(0.105, 0.05), int64_t(i) * 33 * MS + 1000 * MS);
  EXPECT(v.dof().verge > 0);

  // An edge as tall as the view tells nothing of up and down.
  v = law();
  v.match(0, {px(0.104, 0.04), 0.9, 1, 950 * MS, {}, true, true}, 1000 * MS);
  EXPECT(v.match(1, {px(0.10, 0.08), 0.9, 1, 950 * MS}, 1001 * MS) == V::Verdict::Stepped);
  EXPECT(v.dof().pan.x != 0 && v.dof().pan.y == 0 && v.dof().shift == 0);

  // The error is to where the target was when the frame was exposed.
  v = law();
  v.aim(px(0.102, 0.05), 980 * MS);
  pair(v, 1, px(0.1, 0.05), px(0.1, 0.05), 1000 * MS);
  EXPECT(near(v.error()->pan.x, 0));
  pair(v, 2, px(0.1, 0.05), px(0.1, 0.05), 1090 * MS);
  EXPECT(near(v.error()->pan.x, 0.002));

  // What does not step leaves the pose alone, and a hold still tells the error.
  v = law();
  EXPECT(pair(v, 1, px(0, 0), px(0, 0), 1000 * MS, 0.4) == V::Verdict::LowScore);
  EXPECT(pair(v, 2, px(0, 0), px(0, 0), 1033 * MS, std::nan("")) == V::Verdict::LowScore);
  v.match(0, {px(0, 0), 0.9, 3, 1040 * MS}, 1066 * MS);
  EXPECT(v.match(1, {px(0, 0), 0.9, 3, 1040 * MS}, 1400 * MS) == V::Verdict::Stale);
  v.match(0, {px(0, 0), 0.9, 4, 1450 * MS}, 1466 * MS);
  EXPECT(v.match(1, {px(0, 0), 0.9, 17, 1450 * MS}, 1466 * MS) == V::Verdict::Stale);
  const double held = v.dof().pan.x;
  auto p = v.params();
  p.hold = true;
  v.setParams(p);
  pair(v, 19, px(0.098, 0.05), px(0.098, 0.05), 1560 * MS);
  EXPECT(pair(v, 20, px(0.098, 0.05), px(0.098, 0.05), 1580 * MS) == V::Verdict::Held);
  EXPECT(near(v.error()->pan.x, 0.002) && v.dof().pan.x == held);

  // Eyes that keep missing each other's pictures bring no pair: that is stale too.
  v = law();
  pair(v, 1, px(0, 0), px(0, 0), 1000 * MS);
  for (uint64_t n = 2; n <= 30; n++) {
    const int64_t at = (1000 + 33 * int64_t(n - 1)) * MS;
    const auto verdict = v.match(int(n % 2), {px(0, 0), 0.9, n, at}, at);
    EXPECT(verdict == (at - 1033 * MS > 300 * MS ? std::optional(V::Verdict::Stale) : std::nullopt));
  }
  EXPECT(pair(v, 31, px(0, 0), px(0, 0), 2000 * MS) != V::Verdict::Stale);

  // While no mirror follows, the error is told and nothing is integrated.
  v = law();
  for (uint64_t n = 1; n <= 40; n++) {
    v.match(0, {px(0.098, 0.05), 0.9, n, int64_t(n) * 33 * MS}, int64_t(n) * 33 * MS, false);
    EXPECT(v.match(1, {px(0.098, 0.05), 0.9, n, int64_t(n) * 33 * MS}, int64_t(n) * 33 * MS, false) == V::Verdict::NotFollowing);
  }
  EXPECT(v.dof().pan.x == 0 && near(v.error()->pan.x, 0.002));
  // A producer that starts again counts from one, and each eye looks for its place anew,
  // in pictures from then on.
  EXPECT(pair(v, 1, px(0.098, 0.05), px(0.098, 0.05), 2000 * MS) == std::nullopt);
  for (int n = 1; n <= V::TAKE_AFTER; n++)
    EXPECT(pair(v, uint64_t(n + 1), px(0.098, 0.05), px(0.098, 0.05), (2100 + 33 * n) * MS) == (n < V::TAKE_AFTER ? V::Verdict::Confirming : V::Verdict::Stepped));

  // A target that repeats every PERIOD rad: five places fit, the best one takes turns. The
  // eyes see it `turned` rad towards each other too little until verge² makes up for it.
  constexpr double PERIOD = 0.06;
  struct Rig {
    double turned = 0;
    uint64_t seq = 0;
    int64_t now = 0;
  } rig;
  const auto see = [&](int n, auto &&turnedAt) {
    std::optional<V::Verdict> verdict;
    int held = 0;
    for (int i = 0; i < n; i++) {
      rig.turned = turnedAt(i);
      rig.now += 33 * MS;
      ++rig.seq;
      const auto d = v.dof();
      const Vec2 t = lens.angle(v.target());
      for (int eye = 0; eye < 2; eye++) {
        const double x = t.x + d.pan.x + (eye ? 1 : -1) * (rig.turned - d.verge * d.verge) / 2;
        V::Match m{{}, 0.9, rig.seq, rig.now};
        for (int k = -2; k <= 2; k++)
          (k + 2 == int(rig.seq % 5) ? m.center : m.others.emplace_back(Vec2{}, m.score).center) = px(x + k * PERIOD, t.y);
        verdict = v.match(eye, m, rig.now);
      }
      held += verdict == V::Verdict::Ambiguous || verdict == V::Verdict::Confirming;
    }
    return held;
  };
  const auto turned = [&] { return v.dof().verge * v.dof().verge; };
  const auto start = [&] {
    v = law();
    rig = {};
  };
  start();
  EXPECT(see(120, [](int) { return 0.02; }) == 0 && near(turned(), 0.02, 1e-3) && v.settled() && v.repeating());
  // The depth changes by more than a period, slowly: followed, never a period off.
  EXPECT(see(600, [](int i) { return 0.02 + 0.08 * i / 600; }) == 0 && near(turned(), 0.1, 3e-3));
  // Half a period at once for each eye: it could be either, so it stays.
  const auto stood = v.dof();
  EXPECT(see(60, [](int) { return 0.1 + PERIOD; }) == 60 && v.dof().verge == stood.verge && !v.settled());
  // On a new place each eye takes what is nearest to it.
  v.aim(px(0.12, 0.05), rig.now);
  v.seed(rig.now);
  EXPECT(see(120, [](int) { return 0.09; }) == V::TAKE_AFTER - 1 && near(turned(), 0.09, 1e-3) && v.settled());
  // One match that misses its rivals does not carry the eye over to another period.
  const auto one = [&](double by) {
    rig.now += 33 * MS;
    ++rig.seq;
    v.match(0, {px(0.12 - by, 0.05), 0.9, rig.seq, rig.now}, rig.now);
    return v.match(1, {px(0.12 + by, 0.05), 0.9, rig.seq, rig.now}, rig.now);
  };
  EXPECT(one(PERIOD) == V::Verdict::Confirming);
  for (int i = 0; i < V::OVER - V::NAMED; i++)
    one(0);
  EXPECT(!v.repeating());
  // The place it follows fades: with others in sight it changes after TAKE_AFTER pictures; a single
  // one is no other place once the target no longer counts as repeating.
  const auto faded = [&](int others, int n) {
    int held = 0;
    for (int i = 0; i < n; i++) {
      rig.now += 33 * MS;
      ++rig.seq;
      std::optional<V::Verdict> verdict;
      for (int eye = 0; eye < 2; eye++) {
        const double side = eye ? 1 : -1;
        V::Match m{px(0.12 + side * PERIOD, 0.05), 0.9, rig.seq, rig.now};
        if (others > 1)
          m.others.push_back({px(0.12 + side * 2 * PERIOD, 0.05), m.score});
        verdict = v.match(eye, m, rig.now);
      }
      held += verdict == V::Verdict::Ambiguous || verdict == V::Verdict::Confirming;
    }
    return held;
  };
  for (const auto &[others, until] : {std::pair{1, V::OVER - V::NAMED}, {2, V::TAKE_AFTER - 1}}) {
    start();
    v.aim(px(0.12, 0.05), rig.now);
    see(120, [](int) { return 0.02; });
    const auto pose = v.dof();
    EXPECT(faded(others, until) == until && v.repeating() && !v.settled());
    EXPECT(v.dof().verge == pose.verge && v.dof().pan.x == pose.pan.x);
    EXPECT(faded(others, 10) == 0);
  }
  // A target moved by the auto-tune: no picture of the way there steps, and the places stay known.
  v = law();
  v.aim(px(0.12, 0.05), 1000 * MS);
  v.moved(1000 * MS);
  EXPECT(!pair(v, 1, px(0.118, 0.05), px(0.118, 0.05), 1079 * MS));
  EXPECT(pair(v, 2, px(0.118, 0.05), px(0.118, 0.05), 1081 * MS) == V::Verdict::Stepped);

  // A released drag puts the eyes on the hand's Verge while pictures of the parallel ones are still
  // under way: they move nothing, and it settles from there (rig, 2026-12-26: 1.73 went on to 3.98 deg).
  {
    v = law();
    const double hand = 0.0302, right = 0.0315;
    const Vec2 t = lens.angle(v.target());
    double most = 0, before = 0;
    for (int n = 1; n <= 60; n++) {
      const int64_t now = (1000 + n * 33) * MS;
      if (n == 3) {
        v.set({{0, 0}, std::sqrt(hand), 0});
        v.seed(now - 10 * MS);
      }
      const double sent = turned();
      for (int eye = 0; eye < 2; eye++) // of a frame ago
        v.match(eye, {px(t.x + (eye ? 1 : -1) * (right - before) / 2, t.y), 0.5, uint64_t(n), now - 33 * MS}, now, n > 2);
      before = sent;
      most = std::max(most, turned());
    }
    EXPECT(most < right + 2e-3 && near(turned(), right, 1e-3));
  }

  // The nearest wins, however well the others fit; two about as near do not. A first place has to
  // be the nearest in TAKE_AFTER pictures, and so has one beyond half the spacing.
  // The left eye sees what the right one does, mirrored: each depth has a place in both.
  const auto steps = [&](bool known, auto &&at) { // of twelve pairs
    v = law();
    v.set({{0, 0}, std::sqrt(0.2), 0});
    v.aim(px(0, 0), 0);
    v.seed(-V::MOVE_NS);
    for (int i = 0; known && i < 2 * V::TAKE_AFTER; ++i)
      v.match(i % 2, {px(0, 0), 0.9, 0, i, {{px(i % 2 ? 0.06 : -0.06, 0), 0.9}}}, 0);
    int stepped = 0;
    for (int n = 1; n <= 12; n++)
      for (int eye = 0; eye < 2; eye++) {
        V::Match m = at(n);
        if (!eye)
          for (m.center.x = 1000 - m.center.x; auto &other : m.others)
            other.center.x = 1000 - other.center.x;
        m.score = 0.9, m.seq = uint64_t(n), m.stampNs = n * 33 * MS;
        stepped += v.match(eye, m, m.stampNs) == V::Verdict::Stepped;
      }
    return stepped;
  };
  const auto two = [&](double nearest, double other) {
    return [&, nearest, other](int) { return V::Match{.center = px(nearest, 0), .others = {{px(other, 0), 0.9}}}; };
  };
  constexpr int LATER = 12 - V::TAKE_AFTER + 1;
  EXPECT(steps(false, two(0.01, 0.07)) == LATER && steps(false, two(0.03, -0.05)) == LATER);
  EXPECT(steps(true, two(0.01, 0.07)) == 12 && steps(true, two(0.04, 0.10)) == LATER);
  EXPECT(!steps(true, two(0.03, -0.031)) && !steps(false, two(0.03, -0.034)) && steps(true, two(0.01, 0.03)) == 12);
  // The spacing is what most matches say, and a rival now and then is no repeat.
  EXPECT(steps(true, [&](int n) { return V::Match{.center = px(0.01, 0), .others = {{px(n % 5 ? 0.07 : 0.0135, 0), 0.9}}}; }) >= 10);
  const auto lone = [&](int n) {
    return V::Match{.center = px(n < 11 ? 0 : 0.02, 0), .others = n % 5 ? std::vector<V::Place>{} : std::vector{V::Place{px(n < 11 ? 0.004 : 0.024, 0), 0.9}}};
  };
  EXPECT(steps(false, lone) == LATER && !v.repeating());
  // Without a rival a place is as large as a quarter of the view: one that jumps about is none.
  const auto wall = [&](double by) {
    return [&, by](int n) { return V::Match{.center = px(n % 2 ? by : 0, 0), .width = 160}; };
  };
  EXPECT(steps(false, wall(0.06)) == 0 && steps(false, wall(0.007)) == LATER);

  // One step for a new picture of both eyes, however many wide ones each is found in.
  v = law();
  int once = 0;
  for (int n = 1; n <= 12; n++)
    for (int eye = 0; eye < 2; eye++) {
      const V::Match m{.center = px(0.1005, 0.05), .score = 0.9, .seq = uint64_t(n), .stampNs = (100 + n * 30) * MS,
                       .viewNs = (130 + (n - 1) / (eye ? 3 : 2) * (eye ? 90 : 60)) * MS};
      once += v.match(eye, m, m.stampNs) == V::Verdict::Stepped;
    }
  EXPECT(once == 4 && v.read(0).pictures - v.read(1).pictures == 2 && v.read(1).matches == 20); // eight are law's

  // Neither picture of a match may show the pose before a write or a step.
  v = law();
  v.seed(1000 * MS);
  const auto taken = [&](uint64_t n, int64_t wide, int64_t view) {
    const V::Match m{.center = px(0.102, 0.05), .score = 0.9, .seq = n, .stampNs = wide, .viewNs = view};
    v.match(0, m, 1100 * MS);
    return v.match(1, m, 1100 * MS);
  };
  EXPECT(!taken(1, 1040 * MS, 1029 * MS) && !taken(2, 1029 * MS, 1040 * MS));
  EXPECT(taken(3, 1041 * MS, 1041 * MS) == V::Verdict::Confirming && v.dof().pan.x == 0);

  // A score without a sharp peak is no place.
  v = law();
  v.match(0, {px(0, 0), 0.9, 1, 0, {}, false}, 0);
  EXPECT(v.match(1, {px(0, 0), 0.9, 1, 0}, 0) == V::Verdict::LowScore && v.dof().pan.x == 0);

  // Settled after a second of standing on the target, and not while it hunts.
  const auto run = [&](auto &&off) {
    v = law();
    int64_t t = 0;
    for (uint64_t n = 1; n <= 60; n++, t += 33 * MS) {
      pair(v, n, px(0.1 - off(n), 0.05), px(0.1 + off(n), 0.05), t);
    }
    return v.settled();
  };
  EXPECT(run([](uint64_t) { return 0.0; }));
  EXPECT(run([](uint64_t n) { return n % 2 ? 0.001 : -0.001; })); // a pixel's noise
  EXPECT(!run([](uint64_t n) { return 0.02 * std::sin(double(n) / 5); }));
  EXPECT(!run([](uint64_t) { return 0.8; })); // against the limit, never there
  EXPECT(run([](uint64_t) { return 0.0; }));
  v.set(v.dof());
  EXPECT(!v.settled());

  // Every write and every step stays within the limits.
  v.set({{1, -1}, 5, 1});
  EXPECT(v.dof().pan.x == 0.05 && v.dof().pan.y == -0.05 && v.dof().verge == 1 && v.dof().shift == 0.02);
  p.limits.verge = 0.5;
  v.setParams(p);
  EXPECT(v.dof().verge == 0.5);
}

// A reader that stands still costs records, counted, and never the thread that pushes.
static void exposureQueue() {
  using Queue = PortQueue<ExposureEvent::Ptr>;
  std::atomic<bool> release = false;
  std::atomic<int> read = 0;
  struct Reader : Subscriber<ExposureEvent::Ptr> {
    Reader(std::atomic<bool> *release, std::atomic<int> *read) : release(release), read(read) {}
    void push(const ExposureEvent::Ptr &e) override {
      while (e && !*release)
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
      *read += e != nullptr;
    }
    std::atomic<bool> *release;
    std::atomic<int> *read;
  };
  auto queue = Queue::create();
  auto reader = subscribeTo<Reader>(queue.get(), &release, &read);
  std::this_thread::sleep_for(std::chrono::milliseconds(50));
  const auto start = std::chrono::steady_clock::now();
  for (int i = 0; i < 3000; i++)
    queue->push(ExposureEvent::create());
  EXPECT(std::chrono::steady_clock::now() - start < std::chrono::milliseconds(200));
  const uint64_t dropped = queue->dropped();
  EXPECT(dropped >= 3000 - Queue::DEPTH - 1 && dropped <= 3000 - Queue::DEPTH);
  release = true;
  for (int i = 0; i < 2000 && uint64_t(read) + dropped < 3000; i++)
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  EXPECT(uint64_t(read) + dropped == 3000);
}

// The loop goes on from the pose both mirrors took last.
static void following() {
  const auto f = std::make_shared<Following>();
  const auto at = [](double pan) { return Dof{{pan, 0}, 0, 0}; };
  EXPECT(!f->on(0)); // nobody has taken anything yet
  auto a = Following::sent(f, at(0.1), 1 * MS);
  a[0](true);
  EXPECT(!f->on(1 * MS));
  a[1](true);
  EXPECT(f->on(1000 * MS) && f->pose().pan.x == 0.1);
  // An answer may be on its way for a while, not for ever.
  auto b = Following::sent(f, at(0.2), 1000 * MS);
  EXPECT(f->on(1050 * MS) && !f->on(1101 * MS) && f->pose().pan.x == 0.1);
  auto c = Following::sent(f, at(0.3), 1090 * MS);
  EXPECT(!f->on(1101 * MS));
  // One eye refuses: the pose is the last both took.
  c[0](true);
  c[1](false);
  EXPECT(!f->on(1110 * MS) && f->pose().pan.x == 0.1);
  b[0](false); // overtaken
  auto d = Following::sent(f, at(0.4), 1120 * MS);
  d[0](true), d[1](true);
  EXPECT(f->on(1120 * MS) && f->pose().pan.x == 0.4);
  // An operator's pose stands, whatever an answer to an older one says.
  auto e = Following::sent(f, at(0.5), 1130 * MS);
  f->place(at(-0.2));
  e[0](true), e[1](true);
  EXPECT(f->pose().pan.x == -0.2);
}

// One eye's servo as docs/spec/application/split-tracking.md#visual-servo has it.
static EyeServo servoWith(Gains gains, double maxStep) {
  EyeServo s;
  s.params = {gains, {}, Vec2{1, 1}, maxStep};
  s.start(Vec2{0, 0});
  return s;
}

static void servo() {
  constexpr int64_t TICK = 1'000'000'000;
  // Converges without overshoot on a mirror that follows at once.
  auto s = servoWith({0.15, 0, 0}, 100);
  double last = 50;
  for (int i = 1; i <= 200; i++) {
    const Vec2 at = s.aim();
    const double left = std::fabs(50 - s.step(at, {50 - at.x, 0}, i * TICK).x);
    EXPECT(left <= last + 1e-9);
    last = left;
  }
  EXPECT(last < 0.5);

  // Each axis steps at most maxStep, and a clamped step does not wind the integral up.
  s = servoWith({0.1, 0.1, 0}, 1);
  for (int i = 1; i <= 500; i++) {
    const Vec2 at = s.aim(), next = s.step(at, {1000, -1000}, i * TICK);
    EXPECT(near(next.x - at.x, 1) && near(next.y - at.y, -1));
  }
  {
    const Vec2 at = s.aim(), next = s.step(at, {0, 0}, 501 * TICK);
    EXPECT(std::fabs(next.x - at.x) < 0.05);
  }

  // The first result of a run is proportional only; a new run forgets the last one.
  s = servoWith({0.2, 0.5, 0.9}, 100);
  EXPECT(near(s.step({}, {10, -4}, 7 * TICK).x, 2));
  s.step({}, {30, 0}, 8 * TICK);
  s.start(Vec2{0, 0});
  EXPECT(near(s.step({}, {10, -4}, 9 * TICK).y, -0.8));
  // A run without an angle goes on from its aim; a refused aim restarts from the mirror.
  s.start(std::nullopt);
  EXPECT(near(s.aim().x, 2));
  s.restartAt({5, 6});
  EXPECT(near(s.aim().y, 6));
  // It forgets what a step without a value left in it.
  s.start(Vec2{0, 0});
  s.step({}, {1, 1}, 1 * TICK);
  EXPECT(std::isnan(s.step({}, {std::nan(""), 1}, 2 * TICK).x));
  s.restartAt({5, 6});
  EXPECT(near(s.step({5, 6}, {10, 10}, 3 * TICK).x, 7));

  // The picture's error, in the eye's own angle; nothing without a scale.
  s.params.goal = {100, 50};
  s.params.radPerPx = Vec2{2, 3};
  EXPECT(near(s.correction({105, 57})->x, 10) && near(s.correction({105, 57})->y, 21));
  s.params.radPerPx.reset();
  EXPECT(!s.correction({105, 57}));

  // Ten misses in a row end the run; a sight in between starts the count again.
  for (int i = 0; i < 9; i++)
    EXPECT(!s.miss());
  s.seen();
  for (int i = 0; i < 9; i++)
    EXPECT(!s.miss());
  EXPECT(s.miss() && !s.running() && !s.miss());

  // The plant fitted to the rig (a result every 42 ms, seen 100 ms after its exposure,
  // an aim landing 20 ms later) with the assumed and the measured px per rad.
  for (const double pxPerRad : {23'900.0, 18'700.0}) {
    constexpr double RESULT_MS = 42, LAND_MS = 20, SEEN_MS = 100, ASSUMED = 23'900, TARGET = 0.01;
    s = servoWith({0.5, 0, 0}, 0.005);
    std::vector<std::pair<double, double>> moves{{-1e9, 0.0}};
    double lateStep = 0;
    for (int k = 1; k <= 60; k++) {
      const double at = k * RESULT_MS;
      double seen = 0;
      for (const auto &[ms, to] : moves)
        if (ms <= at - SEEN_MS)
          seen = to;
      const double before = s.aim().x;
      const double next = s.step({seen, 0}, {(TARGET - seen) * pxPerRad / ASSUMED, 0}, int64_t(at * 1e6)).x;
      EXPECT(next - before >= 0 && next - before <= 0.005 + 1e-12);
      if (k > 40)
        lateStep = std::fmax(lateStep, std::fabs(next - before));
      moves.push_back({at + LAND_MS, next});
    }
    EXPECT(near(s.aim().x, TARGET, 1e-6) && lateStep < 1e-6);
  }
}

// One eye's marker servo as docs/spec/application/calibration.md#marker-servo has it.
static void markerServo() {
  const auto is = [](std::optional<Vec2> v, double x, double y) { return v && near(v->x, x) && near(v->y, y); };
  MarkerServo s;
  s.kp = 16;
  s.startAt({1, 2});
  EXPECT(is(s.step(Vec2{0.1, -0.2}, {}, 0), 2.6, -1.2));
  EXPECT(is(s.step(Vec2{0.05, 0.05}, {}, 0), 3.4, -0.4));

  // Four misses hold, the fifth starts the way back; a sight starts the count again.
  s.kp = 2;
  s.startAt({5, -3});
  for (int i = 0; i < 4; i++)
    EXPECT(!s.step(std::nullopt, {}, 0));
  EXPECT(is(s.step(std::nullopt, {}, 0), 3, -1));
  EXPECT(is(s.step(std::nullopt, {}, 0), 1, 0));
  EXPECT(is(s.step(std::nullopt, {}, 0), 0, 0));
  s.step(Vec2{0, 0}, {}, 0);
  EXPECT(!s.step(std::nullopt, {}, 0));

  // Volts stop at the range and do not wind up.
  s.kp = 16;
  s.startAt({0, 0});
  EXPECT(is(s.step(Vec2{0.5, -0.5}, {}, 2), 2, -2) && s.limited());
  EXPECT(is(s.step(Vec2{-0.1, 0}, {}, 2), 0.4, -2) && !s.limited());

  // The operator's pin wins over the marker; the servo goes on from it.
  s.hold = Vec2{7, 8};
  EXPECT(is(s.step(Vec2{0.5, 0.5}, {}, 0), 7, 8));
  s.hold.reset();
  EXPECT(is(s.step(Vec2{0.1, 0.1}, {}, 0), 8.6, 9.6));

  // Angles go back by a part of what is left, toward where the wide marker is.
  s.angles = true;
  s.kp = 0.25;
  s.startAt({0.2, -0.1});
  for (int i = 0; i < 4; i++)
    s.step(std::nullopt, {}, 0);
  EXPECT(is(s.step(std::nullopt, {}, 0), 0.15, -0.075));

  // Drift: what an eye reads when it looks at `seen`, undone.
  const PointingDrift d{0.003, -0.002, 0.02};
  const Vec2 raw = withoutDrift({0.1, -0.05}, d);
  EXPECT(near(std::atan(std::tan(raw.x + d.x) - d.roll * std::tan(raw.y)), 0.1, 1e-6));
  EXPECT(near(std::atan(std::tan(raw.y + d.y) + d.roll * std::tan(raw.x)), -0.05, 1e-6));

  // A fovea pixel through an identity homography is the pinhole angle at focal × zoom.
  const Homography one{1, 0, 0, 0, 1, 0, 0, 0, 1};
  EXPECT(is(foveaPixelOffset({}, one, {50, 40}, {1000, 1000}, 2, {70, 30}), std::atan(0.01), std::atan(-0.005)));
}

// What repeats what the controller holds goes as repeats, the rest in full.
static void laps() {
  LaneQueue q;
  Replacement r = motion(1, 1'000'000, 20 + 300);
  r.fresh = 20;
  r.back = 20;
  q.add(r, true, 0, {});
  std::vector<SegmentPacket> sent;
  while (q.ready()) {
    sent.push_back(q.take());
    q.answered(sent.back());
  }
  EXPECT(sent.size() == 4);
  EXPECT(sent[0].head && sent[0].segments.size() == 16 && !sent[0].back);
  EXPECT(sent[1].segments.size() == 4 && !sent[1].back);
  EXPECT(sent[2].segments.size() == 256 && sent[2].back == 20 && sent[2].firstSeq == 21);
  EXPECT(sent[3].segments.size() == 44 && sent[3].back == 20 && sent[3].tStart == sent[2].endUs());
  // Written over since: a replacement behind a long queue it dropped.
  LaneQueue full;
  full.add(motion(1, 1'000'000, Protocol::Limits::LANE_SEGMENTS), false, 0, {});
  full.clear();
  Replacement again = motion(30, 1'029'000, 10);
  again.fresh = 0;
  again.back = 40;
  full.add(again, false, 0, {});
  EXPECT(full.ready() && !full.take().back);
}

// A crew does each part once, on its own few threads, and hands on a failure.
void crew() {
  Crew crew("crew");
  std::atomic<int> seen[37] = {};
  std::mutex mutex;
  std::set<std::thread::id> threads;
  for (int round = 0; round < 200; round++)
    crew.bands(37, [&](int from, int to) {
      for (int row = from; row < to; row++)
        seen[row]++;
      std::scoped_lock lock(mutex);
      threads.insert(std::this_thread::get_id());
    });
  EXPECT(std::all_of(std::begin(seen), std::end(seen), [](const auto &n) { return n == 200; }));
  EXPECT(threads.size() <= size_t(Crew::SIZE));
  std::string failure;
  try {
    crew.run(2, [](int part) {
      if (part == 1)
        throw std::runtime_error("part 1");
    });
  } catch (const std::exception &e) {
    failure = e.what();
  }
  EXPECT(failure == "part 1");
  int rows = 0;
  crew.bands(1, [&](int from, int to) { rows += to - from; });
  crew.bands(0, [&](int, int) { rows += 100; });
  EXPECT(rows == 1);
}

int main() {
  crew();
  servo();
  vergence();
  following();
  exposureQueue();
  markerServo();
  reserve();
  claims();
  askedProfile();
  hostGate();
  starvedTour();
  trackStamps();
  restarts();
  headLead();
  controllerFaults();
  scanTimes();
  missedWindows();
  tracksAtTheEdge();
  frameHomography();
  unsampledTrack();
  scanTurns();
  moveToTheEdge();
  edgeInsideTheRange();
  stillTargetsPastTheEdge();
  depth();
  laneQueue();
  laps();
  repair();
  journal();
  brakes();
  triggers();
  records();
  clockPair();
  printf("motion-units: %d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
