// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

#include "ExposureJoin.h"

#include <algorithm>
#include <charconv>
#include <cmath>

#include <Protocol/Names.h>

namespace Record {

namespace {

using Motion::ExposureRecord;

/** The host span a frame's capture time may take: from the strobe's rise to
 *  one pulse past its fall. */
struct Window {
  int64_t from, to;
  bool holds(int64_t t) const { return from <= t && t <= to; }
};

std::optional<Window> windowOf(int eye, const ExposureRecord &r) {
  const auto &e = r.eyes[eye];
  if (!e.present || !e.riseNs)
    return std::nullopt;
  const int64_t pulse = e.fallNs > e.riseNs ? e.fallNs - e.riseNs : int64_t(e.pulseUs) * 1000;
  return Window{e.riseNs, e.riseNs + 2 * pulse};
}

/** Host ns of the controller's time zero, from any edge stamped in both clocks. */
std::optional<int64_t> clockOffset(const ExposureRecord &r) {
  if (r.triggerNs)
    return r.triggerNs - int64_t(r.triggerUs) * 1000;
  for (const auto &e : r.eyes) {
    if (e.present && e.riseNs)
      return e.riseNs - int64_t(e.riseUs) * 1000;
    if (e.present && e.fallNs)
      return e.fallNs - int64_t(e.fallUs) * 1000;
  }
  return std::nullopt;
}

std::string text(const std::string &s) {
  std::string out = "\"";
  for (const unsigned char c : s) {
    static constexpr char HEX[] = "0123456789abcdef";
    switch (c) {
    case '"': out += "\\\""; break;
    case '\\': out += "\\\\"; break;
    case '\b': out += "\\b"; break;
    case '\f': out += "\\f"; break;
    case '\n': out += "\\n"; break;
    case '\r': out += "\\r"; break;
    case '\t': out += "\\t"; break;
    default:
      if (c < 0x20) {
        out += "\\u00";
        out += HEX[c >> 4];
        out += HEX[c & 15];
      } else {
        out += char(c);
      }
    }
  }
  return out + "\"";
}

std::string big(int64_t v) { return "\"" + std::to_string(v) + "\""; }
std::string time(int64_t ns) { return ns ? big(ns) : "null"; }
std::string point(double x, double y) {
  return "{\"x\":" + jsonNumber(x) + ",\"y\":" + jsonNumber(y) + "}";
}

const char *statusOf(const ExposureRecord &r) {
  return r.skipped                                    ? "Skipped"
         : r.unpaced                                  ? "Unpaced"
         : r.unrecorded                               ? "Unrecorded"
         : r.offPath                                  ? "OffPath"
         : r.strobe == ExposureRecord::Strobe::Late  ? "Late"
         : r.strobe == ExposureRecord::Strobe::Short ? "Short"
                                                      : Protocol::Names::status(r.status);
}

} // namespace

std::string jsonNumber(double v) {
  if (!std::isfinite(v))
    return "null";
  if (v == 0)
    return "0";
  char buffer[64];
  const auto end = std::to_chars(buffer, buffer + sizeof buffer, std::abs(v), std::chars_format::scientific).ptr;
  const std::string shortest(buffer, end);
  const size_t e = shortest.find('e');
  std::string digits = shortest.substr(0, 1);
  if (e > 2)
    digits += shortest.substr(2, e - 2);
  const int exponent = std::stoi(shortest.substr(e + 1)), n = exponent + 1, k = int(digits.size());
  std::string out;
  if (k <= n && n <= 21)
    out = digits + std::string(size_t(n - k), '0');
  else if (0 < n && n <= 21)
    out = digits.substr(0, size_t(n)) + "." + digits.substr(size_t(n));
  else if (-6 < n && n <= 0)
    out = "0." + std::string(size_t(-n), '0') + digits;
  else
    out = digits.substr(0, 1) + (k > 1 ? "." + digits.substr(1) : "") + "e" + (exponent < 0 ? "-" : "+") +
          std::to_string(std::abs(exponent));
  return v < 0 ? "-" + out : out;
}

ExposureJoin::ExposureJoin(std::array<bool, 2> joined, bool named, Out out)
    : joined_(joined), named_(named), out_(std::move(out)) {}

void ExposureJoin::addExposure(const Exposure &record, int64_t nowNs) {
  const auto &r = *record;
  if (!r.calibrationId.empty() && calibrations_.insert(r.calibrationId).second)
    out_.calibration(r.calibrationId);
  for (int eye = 0; eye < 2; eye++) {
    if (!(r.cameras & (eye ? Motion::CAMERA_R : Motion::CAMERA_L)))
      continue;
    // A skipped visit never triggered, so it takes no frame.
    if (r.skipped || !joined_[eye]) {
      write(eye, r, nullptr);
      continue;
    }
    auto &e = eyes_[eye];
    e.exposures.push_back({record, e.nextOrdinal++, nowNs});
    drain(eye, nowNs, false, false);
  }
}

void ExposureJoin::addFrame(int eye, const WrittenFrame &frame, int64_t nowNs) {
  auto &frames = eyes_[eye].frames;
  const auto at = std::find_if(frames.rbegin(), frames.rend(),
                               [&](const Held &h) { return h.frame.seq <= frame.seq; });
  frames.insert(at.base(), {frame, nowNs});
  drain(eye, nowNs, false, false);
}

void ExposureJoin::flush(int64_t nowNs, bool all) {
  for (int eye = 0; eye < 2; eye++) {
    drain(eye, nowNs, true, all);
    if (all && eyes_[eye].lost) {
      out_.slip(std::string(eye ? "R" : "L") + ": frames stopped matching their exposures' strobes");
      eyes_[eye].lost.reset();
    }
  }
}

void ExposureJoin::drain(int eye, int64_t nowNs, bool flushing, bool all) {
  auto &e = eyes_[eye];
  const auto expired = [&](int64_t atNs) { return all || nowNs - atNs >= HOLD_NS; };
  const auto forget = [&] {
    while (flushing && !e.frames.empty() && expired(e.frames.front().atNs))
      e.frames.pop_front();
  };
  const auto next = [&](const WrittenFrame *frame) {
    const auto record = std::move(e.exposures.front().record);
    e.exposures.pop_front();
    write(eye, *record, frame);
  };
  const auto take = [&] {
    const auto frame = e.frames.front().frame;
    e.frames.pop_front();
    next(&frame);
  };
  for (;;) {
    if (!e.offset && !anchor(eye)) {
      if (!flushing)
        return;
      if (!e.exposures.empty() && expired(e.exposures.front().atNs)) {
        next(nullptr);
        continue;
      }
      return forget();
    }
    if (e.exposures.empty())
      return forget();
    const auto &head = e.exposures.front();
    const int64_t seq = head.ordinal + *e.offset;
    while (!e.frames.empty() && e.frames.front().frame.seq < seq)
      e.frames.pop_front();
    const bool waited = flushing && expired(head.atNs);
    if (e.frames.empty()) {
      if (!waited)
        return;
      next(nullptr);
      continue;
    }
    const auto &held = e.frames.front().frame;
    if (held.seq > seq) {
      next(nullptr);
      continue;
    }
    if (const auto window = windowOf(eye, *head.record)) {
      if (window->holds(held.tNs)) {
        take();
        continue;
      }
      const int64_t previous = *e.offset;
      e.offset.reset();
      e.lost = previous;
      if (anchor(eye) && *e.offset == previous)
        next(nullptr);
      continue;
    }
    // No strobe of its own: the next exposure's tells whose frame this is.
    if (const auto window = e.exposures.size() > 1 ? windowOf(eye, *e.exposures[1].record) : std::nullopt) {
      if (window->holds(held.tNs)) {
        next(nullptr);
        --*e.offset;
      } else {
        take();
      }
      continue;
    }
    if (!waited)
      return;
    take();
  }
}

// The first exposure whose strobe holds exactly one frame that no other
// exposure's strobe holds fixes the offset.
bool ExposureJoin::anchor(int eye) {
  auto &e = eyes_[eye];
  for (const auto &pending : e.exposures) {
    const auto window = windowOf(eye, *pending.record);
    if (!window)
      continue;
    const Held *inside = nullptr;
    int count = 0;
    for (const auto &held : e.frames)
      if (window->holds(held.frame.tNs)) {
        inside = &held;
        count++;
      }
    if (count != 1)
      continue;
    if (std::ranges::any_of(e.exposures, [&](const Pending &other) {
          const auto w = windowOf(eye, *other.record);
          return &other != &pending && w && w->holds(inside->frame.tNs);
        }))
      continue;
    e.offset = int64_t(inside->frame.seq) - pending.ordinal;
    if (e.lost && *e.lost != *e.offset)
      out_.slip(std::string(eye ? "R" : "L") + ": frame counter moved by " + std::to_string(*e.offset - *e.lost) +
                " against the exposures; re-anchored at exposure " + std::to_string(pending.record->id));
    e.lost.reset();
    return true;
  }
  return false;
}

void ExposureJoin::write(int eye, const ExposureRecord &r, const WrittenFrame *frame) {
  const auto &e = r.eyes[eye];
  const auto offset = e.present ? clockOffset(r) : std::nullopt;
  std::string target = "null";
  if (r.origin == ExposureRecord::Origin::Visit) {
    const auto name = names_.find(r.visitId);
    if (name != names_.end())
      target = text(name->second);
    else if (!named_)
      target = text(std::to_string(r.visitId));
  }
  std::string json = "{\"exposureId\":" + std::to_string(r.id) + ",\"stream\":\"" + (eye ? "right" : "left") +
                     "\",\"targetId\":" + target + ",\"status\":\"" + statusOf(r) + "\",\"triggerNs\":" +
                     time(r.triggerNs) + ",\"releaseNs\":" + time(r.releaseNs) + ",\"strobe\":{\"riseNs\":" +
                     time(e.present ? e.riseNs : 0) + ",\"fallNs\":" + time(e.present ? e.fallNs : 0) +
                     "},\"segments\":[";
  if (offset)
    for (size_t i = 0; i < e.segments.size(); i++) {
      const auto &[seq, tUs, p0, s] = e.segments[i];
      json += (i ? ",{" : "{") + std::string("\"startNs\":") + big(int64_t(tUs) * 1000 + *offset) +
              ",\"durationNs\":" + std::to_string(uint64_t(s.duration_us) * 1000) + ",\"p0\":" + point(p0.x, p0.y) +
              ",\"p1\":" + point(s.p1x, s.p1y) + ",\"p2\":" + point(s.p2x, s.p2y) + ",\"p3\":" +
              point(s.p3x, s.p3y) + "}";
    }
  json += "],\"intended\":";
  json += e.present && e.intended ? "{\"angles\":" + point(e.intendedAngle.x, e.intendedAngle.y) +
                                        ",\"volts\":" + point(e.intendedVolts.x, e.intendedVolts.y) + "}"
                                  : "null";
  json += ",\"calibrationId\":" + text(r.calibrationId) + ",\"profile\":\"" +
          (r.profile == Motion::Profile::Lifted ? "lifted" : "baseline") + "\",\"trackUpdates\":[";
  if (e.present)
    for (size_t i = 0; i < e.trackUpdates.size(); i++)
      json += (i ? "," : "") + std::to_string(e.trackUpdates[i]);
  json += "],\"logTime\":" + big(frame ? frame->logTimeNs : r.triggerNs) +
          ",\"sequence\":" + std::to_string(frame ? int64_t(frame->seq) : UNMATCHED) + "}";
  out_.post(std::move(json));
}

} // namespace Record
