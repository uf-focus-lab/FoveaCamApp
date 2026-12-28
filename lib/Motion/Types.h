// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cmath>
#include <cstdint>

namespace Motion {

struct Vec2 {
  double x = 0, y = 0;
};

inline Vec2 operator+(Vec2 a, Vec2 b) { return {a.x + b.x, a.y + b.y}; }
inline Vec2 operator-(Vec2 a, Vec2 b) { return {a.x - b.x, a.y - b.y}; }
inline Vec2 operator*(Vec2 a, double k) { return {a.x * k, a.y * k}; }
inline Vec2 operator*(double k, Vec2 a) { return {a.x * k, a.y * k}; }
inline Vec2 operator/(Vec2 a, double k) { return {a.x / k, a.y / k}; }

inline bool finite(Vec2 v) { return std::isfinite(v.x) && std::isfinite(v.y); }

// Per-axis magnitude: each axis is an independent electrode pair.
inline double peak(Vec2 v) {
  const double x = std::fabs(v.x), y = std::fabs(v.y);
  return x > y ? x : y;
}

struct Point16 {
  int16_t x = 0, y = 0;
};

enum class Eye : uint8_t { L = 0, R = 1 };

// Half-open interval of controller time.
struct Window {
  uint64_t open_us = 0, close_us = 0;
  bool contains(uint64_t t) const { return t >= open_us && t < close_us; }
};

} // namespace Motion
