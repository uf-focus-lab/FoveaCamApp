// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "MotionRecords.h"

#include <algorithm>
#include <cmath>

#include "MotionClock.h"

namespace Motion {

using Protocol::Status;

namespace {

constexpr uint64_t AIM_KEEP_US = 5'000'000;
constexpr size_t SHIFTED_KEPT = 256;
// A strobe opening later or closing sooner than its trigger by more than
// this marks its exposure Late or Short, µs.
constexpr double STROBE_TOLERANCE_US = 250;

} // namespace

uint8_t eyesOf(uint8_t cameras) {
  return (cameras & CAMERA_L ? LEFT : 0) | (cameras & CAMERA_R ? RIGHT : 0);
}

void ExposureJoiner::aimed(int lane, uint64_t fromUs, const Reference &ref, uint64_t update) {
  aims_[lane].push_back({fromUs, ref, update});
}

void ExposureJoiner::shifted(uint64_t update, const Track &measured) {
  shifted_[update] = measured;
  if (shifted_.size() > SHIFTED_KEPT)
    shifted_.erase(shifted_.begin());
}

void ExposureJoiner::offPlan(int lane, uint64_t fromUs, uint64_t untilUs) {
  offPlan_[lane].push_back({fromUs, untilUs});
}

void ExposureJoiner::resumes(int lane, uint64_t atUs) {
  auto &spans = offPlan_[lane];
  if (!spans.empty() && spans.back().second == UINT64_MAX)
    spans.back().second = atUs;
  while (!spans.empty() && spans.front().second + JOURNAL_KEEP_US < atUs)
    spans.pop_front();
}

void ExposureJoiner::forget(uint64_t nowUs) {
  for (auto &aims : aims_)
    while (aims.size() > 1 && aims[1].fromUs + AIM_KEEP_US < nowUs)
      aims.pop_front();
}

bool ExposureJoiner::leftPlan(int e, const EyeExposure &eye, const Trigger &t) const {
  const double close = double(eye.fallUs ? eye.fallUs : t.openUs + t.pulseUs);
  const double open = double(eye.riseUs ? eye.riseUs : t.openUs);
  for (const auto &[from, until] : offPlan_[e])
    if (open < double(until) + t.commandLeadUs && close > double(from))
      return true;
  return false;
}

ExposureRecord ExposureJoiner::join(const Trigger &t, const Packet::Exposure &x, Source source,
                                    const Lane *const (&lanes)[2]) const {
  const bool reported = source == Source::Controller, unrecorded = source == Source::Silent;
  ExposureRecord rec;
  rec.id = reported || unrecorded ? x.id : 0;
  rec.frameId = x.frame_id;
  rec.cameras = t.cameras;
  rec.status = Status(x.status);
  rec.triggerUs = x.t_trigger;
  rec.releaseUs = x.t_release;
  rec.triggerNs = x.t_trigger ? clock_.toHost(double(x.t_trigger)) : 0;
  rec.releaseNs = x.t_release ? clock_.toHost(double(x.t_release)) : 0;
  rec.plannedOpenUs = t.openUs;
  rec.pulseUs = t.pulseUs;
  rec.maxLateWriteUs = x.max_late_write_us;
  rec.origin = t.origin;
  rec.visitId = t.visitId;
  rec.jumpUs = t.jumpUs;
  rec.jumpBound = t.jumpBound;
  rec.strayRad = t.strayRad;
  rec.requestId = t.requestId;
  rec.occurrence = t.occurrence;
  rec.slot = t.slot;
  rec.program = t.program;
  rec.skipped = t.skipped;
  rec.unpaced = t.unpaced && rec.status == Status::Timeout && !unrecorded;
  rec.unrecorded = unrecorded;
  if (t.skipped)
    rec.reason = "deadline";
  else if (rec.unpaced)
    rec.reason = "readout";
  else if (unrecorded)
    rec.reason = "no record from the controller";
  rec.calibrationId = t.calibrationId;
  rec.profile = t.profile;
  const uint8_t eyes = eyesOf(t.cameras);
  for (int e = 0; e < 2; e++) {
    if (!(eyes & (1 << e)))
      continue;
    const Packet::EyeStrobe &strobe = x.eyes[e];
    EyeExposure &eye = rec.eyes[e];
    eye.present = true;
    eye.pulseUs = t.pulseUs;
    eye.riseUs = strobe.strobe_rise;
    eye.fallUs = strobe.strobe_fall;
    eye.riseNs = strobe.strobe_rise ? clock_.toHost(double(strobe.strobe_rise)) : 0;
    eye.fallNs = strobe.strobe_fall ? clock_.toHost(double(strobe.strobe_fall)) : 0;
    eye.seqAtRise = strobe.seq_at_rise;
    eye.seqAtFall = strobe.seq_at_fall;
    eye.atRise = {strobe.x_rise, strobe.y_rise};
    eye.atFall = {strobe.x_fall, strobe.y_fall};
    const uint64_t open = strobe.strobe_rise ? strobe.strobe_rise
                          : x.t_trigger      ? x.t_trigger
                                             : t.openUs;
    const uint64_t close = strobe.strobe_fall ? strobe.strobe_fall
                           : x.t_release      ? x.t_release
                                              : t.openUs + t.pulseUs;
    eye.lagUs = t.lag[e];
    eye.sweepToleranceD = t.sweepToleranceD[e];
    eye.reach = t.reach[e];
    const uint64_t cover = uint64_t(std::ceil(std::max(0.0, peak(t.lag[e]))));
    const uint64_t from = open - std::min(open, cover);
    journal_.window(e, from, open, close, eye);
    const double mid = (double(open) + double(close)) / 2 - t.commandLeadUs;
    std::optional<Reference> ref;
    uint64_t update = t.update[e];
    if (t.hasRef[e]) {
      ref = t.ref[e];
    } else {
      for (const Aimed &r : aims_[e])
        if (double(r.fromUs) <= mid) {
          ref = r.ref;
          update = r.update;
        }
    }
    // A track's centre is bound late: a visit is drawn on the last sample
    // the lane took up before its window opened.
    const double bound = t.hasRef[e] ? double(open) - t.commandLeadUs : mid;
    if (ref && ref->target.kind == Target::Kind::Track)
      for (const Aimed &r : aims_[e])
        if (double(r.fromUs) <= bound && r.ref.target.kind == Target::Kind::Track &&
            r.ref.target.track.id == ref->target.track.id &&
            r.ref.target.track.t_ref_us >= ref->target.track.t_ref_us) {
          ref->target.track = r.ref.target.track;
          update = r.update;
        }
    if (update)
      eye.trackUpdates.push_back(update);
    if (ref) {
      const Lane &lane = *lanes[e];
      eye.intended = true;
      eye.intendedVolts = dToVolts(lane.reference(*ref, mid));
      eye.intendedAngle = lane.config().model.angle(eye.intendedVolts);
      eye.centerAngle = lane.config().model.angle(dToVolts(lane.reference({ref->target}, mid)));
      if (ref->target.kind == Target::Kind::Track) {
        eye.tracked = true;
        eye.trackDirection = ref->target.track.at(mid);
        eye.trackAgeUs = mid - double(ref->target.track.t_ref_us);
        if (const auto it = shifted_.find(update); it != shifted_.end()) {
          eye.trackShifted = true;
          eye.trackShift = it->second.at(mid) - eye.trackDirection;
        }
      }
      // Only a lane that inverts its plant puts the mirror on the path; an
      // uncompensated one's shortfall is in its mirror samples.
      if (rec.status == Status::Ok && reported && lane.modelled())
        for (const MirrorSample &m : eye.mirror)
          if (m.tUs >= open && m.tUs <= close) {
            // A visit is held to the path it was asked to draw, a scan
            // edited live to the plan blending between its edits.
            const Vec2 planned = std::isfinite(m.planned.x) && !t.through && !t.hasRef[e]
                                     ? m.planned
                                     : lane.reference(*ref, double(m.tUs) - t.commandLeadUs);
            const auto angle = [&](Vec2 d) { return lane.config().model.angle(d / D_PER_VOLT); };
            eye.residualD = std::max(eye.residualD, peak(m.d - planned));
            eye.residualRad = std::max(eye.residualRad, peak(angle(m.d) - angle(planned)));
          }
    }
    if (rec.status == Status::Ok && reported && strobe.strobe_rise && strobe.strobe_fall &&
        x.t_trigger && rec.strobe == ExposureRecord::Strobe::Ok) {
      if (double(strobe.strobe_rise) > double(x.t_trigger) + STROBE_TOLERANCE_US)
        rec.strobe = ExposureRecord::Strobe::Late;
      else if (double(strobe.strobe_fall - strobe.strobe_rise) + STROBE_TOLERANCE_US <
               double(eye.pulseUs ? eye.pulseUs : t.pulseUs))
        rec.strobe = ExposureRecord::Strobe::Short;
      if (rec.strobe != ExposureRecord::Strobe::Ok)
        rec.reason = "strobe " + std::to_string(int64_t(strobe.strobe_rise) - int64_t(x.t_trigger)) +
                     " us after the trigger, open " +
                     std::to_string(int64_t(strobe.strobe_fall) - int64_t(strobe.strobe_rise)) +
                     " of " + std::to_string(t.pulseUs) + " us";
    }
  }
  if (x.clamped & t.cameras) {
    rec.offPath = true;
    rec.reason = "guard";
  }
  if (rec.status == Status::Ok && reported && !rec.offPath)
    for (int e = 0; e < 2; e++)
      if ((eyes & (1 << e)) && leftPlan(e, rec.eyes[e], t)) {
        rec.offPath = true;
        rec.reason = "lane off its plan inside the window";
      }
  return rec;
}

} // namespace Motion
