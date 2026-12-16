// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Arduino.h>

#include <cstring>

#include "Dac.h"
#include "Global.h"
#include "MEMS.h"

namespace Dac {

namespace {

Owner current = Owner::POSE;
MirrorPosition targetLeft{}, targetRight{};
bool hasTarget = false;
bool dirty = false;   // the pose target is not on the DAC yet
bool refresh = false; // re-commit the owner's pair after a MEMS re-init
MirrorPosition driveLeft{}, driveRight{};
// The first drive() after claim() writes even an unchanged pair.
bool firstDrive = false;
// What the DAC was last written with; unknown after boot or a disarm, when
// every channel sits at the bias.
MirrorPosition dacLeft{}, dacRight{};
bool dacKnown = false;
uint64_t movedAt = 0;
bool outsideEnvelope = false;

bool same(const MirrorPosition &a, const MirrorPosition &b) {
  return std::memcmp(&a, &b, sizeof(MirrorPosition)) == 0;
}

bool centred(uint16_t a, uint16_t b) {
  const int32_t offset =
      int32_t(a) + int32_t(b) - 2 * int32_t(Global::bias_voltage);
  return offset <= Protocol::Limits::COMMON_MODE_TOLERANCE &&
         -offset <= Protocol::Limits::COMMON_MODE_TOLERANCE;
}

struct Pair {
  const MirrorPosition &left;
  const MirrorPosition &right;
};

// Runs inside the final APPLY-edge critical section: bounded RAM stores only.
void publishApplied(void *context) {
  TrajectoryTiming::appliedEdge();
  const auto &pair = *static_cast<const Pair *>(context);
  dacLeft = pair.left;
  dacRight = pair.right;
  dacKnown = true;
  if (current != Owner::POSE) {
    driveLeft = pair.left;
    driveRight = pair.right;
  }
}

void write(const MirrorPosition &left, const MirrorPosition &right) {
  if (!inEnvelope(left) || !inEnvelope(right)) {
    outsideEnvelope = true;
    return;
  }
  const bool moved =
      !dacKnown || !same(left, dacLeft) || !same(right, dacRight);
  Pair pair{left, right};
  MEMS::set(MEMS::Device::LEFT, left);
  MEMS::set(MEMS::Device::RIGHT, right);
  MEMS::apply(publishApplied, &pair);
  if (moved) movedAt = Global::time.now();
}

} // namespace

bool inEnvelope(const MirrorPosition &pose) {
  return centred(pose.ch[0], pose.ch[1]) && centred(pose.ch[2], pose.ch[3]);
}

Owner owner() { return current; }

Outcome setPose(const MirrorPosition &left, const MirrorPosition &right,
                bool now) {
  if (!Global::system_enabled)
    return REFUSE(Disabled, "Mirror drivers are disabled");
  if (current != Owner::POSE) return REFUSE(Owned, "A playback owns the DAC");
  if (!inEnvelope(left) || !inEnvelope(right))
    return REFUSE(Range, "Pose outside the voltage envelope");
  if (!hasTarget || !same(left, targetLeft) || !same(right, targetRight)) {
    targetLeft = left;
    targetRight = right;
    hasTarget = true;
    dirty = true;
  }
  if (now) tick();
  return nullptr;
}

void committed(MirrorPosition &left, MirrorPosition &right) {
  left = dacLeft;
  right = dacRight;
  if (!dacKnown)
    for (uint8_t i = 0; i < 4; i++)
      left.ch[i] = right.ch[i] = Global::bias_voltage;
}

uint64_t lastMove() { return movedAt; }

bool refusedWrite() { return outsideEnvelope; }

void claim(Owner playback) {
  // A playback starts from the last committed pair.
  MirrorPosition left, right;
  committed(left, right);
  dirty = false;
  refresh = false;
  firstDrive = true;
  current = playback;
  driveLeft = left;
  driveRight = right;
}

void drive(const MirrorPosition &left, const MirrorPosition &right) {
  if (current == Owner::POSE) return;
  if (!firstDrive && !refresh && same(left, driveLeft) &&
      same(right, driveRight))
    return;
  write(left, right);
  refresh = false;
  firstDrive = false;
}

void release() {
  if (current == Owner::POSE) return;
  current = Owner::POSE;
  targetLeft = driveLeft;
  targetRight = driveRight;
  hasTarget = true;
  dirty = false;
}

void reinit() {
  dacKnown = false;
  movedAt = Global::time.now();
  if (hasTarget || current != Owner::POSE) refresh = true;
}

void tick() {
  // A playback commits its own refresh with its next paired drive().
  if (current != Owner::POSE) return;
  if (!hasTarget) {
    refresh = false;
    return;
  }
  if (!dirty && !refresh) return;
  write(targetLeft, targetRight);
  dirty = false;
  refresh = false;
}

void clear() {
  current = Owner::POSE;
  hasTarget = false;
  dirty = refresh = firstDrive = false;
  dacKnown = false;
  movedAt = Global::time.now();
  outsideEnvelope = false;
}

} // namespace Dac
