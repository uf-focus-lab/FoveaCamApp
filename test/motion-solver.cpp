// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// The kinematics stage against an independent plant: every emitted command
// is played through a 20 kHz hold into a fine RK4 integration of the driver
// filter and mirror, and the mirror is compared with the intended path
// inside the windows. Profiles: baseline (120 Hz setting), lifted (5 kHz
// setting) and filter-free, datasheet mirror 317 Hz, Q 13.
#include "sweep.h"
#include <Motion/Response.h>
#include <Motion/Tour.h>
#include <complex>
#include <chrono>
#include <cstdio>
#include <map>
#include <string>
#include <tuple>

using namespace Motion;

static int failures = 0, checks = 0;
#define EXPECT(cond)                                                           \
  do {                                                                         \
    checks++;                                                                  \
    if (!(cond)) {                                                             \
      failures++;                                                              \
      printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #cond);                    \
    }                                                                          \
  } while (0)

static std::vector<Shape::Sweep> sweepsOf(const Lane &lane, const Reference &ref, uint32_t lead_us = 0,
                                          double tolerance_d = 0) {
  std::vector<Shape::Sweep> out;
  const Fault f = lane.sweeps(ref, out, lead_us, tolerance_d);
  EXPECT(f == Fault::None);
  return f == Fault::None ? out : std::vector<Shape::Sweep>{{0, 0}};
}

constexpr double PI = 3.14159265358979323846, DEG = PI / 180;
constexpr uint64_t T0 = 3'000'000'000;
constexpr double GAIN_V_PER_RAD = 1100;
constexpr double TICK_US = Protocol::Limits::TICK_US;
// The tick hold delays the drive by half a tick on average.
constexpr double HOLD_US = TICK_US / 2;
// Mirror error inside a window against the nominal plant: the exposed
// fitting tolerance plus quantisation.
constexpr double WINDOW_ERROR_D = 2.0;
// What a repeating scan's sweep is held to, d.
const double SCAN_D = Tolerance{}.scan_d;
// Residual ringing amplitude at window open against the nominal plant.
constexpr double RESIDUAL_D = 1.0;

static double toD(double rad) { return rad * GAIN_V_PER_RAD * D_PER_VOLT; }

struct Profile {
  const char *name;
  double corner_hz;
};
const Profile PROFILES[] = {{"baseline", 72}, {"lifted", 3000}, {"filter-free", 0}};

// The plant as the rig has it; the lane's model is the nominal one.
struct Physical {
  double corner_hz, resonance_hz = 317, q = 13, gain = 1, delay_us = 0;
};

static double blendPeriods = 0;

static LaneConfig config(const Profile &p) {
  LaneConfig c;
  c.model.raw = false;
  c.model.a2v.x[7] = float(GAIN_V_PER_RAD);
  c.model.a2v.y[8] = float(GAIN_V_PER_RAD);
  for (Mirror::Plant &m : c.plant) {
    m.filter_corner_hz = float(p.corner_hz);
    m.resonance_hz = 317;
    m.q = 13;
    m.delay_us = float(HOLD_US);
  }
  c.blend_periods = blendPeriods;
  return c;
}

// Fifth-order Bessel in controllable form, then the mirror pole pair.
struct Axis {
  Physical p;
  double z[5] = {}, m = 0, dm = 0;

  double wn() const { return 2 * PI * p.corner_hz * 1e-6 / 2.42741070215263; }
  double wr() const { return 2 * PI * p.resonance_hz * 1e-6; }
  void rest(double u) {
    for (double &v : z)
      v = 0;
    z[0] = u / 945;
    m = p.corner_hz > 0 ? u : u;
    dm = 0;
  }
  void derivative(const double (&s)[7], double u, double (&d)[7]) const {
    double filtered = u;
    for (double &v : d)
      v = 0;
    if (p.corner_hz > 0) {
      for (int i = 0; i < 4; i++)
        d[i] = wn() * s[i + 1];
      d[4] = wn() * (u - 945 * s[0] - 945 * s[1] - 420 * s[2] - 105 * s[3] - 15 * s[4]);
      filtered = 945 * s[0];
    }
    d[5] = s[6];
    d[6] = wr() * wr() * (filtered - s[5]) - wr() / p.q * s[6];
  }
  void step(double u, double h) {
    double s[7] = {z[0], z[1], z[2], z[3], z[4], m, dm}, k[4][7], tmp[7];
    const double w[3] = {0.5, 0.5, 1};
    for (int stage = 0; stage < 4; stage++) {
      for (int i = 0; i < 7; i++)
        tmp[i] = stage ? s[i] + w[stage - 1] * h * k[stage - 1][i] : s[i];
      derivative(tmp, u, k[stage]);
    }
    for (int i = 0; i < 7; i++)
      s[i] += h * (k[0][i] + 2 * k[1][i] + 2 * k[2][i] + k[3][i]) / 6;
    for (int i = 0; i < 5; i++)
      z[i] = s[i];
    m = s[5];
    dm = s[6];
  }
};

// The emitted segments as the controller plays them: evaluated every tick
// and held.
struct Command {
  std::vector<uint64_t> starts;
  std::vector<Point16> p0s;
  std::vector<Segment> segments;
  Point16 rest;

  explicit Command(const std::deque<Emitted> &h, Point16 held) : rest(held) {
    for (const Emitted &e : h) {
      starts.push_back(e.t_us);
      p0s.push_back(e.p0);
      segments.push_back(e.segment);
    }
  }
  Vec2 operator()(double t) const {
    const double tick = std::floor(t / TICK_US) * TICK_US;
    if (starts.empty() || tick < double(starts.front()))
      return {double(rest.x), double(rest.y)};
    size_t i = std::upper_bound(starts.begin(), starts.end(), uint64_t(tick)) - starts.begin() - 1;
    if (i >= segments.size())
      i = segments.size() - 1;
    const Sample s = evaluate(p0s[i], segments[i], float(tick - double(starts[i])));
    return {s.x, s.y};
  }
};

// Mirror position and rate, per µs from `from`.
struct Played {
  double from;
  std::vector<Vec2> at, rate;
  Vec2 operator()(double t) const { return at[size_t(std::lround(t - from))]; }
  Vec2 speed(double t) const { return rate[size_t(std::lround(t - from))]; }
};

// Each axis through its own plant; both share the delay and gain of `px`.
static Played simulate(const Command &u, const Physical &px, const Physical &py, double from,
                       double until) {
  Axis x{px}, y{py};
  const Vec2 start = u(from - px.delay_us);
  x.rest(start.x);
  y.rest(start.y);
  Played r{from};
  for (double t = from; t <= until; t += 1) {
    r.at.push_back(Vec2{x.m, y.m} * px.gain);
    r.rate.push_back(Vec2{x.dm, y.dm} * px.gain);
    const Vec2 a = u(t - px.delay_us);
    x.step(a.x, 1);
    y.step(a.y, 1);
  }
  return r;
}

static Played simulate(const Command &u, const Physical &p, double from, double until) {
  return simulate(u, p, p, from, until);
}

// Worst distance between mirror and intended path over [open, close).
template <class Intended>
static double windowError(const Played &r, const Intended &path, double open, double close) {
  double worst = 0;
  for (double t = open; t < close; t += 1)
    worst = std::max(worst, peak(r(t) - path(t)));
  return worst;
}

// Amplitude the mirror would ring at about the intended path: deviation
// and its rate over the resonance.
template <class Intended>
static double residual(const Played &r, const Intended &path, double t, const Physical &p) {
  const Vec2 e = r(t) - path(t);
  const Vec2 v = r.speed(t) - (path(t + 1) - path(t - 1)) / 2.0;
  const double w = 2 * PI * p.resonance_hz * 1e-6;
  return std::max(std::hypot(e.x, v.x / w), std::hypot(e.y, v.y / w));
}

static Physical nominal(const Profile &p) { return {p.corner_hz}; }

// ---- rings -----------------------------------------------------------------

struct RingRun {
  Fault fault;
  double drive, amplitude, phase_us, error, residual;
  // The part of the asked amplitude drawn.
  double reach = 1;
};

static double driveRatio(const Profile &p, double hz) {
  Mirror::Plant m = config(p).plant[0];
  m.delay_us = 0;
  double re, im;
  Mirror::response(m, hz, re, im);
  return 1 / std::hypot(re, im);
}

// A visit from rest at the center onto a ring; the exposure is the first
// two periods after landing.
static RingRun ring(const Profile &profile, double amp, double hz, const Physical &plant) {
  Lane lane(config(profile));
  const uint32_t P = uint32_t(std::lround(1e6 / hz));
  Reference ref{Target::angle({0, 0}), Shape::ellipse({P, amp * DEG, 1, 0, false}), T0};
  RingRun out{lane.closest(ref), driveRatio(profile, hz)};
  out.reach = ref.shape.ring.amp_rad / (amp * DEG);
  amp *= out.reach;
  lane.reset({0, 0}, T0, 1);
  if (out.fault == Fault::None)
    out.fault = lane.follow(ref, T0);
  if (out.fault != Fault::None)
    return out;
  const double open = double(lane.landing(double(lane.earliest()) + 1)), close = open + 2.0 * P;
  out.fault = lane.extend(uint64_t(close) + 20'000);
  if (out.fault != Fault::None)
    return out;
  const Played r = simulate(Command(lane.history(), {0, 0}), plant, double(T0), close + 1);
  const auto path = [&](double t) { return lane.reference(ref, t); };
  out.error = windowError(r, path, open, close);
  out.residual = residual(r, path, open, plant);
  double radius = 0, lag = 0;
  int n = 0;
  for (double t = open; t < close; t += 1, n++) {
    const Vec2 m = r(t), q = path(t);
    radius += std::hypot(m.x, m.y);
    lag += std::remainder(std::atan2(q.y, q.x) - std::atan2(m.y, m.x), 2 * PI);
  }
  out.amplitude = radius / n / toD(amp * DEG);
  out.phase_us = lag / n / (2 * PI * hz) * 1e6;
  return out;
}

static void rings() {
  const double rates[] = {5, 20, 50, 100, 150, 200, 300, 400};
  for (const double amp : {0.1, 0.5}) {
    printf("  ring %.1f deg from rest, two periods exposed after landing:\n", amp);
    printf("    profile        Hz |  drive  drawn  amplitude  phase us  error d  ring d\n");
    for (const Profile &p : PROFILES) {
      for (const double hz : rates) {
        const RingRun r = ring(p, amp, hz, nominal(p));
        EXPECT(r.fault == Fault::None);
        printf("    %-12s %4.0f |  %5.2f  %4.0f%%  %9.4f  %8.2f  %7.3f  %6.3f\n", p.name, hz, r.drive,
               100 * r.reach, r.amplitude, r.phase_us, r.error, r.residual);
        EXPECT(r.error <= WINDOW_ERROR_D);
        EXPECT(std::fabs(r.amplitude - 1) <= WINDOW_ERROR_D / toD(r.reach * amp * DEG));
        EXPECT(r.residual <= RESIDUAL_D);
      }
    }
  }
}

// ---- sweeps ----------------------------------------------------------------

struct SweepRun {
  Fault fault;
  double error = 0, residual = 0, departure_us = 0, valid = 0;
};

// One-row raster of ±amp at `hz` with blended returns; the exposure is the
// first row after landing. Departure: when, relative to the mirror window
// close, the command stops following the row it drew.
// The fastest sweep depends on the model only: planned once per case.
static Fault fastest(const Profile &profile, Lane &lane, Reference &ref, uint32_t P) {
  static std::map<std::tuple<double, double, uint32_t, uint32_t>, std::pair<Fault, Shape>> plans;
  const auto key = std::make_tuple(profile.corner_hz, ref.shape.raster.amp_x_rad,
                                   ref.shape.raster.row_us, P);
  auto it = plans.find(key);
  if (it == plans.end()) {
    Reference planned = ref;
    const Fault f = P ? lane.closest(planned, P) : lane.closest(planned, 0);
    it = plans.emplace(key, std::make_pair(f, planned.shape)).first;
  }
  ref.shape = it->second.second;
  return it->second.first;
}

static SweepRun sweep(const Profile &profile, double amp, double hz, const Physical &plant,
                      bool departure = true) {
  Lane lane(config(profile));
  const uint32_t P = uint32_t(std::lround(1e6 / hz));
  const uint64_t anchor = T0 + 40'000;
  Reference ref{Target::angle({0, 0}), Shape::rasterScan(1, P, 0, 1, amp * DEG, 0), anchor};
  SweepRun out{fastest(profile, lane, ref, P)};
  if (out.fault != Fault::None)
    return out;
  out.valid = double(ref.shape.raster.row_us) / P;
  lane.reset({0, 0}, T0, 1);
  out.fault = lane.visit(ref, T0, anchor);
  if (out.fault != Fault::None)
    return out;
  const double open = double(anchor), close = open + ref.shape.raster.row_us;
  out.fault = lane.extend(uint64_t(close) + P + 20'000);
  if (out.fault != Fault::None)
    return out;
  const Played r = simulate(Command(lane.history(), {0, 0}), plant, double(T0), close + P);
  const auto path = [&](double t) { return lane.reference(ref, t); };
  out.error = windowError(r, path, open, close);
  out.residual = residual(r, path, open, plant);
  if (!departure)
    return out;
  // The row continued: the same sweep, four times as long.
  const uint32_t row_us = ref.shape.raster.row_us;
  Lane row(config(profile));
  Reference longer = ref;
  longer.shape = Shape::rasterScan(1, 4 * row_us, 0, 1, 4 * amp * DEG, 0);
  longer.target = Target::angle({3 * amp * DEG, 0});
  if (fastest(profile, row, longer, 0) != Fault::None)
    return out;
  row.reset({0, 0}, T0, 1);
  row.visit(longer, T0, anchor);
  for (double t = open; t < close + P; t += 1) {
    Vec2 a[3], b[3];
    lane.command(t, a);
    row.command(t, b);
    if (peak(a[0] - b[0]) > 1e-6) {
      out.departure_us = t - close;
      break;
    }
  }
  return out;
}

static void sweeps() {
  printf("  sweep (one row of a raster, blended return), first row exposed:\n");
  printf("    profile      amp    Hz |  valid   error d  ring d  departure us  lag us\n");
  for (const Profile &p : PROFILES) {
    const Vec2 lag = Lane(config(p)).lag();
    for (const double amp : {0.1, 0.5})
      for (const double hz : {20.0, 50.0, 100.0}) {
        // Cut: the smaller sweep, and the filter-free lane, which the rig has not.
        if (!fullSweep() && (amp == 0.1 || !p.corner_hz))
          continue;
        const SweepRun s = sweep(p, amp, hz, nominal(p));
        if (s.fault != Fault::None) {
          printf("    %-11s %4.1f  %4.0f | refused (fault %d)\n", p.name, amp, hz, int(s.fault));
          continue;
        }
        printf("    %-11s %4.1f  %4.0f | %6.2f%%  %7.3f  %6.3f  %12.0f  %6.0f\n", p.name, amp, hz,
               100 * s.valid, s.error, s.residual, s.departure_us, lag.x);
        EXPECT(s.error <= WINDOW_ERROR_D);
        EXPECT(s.residual <= RESIDUAL_D);
        EXPECT(std::fabs(s.departure_us) <= HOLD_US);
      }
  }
}

// ---- transfers onto a moving track ------------------------------------------

struct JumpRun {
  Fault fault;
  double transfer_us = 0, error = 0, residual = 0;
};

// From rest 2 deg away onto a track moving at 0.3 rad/s; a 5 ms window
// opens at landing.
static JumpRun jump(const Profile &profile, const Physical &plant) {
  Lane lane(config(profile));
  Track track;
  track.id = 7;
  track.direction = {-1 * DEG, 0.5 * DEG};
  track.velocity = {0.3, -0.1};
  track.t_ref_us = T0;
  const Reference ref{Target::tracked(track)};
  lane.reset({int16_t(std::lround(toD(1 * DEG))), 0}, T0, 1);
  JumpRun out;
  out.transfer_us = lane.transferTo(ref, T0);
  out.fault = lane.visit(ref, T0, T0 + uint64_t(out.transfer_us));
  const double open = double(T0) + out.transfer_us, close = open + 5000;
  lane.expose({uint64_t(open), uint64_t(close)});
  if (out.fault == Fault::None)
    out.fault = lane.extend(uint64_t(close) + 20'000);
  if (out.fault != Fault::None)
    return out;
  const Played r = simulate(Command(lane.history(), lane.history().front().p0), plant,
                              double(T0), close + 1);
  const auto path = [&](double t) { return lane.reference(ref, t); };
  out.error = windowError(r, path, open, close);
  out.residual = residual(r, path, open, plant);
  return out;
}

static void jumps() {
  printf("  jump 2 deg from rest onto a moving track, 5 ms window at landing:\n");
  for (const Profile &p : PROFILES) {
    const JumpRun j = jump(p, nominal(p));
    printf("    %-12s transfer %6.0f us  error %.3f d  ring %.3f d  fault %d\n", p.name,
           j.transfer_us, j.error, j.residual, int(j.fault));
    EXPECT(j.fault == Fault::None);
    EXPECT(j.error <= WINDOW_ERROR_D);
    EXPECT(j.residual <= RESIDUAL_D);
  }
}

// ---- model error -------------------------------------------------------------

static void robustness(double periods) {
  blendPeriods = periods;
  printf("  model error, blends of at least %.0f resonance periods (plant differs from the\n"
         "  model; worst window error d / ring d):\n", periods);
  struct Change {
    const char *name;
    void (*apply)(Physical &);
  };
  const Change changes[] = {
      {"nominal", [](Physical &) {}},
      {"resonance +5%", [](Physical &p) { p.resonance_hz *= 1.05; }},
      {"resonance -5%", [](Physical &p) { p.resonance_hz *= 0.95; }},
      {"Q +30%", [](Physical &p) { p.q *= 1.3; }},
      {"Q -30%", [](Physical &p) { p.q *= 0.7; }},
      {"gain +3%", [](Physical &p) { p.gain *= 1.03; }},
      {"gain -3%", [](Physical &p) { p.gain *= 0.97; }},
      {"delay +100 us", [](Physical &p) { p.delay_us += 100; }},
      {"delay -25 us", [](Physical &p) { p.delay_us -= 25; }},
  };
  const auto cell = [](Fault f, double e, double r) {
    char buf[32];
    if (f != Fault::None)
      snprintf(buf, sizeof buf, "   refused  ");
    else
      snprintf(buf, sizeof buf, " %5.1f/%-5.1f", e, r);
    return std::string(buf);
  };
  printf("    profile      change         |  ring 50 Hz  ring 100 Hz  sweep 50 Hz   jump\n");
  for (const Profile &p : PROFILES) {
    // Baseline blends are longer than four periods already.
    if (periods > 0 && p.corner_hz > 0 && p.corner_hz < 100)
      continue;
    for (const Change &c : changes) {
      // Gain and delay errors do not depend on the blends.
      if (periods > 0 && (c.name[0] == 'g' || c.name[0] == 'd'))
        continue;
      Physical plant = nominal(p);
      c.apply(plant);
      const RingRun a = ring(p, 0.5, 50, plant), b = ring(p, 0.5, 100, plant);
      const SweepRun s = sweep(p, 0.5, 50, plant, false);
      const JumpRun j = jump(p, plant);
      printf("    %-12s %-14s |%s", p.name, c.name, cell(a.fault, a.error, a.residual).c_str());
      printf("%s%s", cell(b.fault, b.error, b.residual).c_str(),
             cell(s.fault, s.error, s.residual).c_str());
      printf("%s\n", cell(j.fault, j.error, j.residual).c_str());
    }
  }
  blendPeriods = 0;
}

// ---- tours ---------------------------------------------------------------

// Visits per second of a repeating three-target tour, 2 ms dwell, targets
// 2 deg apart.
static double tourRate(const LaneConfig &c) {
  Lane left(c), right(c);
  left.reset({0, 0}, T0, 1);
  right.reset({0, 0}, T0, 1);
  Tour tour(left, right);
  std::vector<Visit> visits;
  const Vec2 at[3] = {{0, 0}, {2 * DEG, 0}, {1 * DEG, 1.7 * DEG}};
  for (int i = 0; i < 3; i++) {
    Visit v;
    v.id = uint32_t(i);
    v.ref = {Target::direction(at[i])};
    v.dwell_us = 2000;
    visits.push_back(v);
  }
  tour.start(visits, true, T0);
  const uint64_t span = 500'000;
  EXPECT(tour.extend(T0 + span) == Fault::None);
  size_t n = 0;
  for (const Exposure &e : tour.planned())
    if (e.window.close_us <= T0 + span)
      n++;
  return double(n) * 1e6 / span;
}

static void tours() {
  printf("  three-target tour (2 deg apart, 2 ms dwell), visits per second:\n");
  LaneConfig identity;
  identity.model = config(PROFILES[0]).model;
  for (Mirror::Plant &m : identity.nominal)
    m = Mirror::nominal(Protocol::Limits::BASELINE_FILTER_HZ);
  printf("    identity, judged by the nominal mirror %6.1f\n", tourRate(identity));
  for (const Profile &p : PROFILES) {
    const LaneConfig c = config(p);
    const Vec2 lag = Lane(c).lag();
    printf("    %-12s lag %6.0f us        %6.1f\n", p.name, lag.x, tourRate(c));
  }
}

// ---- held tours against the plant ---------------------------------------------

struct HeldRun {
  double rate = 0, open = 0, close = 0, worst = 0, scale = 0;
  size_t exposures = 0;
};

// Alternating ±0.25 V holds on both eyes, `dwell_us` each, the plant
// simulated from the played command: the worst displacement from the
// target at open, at close and anywhere inside a window, and the step the
// window means recover as a fraction of the commanded one.
static HeldRun held(const LaneConfig &c, const Physical &plant, uint32_t dwell_us) {
  Lane left(c), right(c);
  left.reset({0, 0}, T0, 1);
  right.reset({0, 0}, T0, 1);
  Tour tour(left, right);
  const double volts[2] = {0.25, -0.25};
  std::vector<Visit> visits;
  for (int i = 0; i < 2; i++) {
    Visit v;
    v.id = uint32_t(i);
    v.ref = {Target::volts({volts[i], 0})};
    v.dwell_us = dwell_us;
    visits.push_back(v);
  }
  tour.start(visits, true, T0);
  const uint64_t span = 400'000;
  EXPECT(tour.extend(T0 + span + 100'000) == Fault::None);
  const Played r = simulate(Command(left.history(), {0, 0}), plant, double(T0),
                              double(T0 + span) + 1);
  HeldRun out;
  double sum[2] = {}, n[2] = {};
  for (const Exposure &x : tour.planned()) {
    if (x.skipped || x.window.close_us > T0 + span)
      continue;
    out.exposures++;
    const Vec2 target{volts[x.visit_id] * D_PER_VOLT, 0};
    const double open = double(x.window.open_us), close = double(x.window.close_us);
    out.open = std::max(out.open, peak(r(open) - target));
    out.close = std::max(out.close, peak(r(close) - target));
    out.worst = std::max(out.worst, windowError(r, [&](double) { return target; }, open, close));
    double mean = 0;
    for (double t = open; t < close; t += 1)
      mean += r(t).x;
    sum[x.visit_id] += mean / (close - open);
    n[x.visit_id]++;
  }
  out.rate = double(out.exposures) * 1e6 / span;
  out.scale = (sum[0] / n[0] - sum[1] / n[1]) / ((volts[0] - volts[1]) * D_PER_VOLT);
  return out;
}

static void heldTours() {
  printf("  held ±0.25 V tour, plant simulated (displacement d at open / close / worst,\n"
         "  recovered step):\n");
  printf("    plan                         dwell |  visits/s  open   close  worst   step\n");
  // Without records the lanes are ideal, judged by the nominal mirror; the
  // rig's differs.
  LaneConfig identity;
  for (Mirror::Plant &m : identity.nominal)
    m = Mirror::nominal(Protocol::Limits::BASELINE_FILTER_HZ);
  const struct {
    const char *name;
    LaneConfig config;
    Physical plant;
  } cases[] = {
      {"baseline, identity", identity, nominal(PROFILES[0])},
      {"baseline, identity, 320 Q29", identity, {72, 320, 29}},
      {"baseline, identity, 300 Q20", identity, {72, 300, 20}},
      {"baseline, records", config(PROFILES[0]), nominal(PROFILES[0])},
      {"lifted, records", config(PROFILES[1]), nominal(PROFILES[1])},
  };
  for (const auto &k : cases)
    for (const uint32_t dwell : {2200u, 7550u}) {
      const HeldRun h = held(k.config, k.plant, dwell);
      printf("    %-28s %5u |  %8.1f  %5.2f  %5.2f  %5.2f  %6.4f\n", k.name, dwell, h.rate, h.open,
             h.close, h.worst, h.scale);
      EXPECT(h.exposures > 10);
      EXPECT(h.open <= WINDOW_ERROR_D);
      EXPECT(h.close <= WINDOW_ERROR_D);
      EXPECT(h.worst <= WINDOW_ERROR_D);
      EXPECT(std::fabs(h.scale - 1) <= 0.01);
    }
}

// ---- the reported mirror of an uncompensated lane ------------------------------

// Fundamental of `y` over whole periods of `hz`, as a complex amplitude.
template <class Signal>
static std::complex<double> fundamental(Signal y, double from, double periods, double hz,
                                        double step) {
  const double w = 2 * PI * hz * 1e-6, span = periods * 1e6 / hz;
  std::complex<double> sum = 0;
  int n = 0;
  for (double t = from; t < from + span; t += step, n++)
    sum += y(t) * std::exp(std::complex<double>(0, -w * t));
  return 2.0 * sum / double(n);
}

// A ring on an ideal lane: the Played the stream reports as the mirror
// against the RK4 plant, both driven by the played command.
static void reported() {
  printf("  uncompensated ring, reported mirror against the RK4 plant (nominal mirror):\n");
  printf("      Hz |  |H| reported  |H| plant   ratio   phase error %%cycle\n");
  const Mirror::Plant nominal = Mirror::nominal(Protocol::Limits::BASELINE_FILTER_HZ);
  for (const double hz : {10.0, 40.0, 55.0, 80.0}) {
    LaneConfig c;
    c.nominal[0] = c.nominal[1] = nominal;
    Lane lane(c);
    lane.reset({0, 0}, T0, 1);
    const uint32_t P = uint32_t(std::lround(1e6 / hz));
    const Reference ref{Target::volts({0, 0}), Shape::ellipse({P, 2.0, 1, 0, false}), T0};
    lane.follow(ref, T0);
    const double from = double(T0) + 300'000, periods = std::ceil(hz / 5), until = from + periods * P;
    EXPECT(lane.extend(uint64_t(until) + 20'000) == Fault::None);
    const Command u(lane.history(), {0, 0});
    const Played plant = simulate(u, {72, 317, 13}, double(T0), until + 1);
    Motion::Response response;
    const Mirror::Plant both[2] = {nominal, nominal};
    EXPECT(response.configure(both, uint32_t(TICK_US), 200));
    std::map<uint64_t, double> reportedX;
    for (const auto &[t, y] : response.sample(uint64_t(T0), uint64_t(until) + 1, 0,
                                              [&](double t) { return u(t); }))
      reportedX[t] = y.x;
    const auto command = fundamental([&](double t) { return u(t).x; }, from, periods, hz, 50);
    const auto truth = fundamental([&](double t) { return plant(t).x; }, from, periods, hz, 50);
    const auto modelled = fundamental([&](double t) { return reportedX.at(uint64_t(t)); }, from,
                                      periods, hz, 200);
    const auto h = modelled / command, g = truth / command;
    const double ratio = std::abs(h) / std::abs(g);
    const double phase = std::remainder(std::arg(h) - std::arg(g), 2 * PI) / (2 * PI) * 100;
    printf("    %4.0f |  %11.4f  %9.4f  %6.4f  %8.3f\n", hz, std::abs(h), std::abs(g), ratio, phase);
    EXPECT(std::fabs(ratio - 1) <= 0.01);
    EXPECT(std::fabs(phase) <= 1);
  }
}

// ---- declared sweeps against the plant ---------------------------------------

// The rig's L x record: lane model and physical plant, the delay counting
// the hold. Without a record, the lane is ideal and judged by the nominal
// mirror.
struct Rig {
  const char *name;
  double corner_hz;
  bool record;
};
const Rig RIGS[] = {{"no record, baseline", 72, false},
                    {"record, baseline", 72, true},
                    {"record, lifted", 600, true}};
constexpr double REC_HZ = 319.64, REC_Q = 29.65, REC_DELAY_US = 25;
// Rig scale, px per volt, for the residual table.
constexpr double PX_PER_V = 31.4;

static LaneConfig rigConfig(const Rig &r) {
  LaneConfig c;
  for (int a = 0; a < 2; a++) {
    Mirror::Plant m;
    m.filter_corner_hz = float(r.corner_hz);
    m.resonance_hz = float(REC_HZ);
    m.q = float(REC_Q);
    m.delay_us = float(REC_DELAY_US);
    // As a record gives it: tilt per drive unit.
    m.gain = float(1.0 / 1100 / D_PER_VOLT);
    (r.record ? c.plant[a] : c.nominal[a]) =
        r.record ? m : Mirror::nominal(float(r.corner_hz / Mirror::CORNER_PER_SETTING));
    if (r.record)
      c.spread[a] = {float(REC_HZ * 0.98), float(REC_HZ * 1.02), float(REC_Q * 0.75),
                     float(REC_Q * 1.25)};
  }
  return c;
}

static Physical rigPlant(const Rig &r) {
  return r.record ? Physical{r.corner_hz, REC_HZ, REC_Q, 1, REC_DELAY_US - HOLD_US}
                  : Physical{r.corner_hz};
}

struct Span {
  double start = 0, length = 0;
};

struct SawRun {
  Fault fault = Fault::None;
  // Declared across the record's spread, and for the record alone.
  Span spread, declared, truth;
  // Worst distance of the reported mirror from RK4 over two periods, d.
  double reported = 0;
  // Worst deviation from the line inside the declared sweep, d, and when
  // after its start the mirror holds the tolerance for good, µs.
  double worst = 0, late = 0;
  // Worst deviation inside the sweep declared across the spread, d.
  double worstSpread = 0;
  // Speed along the row, d/µs.
  double rate = 0;
};

// A sawtooth along x: one raster row of 70 % of the period, flyback 30 %,
// at the lane's limits for that period, as the rig scans it.
static SawRun saw(const Rig &rig, LaneConfig c, double amp_v, double hz, const Physical &plant,
                  double tolerance_d, double hold_d = 0) {
  hold_d = hold_d > 0 ? hold_d : tolerance_d;
  c.tolerance.scan_d = tolerance_d;
  Lane lane(c);
  const uint32_t P = uint32_t(std::lround(1e6 / hz));
  const uint64_t anchor = T0 + 400'000;
  const uint32_t lead = rig.record ? 0 : uint32_t(std::ceil(lane.lag().x));
  Reference ref{Target::volts({0, 0}),
                Shape::rasterScan(1, uint32_t(0.7 * P), 0, uint32_t(0.3 * P), amp_v, 0), anchor};
  SawRun out;
  out.fault = lane.closest(ref, P);
  if (out.fault != Fault::None)
    return out;
  out.rate = 2 * amp_v * D_PER_VOLT / ref.shape.raster.row_us;
  std::vector<Shape::Sweep> spread, declared;
  if ((out.fault = lane.sweeps(ref, spread, lead, tolerance_d)) != Fault::None)
    return out;
  out.spread = {double(spread[0].start_us), double(spread[0].length_us)};
  LaneConfig alone = c;
  for (Mirror::Spread &w : alone.spread)
    w = {};
  if ((out.fault = Lane(alone).sweeps(ref, declared, lead, tolerance_d)) != Fault::None)
    return out;
  out.declared = {double(declared[0].start_us), double(declared[0].length_us)};
  Reference drawn = ref;
  drawn.phase_anchor_us = anchor - lead;
  lane.reset({0, 0}, T0, 1);
  out.fault = lane.follow(drawn, T0);
  if (out.fault == Fault::None)
    out.fault = lane.extend(anchor + 3 * P);
  if (out.fault != Fault::None)
    return out;
  const Played r = simulate(Command(lane.history(), {0, 0}), plant, double(T0), anchor + 2.0 * P);
  const Shape::Sweep row = ref.shape.sweeps()[0];
  const double a = row.start_us, b = double(row.start_us) + row.length_us;
  const Vec2 ya = lane.reference(ref, anchor + a), yb = lane.reference(ref, anchor + b);
  // Period k after the anchor, mirror time; phases from -30 % of P.
  const double base = double(anchor) + P;
  const auto dev = [&](double phi) {
    return peak(r(base + phi) - (ya + (yb - ya) * ((phi - a) / (b - a))));
  };
  {
    // The reported mirror, the plant's response to the command as sent,
    // against RK4 through the sweep, the flyback and the re-join.
    Response reported;
    reported.configure(rig.record ? c.plant : c.nominal, uint32_t(TICK_US), 200);
    const Command cmd(lane.history(), {0, 0});
    for (const auto &[t, y] : reported.sample(uint64_t(base - P), uint64_t(base + P), 400'000,
                                              [&](double t) { return cmd(t); }))
      out.reported = std::max(out.reported, peak(y - r(double(t))));
  }
  if (getenv("SAWDEBUG")) {
    for (double phi = -0.3 * P; phi <= 1.0 * P; phi += P / 80)
      printf("      phi %8.0f dev %8.3f\n", phi, dev(phi));
  }
  bool running = false;
  double runFrom = 0, bestFrom = 0, bestTo = 0;
  // The row and half the gap on each side.
  const double gap = double(P) - ref.shape.raster.row_us;
  const double lo = -gap / 2, hi = ref.shape.raster.row_us + gap / 2, mid = (lo + hi) / 2;
  for (double phi = lo; phi <= hi; phi += 1) {
    const bool ok = dev(phi) <= tolerance_d;
    if (ok && !running)
      runFrom = phi, running = true;
    if (running && (!ok || phi + 1 > hi)) {
      const double to = ok ? phi : phi - 1;
      if (to - runFrom > bestTo - bestFrom)
        bestFrom = runFrom, bestTo = to;
      running = false;
    }
  }
  out.truth = {bestFrom, bestTo - bestFrom};
  // Worst deviation inside a declared span, and when the mirror holds
  // `hold_d` for good after its start.
  const auto inside = [&](const Span &span, double &worst, double &late) {
    double start = span.start;
    while (start > mid)
      start -= P;
    if (start + span.length < mid)
      start += P;
    double settled = start;
    for (double phi = start; phi < start + span.length; phi += 1) {
      const double d = dev(phi);
      worst = std::max(worst, d);
      if (d > hold_d)
        settled = phi + 1;
    }
    late = settled - start;
  };
  inside(out.declared, out.worst, out.late);
  double unused = 0;
  inside(out.spread, out.worstSpread, unused);
  return out;
}

static void sawWindows() {
  printf("  sawtooth along x, 70 %% sweep, the rig's L x record, at a scan's tolerance: declared\n"
         "  sweep against where the plant holds the line\n");
  printf("    plant                  V    Hz |  declared start/len   true start/len   "
         "declared/true  across spread  reported vs RK4 d\n");
  for (const Rig &rig : RIGS)
    for (const double amp : {1.0, 3.0})
      for (const double hz : {10.0, 40.0, 80.0, 160.0}) {
        // Cut: 160 Hz, and 80 Hz behind the baseline filter.
        if (!fullSweep() && (hz == 160 || (hz == 80 && rig.corner_hz < 100)))
          continue;
        if (const char *only = getenv("SAWONLY")) {
          char key[64];
          snprintf(key, sizeof key, "%s/%g/%g", rig.name, amp, hz);
          if (std::string(key).rfind(only, 0) != 0)
            continue;
        }
        const SawRun s = saw(rig, rigConfig(rig), amp, hz, rigPlant(rig), SCAN_D);
        if (s.fault != Fault::None) {
          printf("    %-20s %4.0f  %4.0f | refused (fault %d)\n", rig.name, amp, hz, int(s.fault));
          continue;
        }
        const double P = 1e6 / hz;
        double ds = s.declared.start;
        while (ds > s.truth.start + s.truth.length)
          ds -= P;
        while (ds + s.declared.length < s.truth.start)
          ds += P;
        printf("    %-20s %4.0f  %4.0f | %8.0f %8.0f   %8.0f %8.0f   %5.3f / %5.3f  %5.3f   %5.3f\n",
               rig.name, amp, hz, ds, s.declared.length, s.truth.start, s.truth.length,
               s.declared.length / P, s.truth.length / P, s.spread.length / P, s.reported);
        EXPECT(s.spread.length <= s.declared.length);
        // Declared within the truth, give or take the sampling of each; a
        // mirror ringing through the line crosses it at several places.
        EXPECT(s.declared.length < 0.05 * P ||
               (ds >= s.truth.start - 60 &&
                ds + s.declared.length <= s.truth.start + s.truth.length + 60));
        EXPECT(s.worst <= SCAN_D || s.declared.length == 0);
        EXPECT(s.declared.length >= s.truth.length - 0.05 * P);
        EXPECT(s.reported <= 0.2);
      }
}

// A fastest sawtooth along y near the top of the range, followed from rest
// at every phase of its period: the landing never lands so close to a turn
// that the two cannot be fitted together, so a scan accepted at one phase
// draws at any other.
static void scanLandings() {
  const Rig *rigs[] = {&RIGS[0], &RIGS[2]};
  for (const Rig *rig : rigs)
    for (const double amp : {1.0, 3.0}) {
      const LaneConfig c = rigConfig(*rig);
      Lane lane(c);
      const Target centre = Target::volts({-3.27, 14.14});
      const uint32_t P = 25'000;
      Shape s = Shape::rasterScan(1, uint32_t(0.7 * P), 0, uint32_t(0.3 * P), amp, 0);
      s.raster.axis_rad = PI / 2;
      Reference ref{centre, s, T0 + 40'000};
      const Vec2 at = lane.reference({centre}, double(T0));
      lane.reset({int16_t(std::lround(at.x)), int16_t(std::lround(at.y))}, T0, 0);
      EXPECT(lane.closest(ref, P) == Fault::None);
      int refused = 0, tried = 0;
      for (uint32_t off = 0; off < P + 40'000; off += rig->record ? 499 : 97, tried++) {
        Lane run = lane;
        Fault f = run.follow(ref, T0 + off);
        if (f == Fault::None)
          f = run.extend(run.landing(double(T0 + off)) + P + 8000);
        refused += f != Fault::None;
      }
      printf("  sawtooth along y at 14 V, %s, %g V 40 Hz: followed from rest at %d phases, %d refused\n",
             rig->name, amp, tried, refused);
      EXPECT(refused == 0);
    }
}

static Physical varied(const Rig &rig, double hz, double q, double delay);

// Commanded flybacks on the rig's lifted record: the sweep declared across
// the record's spread is long enough, and the mirror holds the line inside it
// at every corner of that spread and, but for the row speed times the
// difference, at a delay 20 µs off the record's.
static void robustFlybacks() {
  printf("  sawtooth, record lifted: declared share of P across the spread / worst deviation d in it\n"
         "  when the plant sits at a corner of the record\n");
  struct Case {
    double amp, hz, least;
  };
  const Case cases[] = {{1, 40, 0.80}, {1, 80, 0.60}, {3, 40, 0.70}, {3, 80, 0.36}};
  struct Corner {
    const char *name;
    double hz, q, delay;
  };
  const Corner corners[] = {{"exact", 1, 1, 0},         {"f-2% Q-25%", 0.98, 0.75, 0}, {"f-2% Q+25%", 0.98, 1.25, 0},
                            {"f+2% Q-25%", 1.02, 0.75, 0}, {"f+2% Q+25%", 1.02, 1.25, 0}, {"t-20us", 1, 1, -20},
                            {"t+20us", 1, 1, 20}};
  printf("    V   Hz |");
  for (const Corner &k : corners)
    printf(" %12s", k.name);
  printf("\n");
  const Rig &rig = RIGS[2];
  for (const Case &k : cases) {
    printf("    %g  %3g |", k.amp, k.hz);
    for (const Corner &corner : corners) {
      // Cut: the plant at the record's exact values and at a delay off it.
      if (!fullSweep() && corner.hz == 1)
        continue;
      const SawRun s = saw(rig, rigConfig(rig), k.amp, k.hz, varied(rig, corner.hz, corner.q, corner.delay), SCAN_D);
      const double P = 1e6 / k.hz;
      if (s.fault != Fault::None) {
        printf("      refused");
        EXPECT(false);
        continue;
      }
      printf("  %5.3f/%5.2f", s.spread.length / P, s.worstSpread);
      EXPECT(s.spread.length >= k.least * P);
      // A delay off the record's moves the mirror along the row by its
      // speed times the difference, outside what the record declares.
      EXPECT(s.worstSpread <= SCAN_D + s.rate * std::fabs(corner.delay));
    }
    printf("\n");
  }
}

// Both eyes' rig records (each axis its own resonance and Q, f0 ±2 %, Q
// ±25 %), lifted, the R eye off centre as on the rig, a 30 V range:
// sawtooth along x and along y. The sweep declared across the records'
// spread, and the worst deviation inside it of RK4 with each axis at the
// corners of its record.
static void eyeRecords() {
  struct Eye {
    const char *name;
    double fx, qx, fy, qy, cx, cy;
  };
  const Eye eyes[] = {{"L", 319.64, 29.65, 317.71, 27.85, 0, 0},
                      {"R", 328.67, 28.69, 327.34, 27.79, -3.27, 14.14}};
  struct Case {
    double amp, hz, least;
  };
  const Case cases[] = {{1, 40, 0.80}, {3, 40, 0.70}, {6, 40, 0.65}, {10, 40, 0.55},
                        {1, 80, 0.50}, {3, 80, 0.05}};
  printf("  sawtooth, both eyes' records, lifted, centre as on the rig: declared share of P across\n"
         "  the spread / worst deviation d in it over the corners of each axis' record\n");
  printf("    eye axis   V   Hz | declared  worst d\n");
  for (const Eye &eye : eyes)
    for (int along = 0; along < 2; along++)
      for (const Case &k : cases) {
        // Cut: 3 V and 6 V at 40 Hz, between 1 V and 10 V.
        if (!fullSweep() && k.hz == 40 && (k.amp == 3 || k.amp == 6))
          continue;
        LaneConfig c;
        const double f[2] = {eye.fx, eye.fy}, q[2] = {eye.qx, eye.qy};
        for (int a = 0; a < 2; a++) {
          Mirror::Plant m;
          m.filter_corner_hz = 600;
          m.resonance_hz = float(f[a]);
          m.q = float(q[a]);
          m.delay_us = float(REC_DELAY_US);
          m.gain = float(1.0 / 1100 / D_PER_VOLT);
          c.plant[a] = m;
          c.spread[a] = {float(f[a] * 0.98), float(f[a] * 1.02), float(q[a] * 0.75),
                         float(q[a] * 1.25)};
        }
        c.limits.range_d = int16_t(30 * D_PER_VOLT);
        Lane lane(c);
        const uint32_t P = uint32_t(std::lround(1e6 / k.hz));
        const uint64_t anchor = T0 + 400'000;
        Shape shape = Shape::rasterScan(1, uint32_t(0.7 * P), 0, uint32_t(0.3 * P), k.amp, 0);
        shape.raster.axis_rad = along ? PI / 2 : 0;
        Reference ref{Target::volts({eye.cx, eye.cy}), shape, anchor};
        printf("    %s   %c  %4g  %3g |", eye.name, along ? 'y' : 'x', k.amp, k.hz);
        if (const Fault f = lane.closest(ref, P); f != Fault::None) {
          printf(" refused (fault %d)\n", int(f));
          EXPECT(false);
          continue;
        }
        const Shape::Sweep sweep = sweepsOf(lane, ref)[0];
        const Vec2 at = lane.reference(ref, double(T0));
        const Point16 rest{int16_t(std::lround(at.x)), int16_t(std::lround(at.y))};
        lane.reset(rest, T0, 1);
        if (lane.follow(ref, T0) != Fault::None || lane.extend(anchor + 3 * P) != Fault::None) {
          printf(" drawn with a fault\n");
          EXPECT(false);
          continue;
        }
        const Command cmd(lane.history(), rest);
        const Shape::Sweep row = ref.shape.sweeps()[0];
        const double base = double(anchor) + P;
        const Vec2 ya = lane.reference(ref, base + row.start_us),
                   yb = lane.reference(ref, base + row.start_us + row.length_us);
        double worst = 0;
        for (const double kf : {0.98, 1.02})
          for (const double kq : {0.75, 1.25}) {
            const auto physical = [&](int a) {
              return Physical{600, f[a] * kf, q[a] * kq, 1, REC_DELAY_US - HOLD_US};
            };
            const Played r = simulate(cmd, physical(0), physical(1), double(T0), base + P);
            // A corner's steady lag draws the row shifted along it: a
            // calibration offset, not off the line.
            std::vector<Vec2> off;
            Vec2 mean{};
            for (double phi = sweep.start_us; phi < double(sweep.start_us) + sweep.length_us; phi += 2) {
              const Vec2 line = ya + (yb - ya) * ((phi - row.start_us) / row.length_us);
              off.push_back(r(base + phi) - line);
              mean = mean + off.back();
            }
            mean = off.empty() ? mean : mean / double(off.size());
            for (const Vec2 &d : off)
              worst = std::max(worst, peak(d - mean));
          }
        printf("   %5.3f   %5.2f\n", sweep.length_us / double(P), worst);
        EXPECT(sweep.length_us >= k.least * P);
        EXPECT(worst <= SCAN_D);
      }
}

// Residual ringing of a planned sawtooth when the plant differs from the
// record: worst deviation in the sweep declared for the record (px) and how
// far into it the mirror first holds 0.5 px for good (µs; the sweep's
// length: never).
static void sensitivity() {
  printf("  sawtooth 3 V (1 V baseline), record differs from the plant: worst deviation in the declared\n"
         "  sweep px / held within 0.5 px from us into it (%.1f px/V)\n", PX_PER_V);
  struct Change {
    const char *name;
    double hz, q, delay;
  };
  const Change changes[] = {{"exact", 1, 1, 0},          {"f0 +1%", 1.01, 1, 0},
                            {"f0 -1%", 0.99, 1, 0},      {"f0 +2%", 1.02, 1, 0},
                            {"f0 -2%", 0.98, 1, 0},      {"f0 +5%", 1.05, 1, 0},
                            {"Q +25%", 1, 1.25, 0},      {"Q -25%", 1, 0.75, 0},
                            {"Q +50%", 1, 1.5, 0},       {"Q -50%", 1, 0.5, 0},
                            {"delay +20 us", 1, 1, 20},  {"delay -20 us", 1, 1, -20},
                            {"delay +50 us", 1, 1, 50},  {"delay -50 us", 1, 1, -50}};
  printf("    plant              change        |    40 Hz          80 Hz\n");
  for (const Rig &rig : RIGS) {
    if (!rig.record)
      continue;
    // Planned and declared with the record's spread, as the rig's records
    // carry it.
    const LaneConfig c = rigConfig(rig);
    for (const Change &ch : changes) {
      printf("    %-18s %-13s |", rig.name, ch.name);
      for (const double hz : {40.0, 80.0}) {
        Physical plant = rigPlant(rig);
        plant.resonance_hz *= ch.hz;
        plant.q *= ch.q;
        plant.delay_us += ch.delay;
        const double hold = 0.5 / PX_PER_V * D_PER_VOLT;
        const SawRun s = saw(rig, c, rig.corner_hz < 100 ? 1 : 3, hz, plant, SCAN_D, hold);
        if (s.fault != Fault::None)
          printf("   refused     ");
        else
          printf("  %5.2f / %5.0f", s.worst / D_PER_VOLT * PX_PER_V, s.late);
      }
      printf("\n");
    }
  }
}

// ---- the stage itself --------------------------------------------------------

static void stage() {
  LaneConfig c = config(PROFILES[0]);
  for (Mirror::Plant &m : c.plant)
    m = Mirror::Plant{};
  EXPECT(!Lane(c).modelled());
  EXPECT(Lane(config(PROFILES[0])).modelled());
  // The series of a blended raster agrees with its offset.
  Shape s = Shape::snake(4, 3000, 1500, 2500, 0.01, 0.005);
  s.raster.turn = Turn::smoothed(500, 500, 8);
  s.raster.back = Turn::smoothed(1500, 1000, 8);
  EXPECT(s.invalid() == nullptr);
  double worst = 0;
  for (double t = 10; t < s.period() - 10; t += 37.3) {
    const Series2 a = s.series(t);
    const Vec2 rate = (s.offset(t + 0.5) - s.offset(t - 0.5));
    worst = std::max({worst, peak(a.value() - s.offset(t)) * 1e6,
                      peak(a.derivative(1) - rate) / peak(rate + Vec2{1e-12, 1e-12}) * 1e-2});
  }
  EXPECT(worst < 1e-3);
  // The ideal lane cannot follow 300 µs snake turns, and a fastest snake no
  // longer runs out of range catching its first row from rest.
  LaneConfig raw;
  Lane lane(raw);
  lane.reset({0, 0}, T0, 1);
  Reference snake{Target::direction({}), Shape::snake(64, 3000, 300, 15000, 10, 8, 600), T0};
  EXPECT(lane.drawable(snake) == Fault::Accel);
  EXPECT(lane.closest(snake, 0) == Fault::None);
  lane.follow(snake, T0);
  Fault f = Fault::None;
  for (uint64_t t = T0 + 977; t < T0 + 400'000 && f == Fault::None; t += 977)
    f = lane.extend(t);
  EXPECT(f == Fault::None);
}

// A figure eight (Lissajous 1:2) of ±amp V on both axes: the declared
// sweep against where the RK4 plant holds the figure within 2 d.
struct FigureRun {
  Fault fault = Fault::None;
  Span declared;
  double worst = 0, held = 0;
};

static FigureRun figure(const Rig &rig, double amp_v, double hz) {
  LaneConfig c = rigConfig(rig);
  for (Mirror::Spread &w : c.spread)
    w = {};
  Lane lane(c);
  const uint32_t P = uint32_t(std::lround(1e6 / hz));
  const uint64_t anchor = T0 + 400'000;
  const uint32_t lead = rig.record ? 0 : uint32_t(std::ceil(lane.lag().x));
  Ring eight{P, amp_v, 1, 0, false};
  eight.cycles_y = 2;
  const Reference ref{Target::volts({0, 0}), Shape::ellipse(eight), anchor};
  FigureRun out;
  std::vector<Shape::Sweep> declared;
  if ((out.fault = lane.sweeps(ref, declared, lead, SCAN_D)) != Fault::None)
    return out;
  out.declared = {double(declared[0].start_us), double(declared[0].length_us)};
  Reference drawn = ref;
  drawn.phase_anchor_us = anchor - lead;
  lane.reset({int16_t(std::lround(amp_v * D_PER_VOLT)), 0}, T0, 1);
  if ((out.fault = lane.follow(drawn, T0)) == Fault::None)
    out.fault = lane.extend(anchor + 4 * P);
  if (out.fault != Fault::None)
    return out;
  const Played r = simulate(Command(lane.history(), lane.history().front().p0), rigPlant(rig),
                            double(T0), anchor + 3.0 * P);
  const double base = double(anchor) + 2.0 * P;
  int held = 0, n = 0;
  for (double phi = 0; phi < P; phi += 1, n++) {
    const double d = peak(r(base + phi) - lane.reference(ref, base + phi));
    out.worst = std::max(out.worst, d);
    held += d <= SCAN_D;
  }
  out.held = double(held) / n;
  return out;
}

static void figures() {
  printf("  figure eight (Lissajous 1:2), +-amp on both axes: declared sweep / share of\n"
         "  the period the plant holds within 2 d, worst d\n");
  for (const Rig &rig : RIGS)
    for (double amp : {1.0, 3.0})
      for (double hz : {10.0, 40.0, 80.0}) {
        const FigureRun f = figure(rig, amp, hz);
        if (f.fault != Fault::None) {
          printf("    %-20s %2.0f V %3.0f Hz | refused (fault %d)\n", rig.name, amp, hz, int(f.fault));
          continue;
        }
        const double P = 1e6 / hz, fraction = f.declared.length / P;
        printf("    %-20s %2.0f V %3.0f Hz | declared %.3f  held %.3f  worst %6.2f d\n", rig.name, amp,
               hz, fraction, f.held, f.worst);
        // Declared whole: the plant holds the whole figure.
        if (fraction >= 1)
          EXPECT(f.worst <= SCAN_D);
        // On a record, the fit's ripple, which moves with the segments'
        // alignment, is all that keeps the declaration short of the plant.
        if (rig.record && f.held >= 1)
          EXPECT(fraction >= 0.5);
      }
}

// A held track steps to 100 V/s, reverses 15 ms later and stops 60 ms on:
// each measurement is a legal stream for the rig's records.
static void trackSteps() {
  printf("  track at rest, then 100 V/s, reversed after 15 ms (rig's records):\n");
  const double V = 100;
  for (const Rig &rig : RIGS) {
    if (!rig.record)
      continue;
    Lane lane(rigConfig(rig));
    // A raw eye model: the track in volts.
    const double x0 = 11, y0 = 13.9;
    lane.reset({int16_t(std::lround(x0 * D_PER_VOLT)), int16_t(std::lround(y0 * D_PER_VOLT))}, T0, 1);
    Track t;
    t.id = 11;
    Fault f = Fault::None;
    const auto measure = [&](double x, double vx, uint64_t at, uint32_t age) {
      Track m = t;
      m.direction = {x, y0};
      m.velocity = {vx, 0};
      m.t_ref_us = at;
      m.max_age_us = age;
      return m;
    };
    const Track hold = measure(x0, 0, T0, 500'000);
    if ((f = lane.follow({Target::tracked(hold)}, T0)) == Fault::None)
      f = lane.extend(T0 + 250'000);
    const uint64_t s0 = T0 + 250'000, s1 = s0 + 15'000;
    if (f == Fault::None) {
      lane.retrack(measure(x0, V, s0, 60'000), s0);
      f = lane.extend(s1);
    }
    if (f == Fault::None) {
      lane.retrack(measure(x0 + V * 0.015, -V, s1, 60'000), s1);
      f = lane.extend(s1 + 200'000);
    }
    printf("    %-20s fault %d\n", rig.name, int(f));
    EXPECT(f == Fault::None);
  }
}

// ---- record requirements -----------------------------------------------------

// Mirror deviation over one steady period of a command fitted to the record
// and played through `plant`: from the row line for a sawtooth, from the
// ring point for a ring; per µs of phase from the anchor.
struct Steady {
  Fault fault = Fault::None;
  uint32_t P = 0;
  std::vector<double> dev;
};

static Reference requireRef(bool ring, double amp_v, double hz, uint64_t anchor) {
  const uint32_t P = uint32_t(std::lround(1e6 / hz));
  if (ring)
    return {Target::volts({0, 0}), Shape::ellipse({P, amp_v, 1, 0, false}), anchor};
  return {Target::volts({0, 0}), Shape::rasterScan(1, uint32_t(0.7 * P), 0, uint32_t(0.3 * P), amp_v, 0),
          anchor};
}

static Steady steady(const Rig &rig, bool ring, double amp_v, double hz, const std::vector<Physical> &plants) {
  Lane lane(rigConfig(rig));
  const uint64_t anchor = T0 + 400'000;
  Reference ref = requireRef(ring, amp_v, hz, anchor);
  Steady out;
  out.P = ref.shape.period();
  if (!ring && (out.fault = lane.closest(ref, out.P)) != Fault::None)
    return out;
  lane.reset({0, 0}, T0, 1);
  if ((out.fault = lane.follow(ref, T0)) == Fault::None)
    out.fault = lane.extend(anchor + 3 * out.P);
  if (out.fault != Fault::None)
    return out;
  const Command cmd(lane.history(), {0, 0});
  const double base = double(anchor) + out.P;
  const Shape::Sweep row = ring ? Shape::Sweep{0, out.P} : ref.shape.sweeps()[0];
  const double a = row.start_us, b = double(row.start_us) + row.length_us;
  const Vec2 ya = lane.reference(ref, anchor + a), yb = lane.reference(ref, anchor + b);
  out.dev.assign(out.P, 0);
  for (const Physical &plant : plants) {
    const Played r = simulate(cmd, plant, double(T0), base + out.P);
    for (uint32_t phi = 0; phi < out.P; phi++) {
      const Vec2 want = ring ? lane.reference(ref, base + phi)
                             : ya + (yb - ya) * ((double(phi) - a) / (b - a));
      out.dev[phi] = std::max(out.dev[phi], peak(r(base + phi) - want));
    }
  }
  return out;
}

// Longest run of phases, wrapping a ring, where `ok`, as a fraction of P.
template <class Ok>
static double longestRun(uint32_t P, bool wrap, const Ok &ok) {
  uint32_t best = 0, run = 0;
  for (uint32_t k = 0; k < (wrap ? 2 * P : P); k++) {
    run = ok(k % P) ? run + 1 : 0;
    best = std::max(best, run);
  }
  return std::min<double>(best, P) / P;
}

static Physical varied(const Rig &rig, double hz, double q, double delay) {
  Physical p = rigPlant(rig);
  p.resonance_hz *= hz;
  p.q *= q;
  p.delay_us += delay;
  return p;
}

static void requirements() {
  printf("  valid fraction of P (tolerance %.1f d) when the plant may sit anywhere within the record's\n"
         "  half-width, all corners held (the record itself exact: 'exact')\n", WINDOW_ERROR_D);
  struct Dim {
    const char *name;
    std::vector<double> widths;
    int which;
  };
  const Dim dims[] = {{"f0 %", {0.25, 0.5, 1, 2}, 0}, {"Q %", {5, 10, 25}, 1}, {"tau us", {5, 10, 20}, 2}};
  struct Case {
    const Rig *rig;
    bool ring;
    double amp, hz;
  };
  const Case cases[] = {{&RIGS[2], false, 1, 40}, {&RIGS[2], false, 1, 80}, {&RIGS[2], false, 3, 40},
                        {&RIGS[2], false, 3, 80}, {&RIGS[1], false, 1, 40}, {&RIGS[2], true, 1, 40},
                        {&RIGS[2], true, 1, 80},  {&RIGS[2], true, 3, 40},  {&RIGS[2], true, 3, 80},
                        {&RIGS[1], true, 1, 40}};
  printf("    %-16s %-8s %-3s %-4s | exact |", "plant", "shape", "V", "Hz");
  for (const Dim &d : dims)
    for (double w : d.widths)
      printf(" %s±%-4g", d.name[0] == 'f' ? "f" : d.name[0] == 'Q' ? "Q" : "t", w);
  printf("| corners  RSS (f .5%%, Q 10%%, tau 10)\n");
  for (const Case &k : cases) {
    const Rig &rig = *k.rig;
    const auto run = [&](const std::vector<Physical> &plants) {
      const Steady s = steady(rig, k.ring, k.amp, k.hz, plants);
      return s;
    };
    const Steady exact = run({rigPlant(rig)});
    printf("    %-16s %-8s %-3g %-4g |", rig.name, k.ring ? "ring" : "sawtooth", k.amp, k.hz);
    if (exact.fault != Fault::None) {
      printf(" refused (fault %d)\n", int(exact.fault));
      continue;
    }
    const auto frac = [&](const Steady &s) {
      return longestRun(s.P, k.ring, [&](uint32_t i) { return s.dev[i] <= WINDOW_ERROR_D; });
    };
    printf(" %.3f |", frac(exact));
    for (const Dim &d : dims)
      for (double w : d.widths) {
        std::vector<Physical> plants{rigPlant(rig)};
        for (double sign : {-1.0, 1.0}) {
          const double f = d.which == 0 ? 1 + sign * w / 100 : 1, q = d.which == 1 ? 1 + sign * w / 100 : 1;
          plants.push_back(varied(rig, f, q, d.which == 2 ? sign * w : 0));
        }
        printf("  %.3f ", frac(run(plants)));
      }
    // All eight corners against the tolerance-aware sum: the nominal
    // deviation plus the root sum of each dimension's worst change.
    std::vector<Physical> corners;
    for (int c = 0; c < 8; c++)
      corners.push_back(varied(rig, c & 1 ? 1.005 : 0.995, c & 2 ? 1.1 : 0.9, c & 4 ? 10 : -10));
    const Steady all = run(corners);
    std::vector<double> sum(exact.P, 0);
    const double widths[3][2][3] = {{{0.995, 1, 0}, {1.005, 1, 0}}, {{1, 0.9, 0}, {1, 1.1, 0}},
                                    {{1, 1, -10}, {1, 1, 10}}};
    for (const auto &dim : widths) {
      std::vector<double> change(exact.P, 0);
      for (const auto &v : dim) {
        const Steady one = run({varied(rig, v[0], v[1], v[2])});
        for (uint32_t i = 0; i < exact.P; i++)
          change[i] = std::max(change[i], std::fabs(one.dev[i] - exact.dev[i]));
      }
      for (uint32_t i = 0; i < exact.P; i++)
        sum[i] += change[i] * change[i];
    }
    printf("|  %.3f   %.3f\n", frac(all), longestRun(exact.P, k.ring, [&](uint32_t i) {
             return exact.dev[i] + std::sqrt(sum[i]) <= WINDOW_ERROR_D;
           }));
  }
}

// ---- robust flyback ----------------------------------------------------------

// The record's resonance alone, driven by the exact inverse of the model's
// resonance applied to `want`, against the line: the error an f0 or Q
// mismatch leaves, everything else common to both.
static void shapedFlyback() {
  printf("  sawtooth flyback, record lifted, the model's inverse played through a resonance off by\n"
         "  df0: valid fraction of P (2 d), the reference unshaped / ZV / ZVD shaped at the model f0\n");
  const double zeta = 0.5 / REC_Q, wd = 2 * PI * REC_HZ * std::sqrt(1 - zeta * zeta) * 1e-6;
  const double K = std::exp(-zeta * PI / std::sqrt(1 - zeta * zeta)), half = PI / wd;
  struct Shaper {
    const char *name;
    std::vector<std::pair<double, double>> taps;
  };
  const Shaper shapers[] = {{"none", {{0, 1}}},
                            {"ZV", {{0, 1 / (1 + K)}, {half, K / (1 + K)}}},
                            {"ZVD", {{0, 1 / ((1 + K) * (1 + K))}, {half, 2 * K / ((1 + K) * (1 + K))},
                                     {2 * half, K * K / ((1 + K) * (1 + K))}}}};
  printf("    flyback cost: ZV %.0f us, ZVD %.0f us per period\n", half, 2 * half);
  printf("    V  Hz  shaper |");
  const double errors[] = {-2, -1, -0.5, -0.25, 0, 0.25, 0.5, 1, 2};
  for (double e : errors)
    printf(" %+5.2f%%", e);
  printf(" | peak drive accel / limit\n");
  const Rig &rig = RIGS[2];
  for (const double amp : {1.0, 3.0})
    for (const double hz : {40.0, 80.0}) {
      LaneConfig c = rigConfig(rig);
      Lane lane(c);
      Reference ref = requireRef(false, amp, hz, T0);
      const uint32_t P = ref.shape.period();
      if (lane.closest(ref, P) != Fault::None)
        continue;
      const Shape::Sweep row = ref.shape.sweeps()[0];
      const double ra = row.start_us, rb = double(row.start_us) + row.length_us;
      const double xa = lane.reference(ref, T0 + ra).x, xb = lane.reference(ref, T0 + rb).x;
      const auto plain = [&](double t) { return lane.reference(ref, T0 + std::fmod(t, P)).x; };
      for (const Shaper &sh : shapers) {
        double centroid = 0;
        for (const auto &[t, w] : sh.taps)
          centroid += t * w;
        const auto want = [&](double t) {
          double y = 0;
          for (const auto &[at, w] : sh.taps)
            y += w * plain(t - at + 100.0 * P);
          return y;
        };
        const double wm = 2 * PI * REC_HZ * 1e-6, h = 1;
        // The drive: the model's resonance inverted, per µs.
        const auto drive = [&](double t) {
          const double y0 = want(t), yp = want(t + h), ym = want(t - h);
          return y0 + ((yp - ym) / (2 * h)) / (wm * REC_Q) + ((yp - 2 * y0 + ym) / (h * h)) / (wm * wm);
        };
        double accel = 0;
        for (double t = 0; t < P; t += 1) {
          const double a = (drive(t + 5) - 2 * drive(t) + drive(t - 5)) / 25;
          accel = std::max(accel, std::fabs(a));
        }
        printf("    %g  %-3g %-6s |", amp, hz, sh.name);
        for (double e : errors) {
          const double wt = wm * (1 + e / 100);
          double m = drive(0), dm = 0;
          const int settle = int(std::ceil(400'000.0 / P)) * int(P);
          std::vector<double> dev(P);
          for (int t = 0; t < settle + int(P); t++) {
            if (t >= settle) {
              const double phi = t - settle, at = phi - centroid;
              const double line = xa + (xb - xa) * ((at - ra) / (rb - ra));
              dev[size_t(phi)] = std::fabs(m - line);
            }
            const auto f = [&](double tt, double mm, double vv, double &dmm, double &dvv) {
              dmm = vv;
              dvv = wt * wt * (drive(tt) - mm) - wt / REC_Q * vv;
            };
            double k1m, k1v, k2m, k2v, k3m, k3v, k4m, k4v;
            f(t, m, dm, k1m, k1v);
            f(t + 0.5, m + 0.5 * k1m, dm + 0.5 * k1v, k2m, k2v);
            f(t + 0.5, m + 0.5 * k2m, dm + 0.5 * k2v, k3m, k3v);
            f(t + 1, m + k3m, dm + k3v, k4m, k4v);
            m += (k1m + 2 * k2m + 2 * k3m + k4m) / 6;
            dm += (k1v + 2 * k2v + 2 * k3v + k4v) / 6;
          }
          printf("  %.3f", longestRun(P, false, [&](uint32_t i) { return dev[i] <= WINDOW_ERROR_D; }));
        }
        printf(" | %.2f\n", accel / c.limits.accel());
      }
    }
}

// Rings near the record's resonance, where the inverse is most sensitive:
// declared across the spread against the plant at the spread's corners.
static void resonantRings() {
  printf("  rings near f0 (%.1f Hz), record lifted: declared valid fraction vs held at all four f0/Q\n"
         "  corners of the record's spread (f0 +-2 %%, Q +-25 %%) and at the record itself\n", REC_HZ);
  const Rig &rig = RIGS[2];
  for (const double amp : {1.0, 3.0, 6.0})
    for (const double hz : {200.0, 280.0, 300.0, 320.0, 340.0, 400.0}) {
      Lane lane(rigConfig(rig));
      Reference ref = requireRef(true, amp, hz, T0 + 400'000);
      std::vector<Physical> corners;
      for (int c = 0; c < 4; c++)
        corners.push_back(varied(rig, c & 1 ? 1.02 : 0.98, c & 2 ? 1.25 : 0.75, 0));
      const Steady all = steady(rig, true, amp, hz, corners), exact = steady(rig, true, amp, hz, {rigPlant(rig)});
      printf("    %g V %5g Hz |", amp, hz);
      if (all.fault != Fault::None) {
        printf(" refused (fault %d)\n", int(all.fault));
        continue;
      }
      const std::vector<Shape::Sweep> declared = sweepsOf(lane, ref);
      const auto frac = [&](const Steady &s) {
        return longestRun(s.P, true, [&](uint32_t i) { return s.dev[i] <= WINDOW_ERROR_D; });
      };
      double worst = 0;
      for (double d : all.dev)
        worst = std::max(worst, d);
      printf(" declared %.3f  held at corners %.3f  at record %.3f  worst at corners %.1f d\n",
             declared.empty() ? 0.0 : double(declared[0].length_us) / all.P, frac(all), frac(exact), worst);
    }
}

// The flyback of an uncompensated sawtooth: the datasheet model's mirror
// speed against the rig's (the record plant) under the same command.
static void flybackSpeed() {
  printf("  uncompensated sawtooth flyback, baseline: peak mirror speed, rig plant / datasheet model\n");
  const Rig &rig = RIGS[0];
  for (const double amp : {1.0, 3.0})
    for (const double hz : {10.0, 20.0, 40.0}) {
      LaneConfig c = rigConfig(rig);
      Lane lane(c);
      const uint64_t anchor = T0 + 400'000;
      Reference ref = requireRef(false, amp, hz, anchor);
      const uint32_t P = ref.shape.period();
      if (lane.closest(ref, P) != Fault::None)
        continue;
      lane.reset({0, 0}, T0, 1);
      if (lane.follow(ref, T0) != Fault::None || lane.extend(anchor + 3 * P) != Fault::None)
        continue;
      const Command cmd(lane.history(), {0, 0});
      const double base = double(anchor) + P;
      Physical real{rig.corner_hz, REC_HZ, REC_Q, 1, REC_DELAY_US - HOLD_US};
      const Played rr = simulate(cmd, real, double(T0), base + P), rm = simulate(cmd, rigPlant(rig), double(T0), base + P);
      double vr = 0, vm = 0;
      for (double t = base; t < base + P; t += 1) {
        vr = std::max(vr, -rr.speed(t).x);
        vm = std::max(vm, -rm.speed(t).x);
      }
      printf("    %g V %4g Hz | flyback %5u us | peak speed model %.3f rig %.3f V/ms  ratio %.3f\n", amp, hz,
             ref.shape.raster.flyback_us, vm * 1000 / D_PER_VOLT, vr * 1000 / D_PER_VOLT, vr / vm);
    }
}

// ---- turn cost ---------------------------------------------------------------

// The fastest sawtooth each lane fits against the time-optimal flyback the
// same envelope allows a rigid drive: bang-bang acceleration with the slew
// cap, plus half a damped period to cancel the ringing it starts.
// Rigid time-optimal flyback under the lane's slew/accel: displacement -A
// from +v back to +v, decelerating, coasting at -vmax if needed, accelerating.
static double rigidFlyback(const LaneConfig &c, double A, double v) {
  const double a = c.turn_margin * c.limits.accel(), vmax = c.turn_margin * c.limits.slew();
  if (std::sqrt(v * v + a * A) <= vmax)
    return 2 * (v + std::sqrt(v * v + a * A)) / a;
  const double ramp = (v + vmax) / a, moved = 2 * (v * v - vmax * vmax) / (2 * a);
  return 2 * ramp + (A + moved) / vmax;
}

static void turnCost() {
  printf("  sawtooth, 70 %% row: fastest rate the lane fits, its flyback, and the rigid time-optimal\n"
         "  flyback under the same slew/accel\n");
  printf("    plant              V  | rate Hz  flyback us  row us | rigid us | flyback / rigid\n");
  for (const Rig &rig : RIGS)
    for (const double amp : {1.0, 3.0}) {
      const LaneConfig c = rigConfig(rig);
      const auto fits = [&](double hz, Reference &out) {
        Lane lane(c);
        out = requireRef(false, amp, hz, T0);
        return lane.closest(out, out.shape.period()) == Fault::None;
      };
      double lo = 1, hi = 1000;
      Reference ref;
      if (!fits(lo, ref))
        continue;
      while (hi - lo > 0.5) {
        const double mid = (lo + hi) / 2;
        (fits(mid, ref) ? lo : hi) = mid;
      }
      fits(lo, ref);
      const Raster &r = ref.shape.raster;
      const double T = rigidFlyback(c, 2 * amp * D_PER_VOLT, 2 * amp * D_PER_VOLT / r.row_us);
      const uint32_t back = r.back.duration() - r.blank_us;
      printf("    %-18s %g  | %7.1f  %9u  %7u | %8.0f | %.2f\n", rig.name, amp, lo, back, r.row_us, T,
             back / T);
    }
  printf("  commanded flyback, record lifted: its base arc against the rigid time-optimal flyback,\n"
         "  the input shaper, and the nominal mirror's settling past the shaper\n");
  printf("    V   Hz | flyback us | arc us  rigid us  arc/rigid | shaper us  settling us\n");
  const Rig &lifted = RIGS[2];
  for (const double amp : {1.0, 3.0})
    for (const double hz : {40.0, 80.0}) {
      const LaneConfig c = rigConfig(lifted);
      Reference ref = requireRef(false, amp, hz, T0);
      if (Lane(c).closest(ref, ref.shape.period()) != Fault::None) {
        printf("    %g  %3g | refused\n", amp, hz);
        continue;
      }
      const Raster &r = ref.shape.raster;
      const Turn &t = r.back;
      const double T = rigidFlyback(c, 2 * amp * D_PER_VOLT, 2 * amp * D_PER_VOLT / r.row_us);
      const double arc = 2.0 * t.ramp_us + t.coast_us;
      printf("    %g  %3g | %10u | %6.0f  %8.0f  %9.2f | %9.0f  %10.0f\n", amp, hz, t.duration() - r.blank_us,
             arc, T, arc / T, t.commanded ? t.shaper.length() : 0.0,
             t.commanded ? t.settle_us - t.shaper.length() : 0.0);
      EXPECT(t.commanded);
      // A quieter, longer arc is worth the shorter shaper it needs: together
      // they take no longer than a brisk arc under a second-order shaper, one
      // resonance period long. At 80 Hz the fitted cubics' shortest span keeps
      // the kinks of the shaper's copies of the arc apart, not the caps.
      EXPECT(arc + t.shaper.length() <= (hz < 60 ? 1.3 : 1.6) * T + 1.01e6 / 319.64);
    }
}



// The rig's records per eye (L, R), lifted, ±2% resonance, ±25% Q.
static LaneConfig eyeConfig(int eye) {
  const double fs[2][2] = {{319.64, 317.71}, {328.67, 327.34}}, qs[2][2] = {{29.65, 27.85}, {28.69, 27.79}};
  LaneConfig c;
  for (int a = 0; a < 2; a++) {
    Mirror::Plant m;
    m.filter_corner_hz = 600;
    m.resonance_hz = float(fs[eye][a]);
    m.q = float(qs[eye][a]);
    m.delay_us = float(REC_DELAY_US);
    m.gain = float(1.0 / 1100 / D_PER_VOLT);
    c.plant[a] = m;
    c.spread[a] = {float(fs[eye][a] * 0.98), float(fs[eye][a] * 1.02), float(qs[eye][a] * 0.75), float(qs[eye][a] * 1.25)};
  }
  c.limits.range_d = int16_t(120 * D_PER_VOLT);
  return c;
}
// A repeating tour over the rig's five emitters per eye, each visit one row
// of a ±20 V line with the fastest turns entered from its transfer; the
// planned exposures in a second and the first fault.
static size_t lineTour(Fault &fault, bool code) {
  const double xs[2][5] = {{-26.66, 0.44, 27.62, 54.49, 82.35}, {-58.46, -31.26, -3.59, 24.28, 51.78}};
  const LaneConfig cfg[2] = {eyeConfig(0), eyeConfig(1)};
  Lane left(cfg[0]), right(cfg[1]);
  left.reset({int16_t(std::lround(0.44 * D_PER_VOLT)), int16_t(std::lround(15 * D_PER_VOLT))}, T0, 1);
  right.reset({int16_t(std::lround(-3.59 * D_PER_VOLT)), int16_t(std::lround(15 * D_PER_VOLT))}, T0, 1);
  std::vector<Visit> visits;
  for (int k = 0; k < 5; k++)
    for (int e = 0; e < 2; e++) {
      Visit v;
      v.id = uint32_t(visits.size());
      v.eyes = uint8_t(1 << e);
      v.cameras = uint8_t(e ? CAMERA_BIT_R : CAMERA_BIT_L);
      Shape shape = Shape::rasterScan(1, 13776, 0, 8000, 20, 0);
      shape.raster.axis_rad = PI / 2;
      v.ref = {Target::volts({xs[e][k], 15}), shape, 0};
      Reference r = v.ref;
      const Fault f = Lane(cfg[e]).closest(r, 0);
      const auto sw = sweepsOf(Lane(cfg[e]), r, 0, 8);
      v.shape[e] = r.shape;
      v.sweep[e] = sw[0];
      v.free_phase = true;
      if (code) { v.code_period_us = 12300; v.code_anchor_us = T0 + 777; }
      v.dwell_us = 12300;
      v.pulse_us[e ? 2 : 1] = 12300;
      EXPECT(f == Fault::None);
      visits.push_back(v);
    }
  Tour tour(left, right);
  tour.setReadout({0, 8500, 8500});
  tour.start(visits, true, T0 + 1000);
  fault = Fault::None;
  for (uint64_t until = T0 + 10'000; until < T0 + 1'000'000 && fault == Fault::None; until += 10'000)
    fault = tour.extend(until);
  return tour.planned().size();
}
// A repeating tour of ring visits over `n` targets per eye `spacing` volts
// apart: the mean interval between one eye's windows, µs.
static double ringTour(uint32_t T, double radius, int n, double spacing, bool free) {
  const LaneConfig cfg[2] = {eyeConfig(0), eyeConfig(1)};
  Lane left(cfg[0]), right(cfg[1]);
  left.reset({0, int16_t(std::lround(15 * D_PER_VOLT))}, T0, 1);
  right.reset({0, int16_t(std::lround(15 * D_PER_VOLT))}, T0, 1);
  std::vector<Visit> visits;
  for (int k = 0; k < n; k++)
    for (int e = 0; e < 2; e++) {
      Visit v;
      v.id = uint32_t(visits.size());
      v.eyes = uint8_t(1 << e);
      v.cameras = uint8_t(e ? CAMERA_BIT_R : CAMERA_BIT_L);
      v.ref = {Target::volts({(k - (n - 1) / 2.0) * spacing, 15}),
               Shape::ellipse({T, radius, 1, PI / 2, false}), 0};
      v.dwell_us = T;
      v.pulse_us[e ? 2 : 1] = T;
      v.free_phase = free;
      visits.push_back(v);
    }
  Tour tour(left, right);
  tour.setReadout({0, 6139, 6139});
  tour.start(visits, true, T0 + 1000);
  for (uint64_t until = T0 + 10'000; until < T0 + 600'000; until += 10'000)
    if (tour.extend(until) != Fault::None)
      return 0;
  uint64_t first = 0, last = 0;
  int count = 0;
  for (const Exposure &x : tour.planned())
    if ((x.eyes & 1) && x.window.open_us > T0 + 200'000) {
      first = first ? first : x.window.open_us;
      last = x.window.open_us;
      count++;
    }
  return count > 1 ? double(last - first) / (count - 1) : 0;
}

static void emitterTours() {
  printf("  tours over the rig's emitters (records, lifted):\n");
  for (bool code : {false, true}) {
    Fault f;
    const size_t n = lineTour(f, code);
    printf("    line visits%s: %zu exposures in 1 s, fault %d\n", code ? " on the code clock" : "", n,
           int(f));
    EXPECT(f == Fault::None);
    EXPECT(n >= (code ? 50u : 70u));
  }
  printf("    ring visits, per eye between windows: fixed entry / free entry\n");
  for (const auto &c : std::vector<std::array<double, 4>>{{12300, 6.8, 2, 27}, {12300, 6.8, 5, 27}, {18450, 8.6, 2, 27}}) {
    const double fixed = ringTour(uint32_t(c[0]), c[1], int(c[2]), c[3], false),
                 free = ringTour(uint32_t(c[0]), c[1], int(c[2]), c[3], true);
    printf("      T %5.0f us r %.1f V, %d targets %2.0f V apart: %6.2f / %6.2f ms\n", c[0], c[1], int(c[2]), c[3],
           fixed / 1e3, free / 1e3);
    EXPECT(free > 0 && free < fixed);
    if (c[2] == 2 && c[0] == 12300)
      EXPECT(free < 1.9 * c[0]);
  }
}
int main(int argc, char **argv) {
  if (argc > 1 && std::string(argv[1]) == "emitters") {
    emitterTours();
    printf("motion-solver emitters: %d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
  }
  if (argc > 1 && std::string(argv[1]) == "track") {
    trackSteps();
    printf("motion-solver track: %d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
  }
  if (argc > 1 && std::string(argv[1]) == "figure") {
    figures();
    printf("motion-solver figure: %d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
  }
  if (argc > 1 && std::string(argv[1]) == "require") {
    requirements();
    shapedFlyback();
    turnCost();
    resonantRings();
    flybackSpeed();
    printf("motion-solver require: %d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
  }
  if (argc > 1 && std::string(argv[1]) == "eyes") {
    eyeRecords();
    printf("motion-solver eyes: %d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
  }
  if (argc > 1 && std::string(argv[1]) == "saw") {
    sawWindows();
    printf("motion-solver saw: %d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
  }
  const auto start = std::chrono::steady_clock::now();
  if (argc > 1 && std::string(argv[1]) == "reported") {
    reported();
    printf("motion-solver reported: %d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
  }
  if (argc > 1 && std::string(argv[1]) == "windows") {
    sawWindows();
    sensitivity();
    printf("motion-solver windows: %d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
  }
  if (argc > 1 && std::string(argv[1]) == "held") {
    heldTours();
    printf("motion-solver held: %d checks, %d failures\n", checks, failures);
    return failures ? 1 : 0;
  }
  stage();
  rings();
  sweeps();
  jumps();
  // Cut: the tables that check nothing, the plant off the model and tour rates.
  if (fullSweep()) {
    robustness(0);
    robustness(4);
    tours();
  }
  heldTours();
  reported();
  sawWindows();
  robustFlybacks();
  eyeRecords();
  emitterTours();
  scanLandings();
  figures();
  trackSteps();
  const double s = std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
  printf("motion-solver: %d checks, %d failures (%.1f s)\n", checks, failures, s);
  return failures ? 1 : 0;
}
