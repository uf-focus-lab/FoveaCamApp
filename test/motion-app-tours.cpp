// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// The Multi Tracking app's tours (core test 100) planned on Lane and Tour
// directly, as the motion stream drives them: refills a top-up apart, a
// replan spliced a lead ahead for every track sample and every list sent
// again, the tour restarted behind the windows it keeps.
//  - default: a stereo object at x −0.004 rad, a ring on L at 0 and a
//    one-row fastest strip on R at +0.004 rad, both on a 50 Hz code clock
//    with a one-period deadline, untouched; per strip axis in ±90° and per
//    phase of the code clock against the tour's start.
//  - object: the object tracked on a noisy dot running the strip's row, lost
//    and found again, the list sent again every 250 ms with a new strip axis
//    and now and then a new vergence, the tour stopped and started midway.
// No plan faults; every visit keeps a bounded gap; a fixed visit's window
// opens on a landed eye. PROFILE, CASE, AXES, PHASES, SECONDS narrow or widen
// the sweep, AXIS and PHASE pick one run of it; VERBOSE prints each run.
// The sweeps the fixes were found with (each fault deterministic):
//   CASE=default SECONDS=70 AXES=7 PHASES=4
//   CASE=object SECONDS=40 PHASES=4
#include "sweep.h"
#include "motion-rig.h"
#include <Motion/Tour.h>
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <string>
#include <vector>

using namespace Motion;
using namespace Rig;

namespace {

constexpr uint64_t T0 = 5'000'000'000;
constexpr double DEG = M_PI / 180;
constexpr uint32_t CODE_US = 20'000, OBJECT_US = 2000, READOUT_US = 9000;
constexpr double AMP_RAD = 0.1 * DEG;
// The stream's lead, top-up depth and refill depth, and its head horizons.
constexpr uint32_t LEAD_US = 8000, LOW_US = 60'000, DEPTH_US = 120'000;
constexpr uint64_t HEAD_HORIZON_US = 8000, TOUR_HEAD_US = 24'000;
// The wide camera (support/rig-tracked-tour.ts) and the dot's idle law.
constexpr double F = 2000, CX = 720, CY = 540;
constexpr uint32_t SAMPLE_US = 16'667, LATENCY_US = 20'000, MAX_AGE_US = 150'000;
constexpr uint32_t FOUND_US = 2'600'000, LOST_US = 1'400'000, RESEND_US = 250'000;
// Between two of its exposures a visit waits at most one resend interval and
// three code periods.
constexpr uint64_t GAP_US = RESEND_US + 3 * CODE_US;
// A tracked visit flies again within this of its track's return.
constexpr uint64_t REACQUIRE_US = 250'000;

const char *name(Fault f) {
  static const char *names[] = {"None", "Duration", "Range", "Slew", "Accel",
                                "Join", "Accuracy", "Late",  "Shape"};
  return names[int(f)];
}

Vec2 dirOf(double px, double py) { return {std::atan((px - CX) / F), std::atan((py - CY) / F)}; }

// The dot at `s` seconds: 600 → 900 px along y 590 px in 2 s, then again,
// as a tracker measures it: within about 0.7 px and 40 px/s.
Track dotAt(double s, uint64_t t_ref, uint32_t &seed) {
  const auto gauss = [&] {
    double sum = 0;
    for (int i = 0; i < 6; i++)
      sum += double(seed = seed * 1103515245u + 12345u) / 4294967296.0;
    return (sum - 3) * M_SQRT2;
  };
  const double u = std::fmod(s / 2, 1), px = 600 + 300 * u + 0.7 * gauss();
  Track t;
  t.id = 7;
  t.direction = dirOf(px, 590 + 0.7 * gauss());
  const double x = (px - CX) / F;
  t.velocity = {(150 + 40 * gauss()) / F / (1 + x * x), 0};
  t.t_ref_us = t_ref;
  t.max_age_us = MAX_AGE_US;
  return t;
}

enum class Kind { Object, Ring, Strip };

const char *kindName(Kind k) { return k == Kind::Object ? "object" : k == Kind::Ring ? "ring" : "strip"; }

struct Member {
  Kind kind;
  uint8_t eyes;
  Vec2 at;
  bool tracked;
};

struct Case {
  std::string name;
  bool lifted;
  std::vector<Member> members;
  double seconds;
  // From then on the list is sent again every 250 ms.
  double edits_from_s;
  double axis_deg;
  // The code clock's anchor after the tour's start, µs.
  uint32_t phase_us;
  // Midway the tour is stopped and started again; meanwhile every 3 s the
  // vergence switches between 1.5 m and parallel.
  bool restart = false;
};

struct Result {
  Fault fault = Fault::None;
  int lane = -1;
  uint64_t fault_at = 0;
  std::map<Kind, uint64_t> worst_gap;
  std::map<Kind, size_t> windows;
  // The longest wait of a tracked visit after its track's return.
  uint64_t worst_return = 0;
  // The tour's stop and start again, and whether its track was live then.
  uint64_t stopped_us = 0, started_us = 0, worst_restart = 0;
  bool started_live = false;
  // Windows drawn on an eye still in its transfer when they open.
  int unlanded = 0;
  uint64_t first_unlanded = 0;
};

struct Stream {
  const Case &c;
  Lane lanes[2];
  Tour tour;
  uint64_t n = T0;
  uint64_t origin = T0, start = T0;
  double axis_deg;
  bool live = false;
  bool have_track = false;
  Track track;
  uint32_t seed = 7;
  double distance_mm = PARALLEL;
  uint32_t next_id = 1;
  std::map<uint32_t, Kind> owner;
  std::map<uint32_t, bool> aimsAtTrack;
  std::map<uint32_t, Exposure> exposures;
  uint64_t drawn[2] = {0, 0};
  // When the track was lost and found again.
  std::vector<std::pair<uint64_t, uint64_t>> absent;
  Result result;

  explicit Stream(const Case &c)
      : c(c), lanes{Lane(rigConfig(0, c.lifted)), Lane(rigConfig(1, c.lifted))},
        tour(lanes[0], lanes[1]), axis_deg(c.axis_deg) {
    tour.setReadout({0, READOUT_US, READOUT_US});
    const Reference home{Target::direction(dirOf(765, 590))};
    for (int e = 0; e < 2; e++) {
      const Vec2 p = lanes[e].reference(home, double(T0));
      lanes[e].reset({int16_t(std::lround(p.x)), int16_t(std::lround(p.y))}, T0, 0);
    }
    n = start = T0 + 50'000;
    origin = n + c.phase_us;
  }

  Visit visitOf(const Member &m) {
    Visit v;
    v.id = next_id++;
    owner[v.id] = m.kind;
    aimsAtTrack[v.id] = m.tracked;
    v.eyes = m.eyes;
    v.cameras = (m.eyes & LEFT ? CAMERA_BIT_L : 0) | (m.eyes & RIGHT ? CAMERA_BIT_R : 0);
    v.ref.target = m.tracked ? Target::tracked(track) : Target::direction(m.at, distance_mm);
    if (m.kind == Kind::Object) {
      v.dwell_us = OBJECT_US;
      v.pulse_us[1] = v.pulse_us[2] = OBJECT_US;
      v.free_phase = true;
      return v;
    }
    v.dwell_us = CODE_US;
    v.ref.phase_anchor_us = origin;
    v.code_period_us = CODE_US;
    v.code_anchor_us = origin;
    v.deadline_us = CODE_US;
    if (m.kind == Kind::Ring) {
      v.ref.shape = Shape::ellipse({CODE_US, AMP_RAD, 1, 0, false});
      return v;
    }
    v.free_phase = true;
    v.ref.shape = Shape::rasterScan(1, CODE_US, 0, 8000, AMP_RAD, 0);
    v.ref.shape.raster.axis_rad = (axis_deg + 90) * DEG;
    for (int e = 0; e < 2; e++)
      if (m.eyes & (1 << e)) {
        Reference ref = v.ref;
        const Lane lane(lanes[e].config());
        if (lane.closest(ref, 0) != Fault::None)
          ref.shape = v.ref.shape;
        v.shape[e] = ref.shape;
        std::vector<Shape::Sweep> sweeps;
        if (lane.sweeps(ref, sweeps) == Fault::None && !sweeps.empty())
          v.sweep[e] = sweeps[0];
      }
    return v;
  }

  std::vector<Visit> list() {
    std::vector<Visit> out;
    for (const Member &m : c.members)
      if (!m.tracked || live)
        out.push_back(visitOf(m));
    return out;
  }

  bool failed(Fault f, int lane) {
    if (f == Fault::None || result.fault != Fault::None)
      return result.fault != Fault::None;
    result.fault = f;
    result.lane = lane;
    result.fault_at = n;
    return true;
  }

  void take() {
    for (int e = 0; e < 2; e++) {
      lanes[e].take();
      if (failed(lanes[e].lastFault(), e))
        return;
    }
    for (const Exposure &x : tour.take())
      if (!x.skipped)
        exposures[x.id] = x;
    // A fixed visit's window, once drawn, opens on an eye that has landed: a
    // track sample moves only the landings onto its track.
    for (int e = 0; e < 2; e++) {
      const uint64_t tail = lanes[e].tail().t_us;
      for (const auto &[id, x] : exposures)
        if ((x.eyes & (1 << e)) && !aimsAtTrack[x.visit_id] && x.window.open_us >= drawn[e] &&
            x.window.open_us < tail &&
            lanes[e].landing(double(x.window.open_us)) > x.window.open_us) {
          if (!result.unlanded++)
            result.first_unlanded = x.window.open_us;
          if (std::getenv("VERBOSE") && result.unlanded < 12)
            fprintf(stderr, "unlanded %s eye %d open +%.3f ms landing +%.3f ms\n",
                    kindName(owner[x.visit_id]), e, double(x.window.open_us - T0) / 1000,
                    double(lanes[e].landing(double(x.window.open_us)) - T0) / 1000);
        }
      drawn[e] = std::max(drawn[e], tail);
    }
  }

  bool extend(uint64_t until) {
    if (failed(tour.extend(until), -1))
      return false;
    take();
    return result.fault == Fault::None;
  }

  // A replan spliced a lead ahead: `bind` takes a track sample into the
  // planned pieces, otherwise the tour starts again with `visits`.
  bool replan(const std::vector<Visit> *visits) {
    uint64_t at[2];
    for (int e = 0; e < 2; e++)
      if (lanes[e].splice(n, LEAD_US, at[e]) != Fault::None)
        return !failed(Fault::Late, e);
    if (!visits) {
      for (int e = 0; e < 2; e++)
        lanes[e].retrack(track, at[e]);
      tour.retarget(track);
      return extend(std::max(at[0], at[1]) + HEAD_HORIZON_US) && extend(n + DEPTH_US);
    }
    // The tour starts again behind every window it keeps.
    uint64_t from = std::max(at[0], at[1]);
    for (auto it = exposures.begin(); it != exposures.end();)
      if (it->second.window.open_us >= from + 1000)
        it = exposures.erase(it);
      else {
        if (it->second.window.open_us >= from)
          from = std::max(from, it->second.window.close_us);
        ++it;
      }
    // It resumes at the visit after the last one kept.
    std::vector<Visit> rotated = *visits;
    const Exposure *kept = nullptr;
    for (const auto &[id, x] : exposures)
      if (!kept || x.window.open_us > kept->window.open_us)
        kept = &x;
    for (size_t k = 0; kept && k < rotated.size(); k++)
      if (owner[rotated[k].id] == owner[kept->visit_id]) {
        std::rotate(rotated.begin(), rotated.begin() + long(k + 1), rotated.end());
        break;
      }
    if (have_track)
      for (int e = 0; e < 2; e++)
        lanes[e].retrack(track, from);
    if (failed(tour.start(rotated, true, from), -1))
      return false;
    if (visits->empty())
      for (Lane &l : lanes)
        l.hold(from);
    return extend(from + TOUR_HEAD_US) && extend(n + DEPTH_US);
  }

  void sample(uint64_t at_us) {
    track = dotAt(double(at_us - LATENCY_US - start) / 1e6, at_us - LATENCY_US, seed);
    track.distance_mm = distance_mm;
    for (Lane &l : lanes)
      l.coast(track);
    have_track = true;
  }

  Result run() {
    const bool tracked =
        std::any_of(c.members.begin(), c.members.end(), [](const Member &m) { return m.tracked; });
    if (tracked) {
      live = true;
      sample(n);
    }
    std::vector<Visit> first = list();
    if (!replan(&first))
      return result;
    const uint64_t end = n + uint64_t(c.seconds * 1e6);
    uint64_t next_sample = n + SAMPLE_US, next_send = origin + uint64_t(c.edits_from_s * 1e6);
    const uint64_t stop_at = c.restart ? start + (end - start) / 2 : UINT64_MAX;
    uint64_t stopped = 0;
    // The loop's services land at uneven times: a fixed pattern of steps.
    static const uint32_t STEPS[] = {1700, 2300, 900, 3100, 1300, 2700};
    for (unsigned k = 0; n < end; k++) {
      n += STEPS[k % 6];
      for (Lane &l : lanes)
        l.retire(n > 30'000 ? n - 30'000 : 0);
      if (tracked && n >= next_sample) {
        next_sample += SAMPLE_US;
        const bool found = (n - start) % (FOUND_US + LOST_US) < FOUND_US;
        if (found) {
          sample(n);
          if (!live) {
            live = true;
            absent.back().second = n;
            if (!stopped) {
              const std::vector<Visit> v = list();
              if (!replan(&v))
                return result;
            }
          } else if (!stopped && !replan(nullptr))
            return result;
        } else if (live) {
          live = false;
          absent.push_back({n, end});
        }
      }
      if (n >= stop_at && !result.stopped_us) {
        stopped = result.stopped_us = n;
        const std::vector<Visit> none;
        if (!replan(&none))
          return result;
      } else if (stopped && n >= stopped + 500'000) {
        stopped = 0;
        origin = n + c.phase_us;
        result.started_us = n;
        result.started_live = live;
        const std::vector<Visit> v = list();
        if (!replan(&v))
          return result;
      }
      if (n >= next_send) {
        next_send += RESEND_US;
        if (c.edits_from_s >= 0 && n - start >= uint64_t(c.edits_from_s * 1e6) && !stopped) {
          axis_deg = -90 + std::fmod(axis_deg + 90 + 15, 180);
          if (c.restart && (n - start) % 3'000'000 < RESEND_US) {
            distance_mm = distance_mm == PARALLEL ? 1500 : PARALLEL;
            track.distance_mm = distance_mm;
          }
          const std::vector<Visit> v = list();
          if (!replan(&v))
            return result;
        }
      }
      // A stopped tour's lanes draw only until they rest.
      const bool resting = stopped && !lanes[0].tail().join.moving() && !lanes[1].tail().join.moving();
      if (!resting && std::min(lanes[0].tail().t_us, lanes[1].tail().t_us) < n + LOW_US &&
          !extend(n + DEPTH_US))
        return result;
    }
    // A tracked visit's gaps over its track's absence are its own.
    const auto excused = [&](Kind k, uint64_t a, uint64_t b) {
      for (const auto &[lost, found] : absent)
        if (k == Kind::Object && tracked && a < found + REACQUIRE_US && b > lost)
          return true;
      return false;
    };
    std::map<Kind, uint64_t> last;
    for (const auto &[id, x] : exposures) {
      const Kind k = owner[x.visit_id];
      const bool restarted = result.stopped_us && last.count(k) && x.window.open_us > result.stopped_us &&
                             last[k] < result.started_us + REACQUIRE_US;
      if (last.count(k) && !restarted && !excused(k, last[k], x.window.open_us))
        result.worst_gap[k] = std::max(result.worst_gap[k], x.window.open_us - last[k]);
      last[k] = x.window.open_us;
      result.windows[k]++;
    }
    for (const auto &[lost, found] : absent) {
      if (found + REACQUIRE_US >= end ||
          (result.stopped_us && found + REACQUIRE_US > result.stopped_us &&
           found < result.started_us + REACQUIRE_US))
        continue;
      uint64_t back = end - found;
      for (const auto &[id, x] : exposures)
        if (owner[x.visit_id] == Kind::Object && x.window.open_us > found)
          back = std::min(back, x.window.open_us - found);
      result.worst_return = std::max(result.worst_return, back);
    }
    // Every visit flies again soon after the tour starts again.
    if (result.started_us)
      for (const Member &m : c.members) {
        if (m.tracked && !result.started_live)
          continue;
        uint64_t back = end - result.started_us;
        for (const auto &[id, x] : exposures)
          if (owner[x.visit_id] == m.kind && x.window.open_us > result.started_us)
            back = std::min(back, x.window.open_us - result.started_us);
        result.worst_restart = std::max(result.worst_restart, back);
      }
    return result;
  }
};

} // namespace

int main() {
  const char *only = std::getenv("CASE");
  const char *profiles = std::getenv("PROFILE");
  const int axes = std::getenv("AXES") ? std::atoi(std::getenv("AXES")) : 3;
  const int phases = std::getenv("PHASES") ? std::atoi(std::getenv("PHASES")) : 2;
  int object_phases = std::getenv("PHASES") ? phases : 1;
  const int only_phase = std::getenv("PHASE") ? std::atoi(std::getenv("PHASE")) : -1;
  const char *only_axis = std::getenv("AXIS");
  const double seconds = std::getenv("SECONDS") ? std::atof(std::getenv("SECONDS")) : 0;
  const bool verbose = std::getenv("VERBOSE") != nullptr;
  int failures = 0, runs = 0;
  for (const bool lifted : {true, false}) {
    if (profiles && std::string(profiles) != (lifted ? "lifted" : "baseline"))
      continue;
    const std::vector<Member> fixed = {{Kind::Object, LEFT | RIGHT, {-0.004, 0}, false},
                                       {Kind::Ring, LEFT, {0, 0}, false},
                                       {Kind::Strip, RIGHT, {0.004, 0}, false}};
    std::vector<Case> cases;
    for (int a = 0; a < axes; a++)
      for (int p = 0; p < phases; p++) {
        const double axis = axes > 1 ? -90 + 180.0 * a / (axes - 1) : 0;
        const uint32_t phase = uint32_t(CODE_US * p / phases);
        cases.push_back({"default", lifted, fixed, seconds ? seconds : 2.2, -1, axis, phase});
      }
    // Cut: the moving object on the baseline filter, and its last 1.5 s.
    if (!lifted && !fullSweep())
      object_phases = 0;
    std::vector<Member> object = fixed;
    object[0].tracked = true;
    for (int p = 0; p < object_phases; p++)
      cases.push_back({"object", lifted, object, seconds ? seconds : fullSweep() ? 6 : 4.5, 0, -90,
                       uint32_t(CODE_US * p / object_phases), true});
    for (const Case &c : cases) {
      if ((only && c.name != only) || (only_phase >= 0 && int(c.phase_us) != only_phase) ||
          (only_axis && c.axis_deg != std::atof(only_axis)))
        continue;
      runs++;
      Stream s(c);
      const Result r = s.run();
      std::string gaps;
      bool bad = r.fault != Fault::None;
      for (const auto &[k, g] : r.worst_gap) {
        gaps += std::string(" ") + kindName(k) + " " + std::to_string(r.windows.at(k)) + " max " +
                std::to_string(g / 1000) + " ms";
        bad = bad || g > GAP_US;
      }
      if (r.unlanded) {
        gaps += " " + std::to_string(r.unlanded) + " windows unlanded from +" +
                std::to_string((r.first_unlanded - T0) / 1000) + " ms";
        bad = true;
      }
      if (r.worst_restart) {
        gaps += " restarted <= " + std::to_string(r.worst_restart / 1000) + " ms";
        bad = bad || r.worst_restart > REACQUIRE_US;
      }
      if (r.worst_return) {
        gaps += " back <= " + std::to_string(r.worst_return / 1000) + " ms";
        bad = bad || r.worst_return > REACQUIRE_US;
      }
      if (bad || verbose)
        printf("%s %s/%s axis %+.0f° phase %u µs:%s%s\n", bad ? "FAIL" : "pass",
               lifted ? "lifted" : "baseline", c.name.c_str(), c.axis_deg, c.phase_us, gaps.c_str(),
               r.fault != Fault::None
                   ? (std::string(" fault ") + name(r.fault) + " lane " + std::to_string(r.lane) +
                      " at +" + std::to_string((r.fault_at - T0) / 1000) + " ms")
                         .c_str()
                   : "");
      failures += bad;
    }
  }
  printf("motion-app-tours: %d runs, %d failures\n", runs, failures);
  return failures ? 1 : 0;
}
