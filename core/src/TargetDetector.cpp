// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "TargetDetector.h"

#include <algorithm>
#include <cmath>

#include <opencv2/aruco.hpp>
#include <opencv2/core/version.hpp>
#include <opencv2/imgproc.hpp>

using cv::Matx22d;
using cv::Matx33d;
using cv::Point2d;

namespace Target {

namespace {

// Radii around a dot, in lattice cells.
constexpr double FLAT = 0.38, EDGE = 0.46, FAR_EDGE = 0.58;
constexpr double SEED = 0.3;  // a centroid further from its prediction is another dot
constexpr double SHAPE = 0.2; // allowed relative difference of the second moment
constexpr double FOUND = 0.7; // share of the predicted dots a believed identity finds
constexpr size_t MIN_DOTS = 12, CUBIC_DOTS = 40;
constexpr int FIRST_CORNER = 186; // markers from here name a corner and the revision

bool namesCorner(int id) { return id >= FIRST_CORNER; }
int revisionOf(int id) { return (id - FIRST_CORNER) / 4; }

Point2d apply(const Matx33d &H, const Point2d &p) {
  const auto q = H * cv::Vec3d(p.x, p.y, 1);
  return {q[0] / q[2], q[1] / q[2]};
}

Point2d mean(const Quad &q) { return (q[0] + q[1] + q[2] + q[3]) * 0.25; }

// Centers the points and scales their mean distance to sqrt(2).
Matx33d normalizer(const std::vector<Point2d> &p) {
  Point2d c;
  for (const auto &q : p)
    c += q;
  c *= 1.0 / p.size();
  double distance = 0;
  for (const auto &q : p)
    distance += cv::norm(q - c);
  const double s = std::sqrt(2.0) / std::max(distance / p.size(), 1e-12);
  return {s, 0, -s * c.x, 0, s, -s * c.y, 0, 0, 1};
}

Matx33d homography(const std::vector<Point2d> &from, const std::vector<Point2d> &to) {
  const auto A = normalizer(from), B = normalizer(to);
  auto M = cv::Matx<double, 9, 9>::zeros();
  for (size_t i = 0; i < from.size(); i++) {
    const auto s = apply(A, from[i]), d = apply(B, to[i]);
    const double rows[2][9] = {{s.x, s.y, 1, 0, 0, 0, -d.x * s.x, -d.x * s.y, -d.x},
                               {0, 0, 0, s.x, s.y, 1, -d.y * s.x, -d.y * s.y, -d.y}};
    for (const auto &r : rows)
      for (int j = 0; j < 9; j++)
        for (int k = 0; k < 9; k++)
          M(j, k) += r[j] * r[k];
  }
  cv::Mat values, vectors;
  cv::eigen(M, values, vectors);
  const auto H = B.inv() * Matx33d(vectors.ptr<double>(8)) * A;
  return H * (1 / H(2, 2));
}

// Center of the image ellipse of a disc, against the image of its center.
Point2d discShift(const Matx33d &H, const Point2d &uv, double radius) {
  const auto X = H * cv::Vec3d(uv.x, uv.y, 1);
  const double r2 = radius * radius;
  cv::Vec3d q;
  for (int i = 0; i < 3; i++)
    q[i] = X[i] * X[2] - r2 * (H(i, 0) * H(2, 0) + H(i, 1) * H(2, 1));
  return Point2d(q[0] / q[2], q[1] / q[2]) - Point2d(X[0] / X[2], X[1] / X[2]);
}

// Display to image: a homography, and a cubic of what it leaves.
class PlaneMap {
public:
  PlaneMap(const std::vector<Point2d> &uv, const std::vector<Point2d> &xy, bool cubic)
      : H(homography(uv, xy)) {
    if (!cubic)
      return;
    Point2d low = uv[0], high = uv[0];
    for (const auto &p : uv) {
      center_ += p * (1.0 / uv.size());
      low = {std::min(low.x, p.x), std::min(low.y, p.y)};
      high = {std::max(high.x, p.x), std::max(high.y, p.y)};
    }
    scale_ = std::max({(high.x - low.x) / 2, (high.y - low.y) / 2, 1.0});
    auto N = cv::Matx<double, 10, 10>::zeros();
    auto b = cv::Matx<double, 10, 2>::zeros();
    for (size_t i = 0; i < uv.size(); i++) {
      const auto t = terms(uv[i]);
      const auto left = xy[i] - apply(H, uv[i]);
      N += t * t.t();
      b += t * cv::Matx12d(left.x, left.y);
    }
    cv::solve(N, b, c_, cv::DECOMP_SVD);
  }

  Point2d operator()(const Point2d &uv) const {
    const auto bend = terms(uv).t() * c_;
    return apply(H, uv) + Point2d(bend(0), bend(1));
  }

  // d image / d display.
  Matx22d jacobian(const Point2d &uv) const {
    const auto &map = *this;
    const auto du = map(uv + Point2d(0.5, 0)) - map(uv - Point2d(0.5, 0));
    const auto dv = map(uv + Point2d(0, 0.5)) - map(uv - Point2d(0, 0.5));
    return {du.x, dv.x, du.y, dv.y};
  }

  Matx33d H;

private:
  cv::Matx<double, 10, 1> terms(const Point2d &uv) const {
    const double x = (uv.x - center_.x) / scale_, y = (uv.y - center_.y) / scale_;
    return {1, x, y, x * x, x * y, y * y, x * x * x, x * x * y, x * y * y, y * y * y};
  }

  Point2d center_;
  double scale_ = 1;
  cv::Matx<double, 10, 2> c_ = cv::Matx<double, 10, 2>::zeros();
};

bool isGreen(Greens greens, int x, int y) {
  return greens == Greens::All || ((x + y) & 1) == (greens == Greens::OddSum);
}

std::vector<Marker> findMarkers(const cv::Mat &image, const Options &o) {
  cv::Mat small;
  if (o.greens == Greens::All) {
    small = image;
  } else { // a value at every pixel: the mean of the green neighbours
    const cv::Mat cross = (cv::Mat_<float>(3, 3) << 0, .25, 0, .25, 0, .25, 0, .25, 0);
    cv::filter2D(image, small, -1, cross);
    for (int y = 0; y < image.rows; y++)
      for (int x = 0; x < image.cols; x++)
        if (isGreen(o.greens, x, y))
          small.at<float>(y, x) = image.at<float>(y, x);
  }
  if (o.markerScale != 1) {
    cv::Mat shrunk;
    cv::resize(small, shrunk, {}, o.markerScale, o.markerScale, cv::INTER_AREA);
    small = shrunk;
  }
  double low, high;
  cv::minMaxLoc(small, &low, &high);
  cv::Mat bytes(small.size(), CV_8U);
  const float base = float(low), range = std::max(float(high) - base, 1e-9f);
  std::transform(small.begin<float>(), small.end<float>(), bytes.begin<uchar>(),
                 [&](float v) { return uchar((v - base) * 255 / range); });

#if CV_VERSION_MAJOR > 4 || (CV_VERSION_MAJOR == 4 && CV_VERSION_MINOR >= 7)
  const auto dictionary = cv::makePtr<cv::aruco::Dictionary>(
      cv::aruco::getPredefinedDictionary(cv::aruco::DICT_4X4_250));
#else
  const auto dictionary = cv::aruco::getPredefinedDictionary(cv::aruco::DICT_4X4_250);
#endif
  std::vector<int> ids;
  std::vector<std::vector<cv::Point2f>> corners;
  cv::aruco::detectMarkers(bytes, dictionary, corners, ids);
  std::vector<Marker> out;
  for (size_t i = 0; i < ids.size(); i++) {
    Marker m{ids[i], {}};
    for (int k = 0; k < 4; k++)
      m.corners[k] = (Point2d(corners[i][k]) + Point2d(.5, .5)) * (1 / o.markerScale) - Point2d(.5, .5);
    const auto twin = std::find_if(out.begin(), out.end(), [&](const Marker &other) { return other.id == m.id; });
    if (twin == out.end())
      out.push_back(m);
    else
      *twin = m;
  }
  return out;
}

Matx33d placeOf(const Marker &m, const Layout &layout) {
  const auto from = layout.corners(*layout.marker(m.id));
  return homography({from.begin(), from.end()}, {m.corners.begin(), m.corners.end()});
}

// Distance of a marker from where `H` puts `place`, in lattice cells of its own size.
double offPlace(const Matx33d &H, const Point2d &place, const Marker &m, const Layout &layout) {
  Quad seen = layout.corners(place);
  for (auto &p : seen)
    p = apply(H, p);
  const double pixel = cv::norm(m.corners[1] - m.corners[0]) / (6 * layout.module);
  return cv::norm(mean(seen) - mean(m.corners)) / (layout.cell * pixel);
}

// The largest set of markers one marker's homography explains.
std::vector<Marker> agree(const std::vector<Marker> &markers, const Layout &layout) {
  std::vector<Marker> best;
  for (const auto &m : markers) {
    const auto H = placeOf(m, layout);
    const auto at = *layout.marker(m.id);
    std::vector<Marker> near;
    for (const auto &other : markers) {
      const auto place = *layout.marker(other.id);
      if (offPlace(H, place, other, layout) < 0.4 + 0.1 * cv::norm(place - at) / layout.cell)
        near.push_back(other);
    }
    if (near.size() > best.size())
      best = std::move(near);
  }
  return best;
}

struct Centroid {
  Point2d center;
  double peak, moment, sigma;
  bool saturated;
};

// One dot: the centroid of value minus background inside the dot's own cell.
// Nothing when the cell leaves the frame or the centroid runs to another dot.
std::optional<Centroid> centroid(const cv::Mat &image, Greens greens, const Point2d &seed,
                                 const Matx22d &J, double cell) {
  const Matx22d K = J * cell, inverse = K.inv();
  const Point2d reach(FAR_EDGE * std::hypot(K(0, 0), K(0, 1)), FAR_EDGE * std::hypot(K(1, 0), K(1, 1)));
  const double leash = SEED * std::min(std::hypot(K(0, 0), K(1, 0)), std::hypot(K(0, 1), K(1, 1)));
  Point2d c = seed;
  Centroid out;
  for (int step = 0; step < 4; step++) {
    const int x0 = int(std::ceil(c.x - reach.x - 1)), x1 = int(std::floor(c.x + reach.x + 1));
    const int y0 = int(std::ceil(c.y - reach.y - 1)), y1 = int(std::floor(c.y + reach.y + 1));
    if (x0 < 0 || y0 < 0 || x1 >= image.cols || y1 >= image.rows)
      return std::nullopt;

    // Sums of weight w times {1, value} and moments; the level is subtracted after.
    double ring = 0, ringSum = 0, ringSquares = 0, peak = -1e9;
    double w = 0, wx = 0, wy = 0, wq = 0, v = 0, vx = 0, vy = 0, vq = 0, spread = 0;
    for (int y = y0; y <= y1; y++) {
      const float *row = image.ptr<float>(y);
      const double dy = y - c.y;
      const int stride = greens == Greens::All ? 1 : 2;
      for (int x = x0 + !isGreen(greens, x0, y); x <= x1; x += stride) {
        const double dx = x - c.x, value = row[x];
        const double a = inverse(0, 0) * dx + inverse(0, 1) * dy, b = inverse(1, 0) * dx + inverse(1, 1) * dy;
        const double q2 = a * a + b * b;
        if (q2 >= FAR_EDGE * FAR_EDGE)
          continue;
        if (q2 > EDGE * EDGE) {
          ring++, ringSum += value, ringSquares += value * value;
          continue;
        }
        if (q2 < FLAT * FLAT)
          peak = std::max(peak, value);
        const double weight = q2 <= FLAT * FLAT ? 1 : (EDGE - std::sqrt(q2)) / (EDGE - FLAT);
        w += weight, wx += weight * dx, wy += weight * dy, wq += weight * q2;
        v += weight * value, vx += weight * value * dx, vy += weight * value * dy, vq += weight * value * q2;
        spread += weight * weight * (dx * dx + dy * dy);
      }
    }
    if (ring < 8)
      return std::nullopt;
    const double level = ringSum / ring, total = v - level * w;
    if (total <= 0)
      return std::nullopt;
    const Point2d move((vx - level * wx) / total, (vy - level * wy) / total);
    c += move;
    if (cv::norm(c - seed) > leash)
      return std::nullopt;
    const double noise = std::sqrt(std::max(ringSquares / ring - level * level, 0.0));
    out = {c, peak - level, (vq - level * wq) / total / 2, noise * std::sqrt(spread / 2) / total, peak >= 1};
    if (cv::norm(move) < 1e-4)
      break;
  }
  return out;
}

double median(std::vector<double> v) {
  const size_t half = v.size() / 2;
  std::sort(v.begin(), v.end());
  return v.size() % 2 ? v[half] : (v[half - 1] + v[half]) / 2;
}

} // namespace

const Point2d *Layout::marker(int id) const {
  for (const auto &[named, center] : markers)
    if (named == id)
      return &center;
  return nullptr;
}

Quad Layout::corners(const Point2d &c) const {
  const double h = 3 * module;
  return {c + Point2d(-h, -h), c + Point2d(h, -h), c + Point2d(h, h), c + Point2d(-h, h)};
}

Detection detect(const cv::Mat &raw, const Layout &layout, const Options &o) {
  CV_Assert(raw.channels() == 1);
  cv::Mat image;
  raw.convertTo(image, CV_32F, 1 / o.full);

  Detection out;
  std::vector<Marker> seen, foreign;
  for (auto &m : findMarkers(image, o))
    (layout.marker(m.id) ? seen : foreign).push_back(m);
  const auto fail = [&](const char *fault) {
    out.fault = fault;
    std::sort(out.misread.begin(), out.misread.end());
    return out;
  };
  const auto isCorner = [](const Marker &m) { return namesCorner(m.id); };
  const auto named = agree(seen, layout);
  const auto ownCorner = std::find_if(named.begin(), named.end(), isCorner);
  for (const auto &m : foreign)
    out.misread.push_back(m.id);
  if (ownCorner == named.end() && std::any_of(foreign.begin(), foreign.end(), isCorner)) {
    for (const auto &m : seen)
      out.misread.push_back(m.id);
    return fail("wrong_revision");
  }
  if (named.empty())
    return fail("no_target");
  for (const auto &m : seen)
    if (std::none_of(named.begin(), named.end(), [&](const Marker &n) { return n.id == m.id; }))
      out.misread.push_back(m.id);
  out.markers = named;

  std::vector<Point2d> uv, xy;
  for (const auto &m : named)
    for (int k = 0; k < 4; k++) {
      uv.push_back(layout.corners(*layout.marker(m.id))[k]);
      xy.push_back(m.corners[k]);
    }
  PlaneMap plane(uv, xy, false);
  const Point2d middle((raw.cols - 1) / 2.0, (raw.rows - 1) / 2.0);
  out.middle = apply(plane.H.inv(), middle);

  if (ownCorner != named.end()) {
    out.revision = revisionOf(ownCorner->id);
    for (const auto &m : foreign)
      if (namesCorner(m.id)) {
        const auto *place = layout.marker(FIRST_CORNER + 4 * *out.revision + (m.id - FIRST_CORNER) % 4);
        if (place && offPlace(plane.H, *place, m, layout) < 2)
          return fail("revision_mixed");
      }
  }

  struct Found {
    size_t at;
    std::optional<Centroid> dot;
  };
  std::vector<Found> found;
  size_t hits = 0;
  for (int pass = 0; pass < 3; pass++) {
    found.clear();
    std::vector<std::pair<Point2d, Matx22d>> seeds;
    for (size_t i = 0; i < layout.uv.size(); i++) {
      const auto &at = layout.uv[i];
      if (pass == 0 && std::none_of(named.begin(), named.end(), [&](const Marker &m) {
            const auto d = at - *layout.marker(m.id);
            return std::max(std::abs(d.x), std::abs(d.y)) < 4.5 * layout.cell;
          }))
        continue;
      const auto p = plane(at);
      const auto J = plane.jacobian(at);
      const double bx = FAR_EDGE * layout.cell * std::hypot(J(0, 0), J(0, 1));
      const double by = FAR_EDGE * layout.cell * std::hypot(J(1, 0), J(1, 1));
      if (p.x <= bx || p.y <= by || p.x >= raw.cols - 1 - bx || p.y >= raw.rows - 1 - by || cv::determinant(J) <= 0)
        continue;
      found.push_back({i, std::nullopt});
      seeds.emplace_back(p, J);
    }
    cv::parallel_for_({0, int(found.size())}, [&](const cv::Range &range) {
      for (int i = range.start; i < range.end; i++)
        found[i].dot = centroid(image, o.greens, seeds[i].first, seeds[i].second, layout.cell);
    });
    uv.clear(), xy.clear();
    for (const auto &f : found)
      if (f.dot) {
        uv.push_back(layout.uv[f.at]);
        xy.push_back(f.dot->center);
      }
    hits = uv.size();
    if (hits < MIN_DOTS)
      return fail("too_few_dots");
    plane = PlaneMap(uv, xy, hits >= CUBIC_DOTS);
  }
  out.middle = apply(plane.H.inv(), middle);

  std::vector<double> moments, peaks;
  for (const auto &f : found)
    if (f.dot) {
      moments.push_back(f.dot->moment);
      peaks.push_back(f.dot->peak);
    }
  const double moment = median(moments), peak = median(peaks);
  out.predicted = int(found.size());
  out.missing = int(found.size() - hits);
  for (const auto &f : found) {
    if (!f.dot)
      continue;
    const auto &d = *f.dot;
    if (d.saturated)
      out.saturated++;
    else if (std::abs(d.moment / moment - 1) > SHAPE || d.peak < 0.4 * peak)
      out.misshapen++;
    else
      out.dots.push_back({layout.ids[f.at], d.center, discShift(plane.H, layout.uv[f.at], layout.dot / 2), d.sigma, d.peak});
  }
  if (out.dots.size() + out.saturated < FOUND * found.size())
    return fail("identity_conflict");
  if (out.saturated * 2 > int(hits))
    return fail("overexposed");
  std::sort(out.misread.begin(), out.misread.end());
  return out;
}

} // namespace Target
