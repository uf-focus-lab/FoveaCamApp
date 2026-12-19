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

constexpr double PI = 3.14159265358979323846, DEG = PI / 180;
constexpr uint64_t T0 = 3'000'000'000;
constexpr double GAIN_V_PER_RAD = 1100;
constexpr double TICK_US = Protocol::Limits::TICK_US;
// The tick hold delays the drive by half a tick on average.
constexpr double HOLD_US = TICK_US / 2;
// Mirror error inside a window against the nominal plant: the exposed
// fitting tolerance plus quantisation.
constexpr double WINDOW_ERROR_D = 2.0;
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

static Played simulate(const Command &u, const Physical &p, double from, double until) {
  Axis x{p}, y{p};
  const Vec2 start = u(from - p.delay_us);
  x.rest(start.x);
  y.rest(start.y);
  Played r{from};
  for (double t = from; t <= until; t += 1) {
    r.at.push_back(Vec2{x.m, y.m} * p.gain);
    r.rate.push_back(Vec2{x.dm, y.dm} * p.gain);
    const Vec2 a = u(t - p.delay_us);
    x.step(a.x, 1);
    y.step(a.y, 1);
  }
  return r;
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
  const Reference ref{Target::angle({0, 0}), Shape::ellipse({P, amp * DEG, 1, 0, false}), T0};
  lane.reset({0, 0}, T0, 1);
  RingRun out{lane.follow(ref, T0), driveRatio(profile, hz)};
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
    printf("    profile        Hz |  drive  amplitude  phase us  error d  ring d\n");
    for (const Profile &p : PROFILES) {
      for (const double hz : rates) {
        const RingRun r = ring(p, amp, hz, nominal(p));
        if (r.fault != Fault::None) {
          printf("    %-12s %4.0f |  %5.2f  refused (fault %d)\n", p.name, hz, r.drive,
                 int(r.fault));
          continue;
        }
        printf("    %-12s %4.0f |  %5.2f  %9.4f  %8.2f  %7.3f  %6.3f\n", p.name, hz, r.drive,
               r.amplitude, r.phase_us, r.error, r.residual);
        EXPECT(r.error <= WINDOW_ERROR_D);
        EXPECT(std::fabs(r.amplitude - 1) <= WINDOW_ERROR_D / toD(amp * DEG));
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
    const Fault f = P ? lane.fastest(planned, P) : lane.fastest(planned);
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
  // The ideal lane refuses the undrawable 300 µs snake turns, and a fastest
  // snake no longer runs out of range catching its first row from rest.
  LaneConfig raw;
  Lane lane(raw);
  lane.reset({0, 0}, T0, 1);
  Reference snake{Target::direction({}), Shape::snake(64, 3000, 300, 15000, 10, 8, 600), T0};
  EXPECT(lane.follow(snake, T0) == Fault::Accel);
  lane.reset({0, 0}, T0, 1);
  EXPECT(lane.fastest(snake) == Fault::None);
  lane.follow(snake, T0);
  Fault f = Fault::None;
  for (uint64_t t = T0 + 977; t < T0 + 400'000 && f == Fault::None; t += 977)
    f = lane.extend(t);
  EXPECT(f == Fault::None);
}

int main(int argc, char **argv) {
  const auto start = std::chrono::steady_clock::now();
  if (argc > 1 && std::string(argv[1]) == "reported") {
    reported();
    printf("motion-solver reported: %d checks, %d failures\n", checks, failures);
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
  robustness(0);
  robustness(4);
  tours();
  heldTours();
  reported();
  const double s = std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
  printf("motion-solver: %d checks, %d failures (%.1f s)\n", checks, failures, s);
  return failures ? 1 : 0;
}
