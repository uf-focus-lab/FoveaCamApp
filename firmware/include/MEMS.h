// =============================================================================
// Header file for mems operations
// =============================================================================
// License: MIT
// Author: Yuxuan Zhang (zhangyuxuan@ufl.edu)
// =============================================================================void
#ifndef MEMS_DRV_H
#define MEMS_DRV_H

#include <Arduino.h>
#include <cstdint>

#include <Protocol/Packet.h>

namespace MEMS {

typedef enum Device : uint8_t {
  NONE = 0b00,
  LEFT = 0b01,
  RIGHT = 0b10,
  ALL = 0b11,
} Device;

// The four channel codes of one mirror: x+, x-, y+, y-.
struct Channels {
  uint16_t ch[4];
};

// An axis pair driven at bias + d and bias - d.
inline Channels channels(uint16_t bias, int16_t x, int16_t y) {
  return {{uint16_t(bias + x), uint16_t(bias - x), uint16_t(bias + y),
           uint16_t(bias - y)}};
}

// Full AD5664R init on both mirrors: RESET, internal reference on, all DAC
// channels powered, software LDAC, then V_BIAS (Global::bias) on all
// channels. "Broadcast" = the same word on both buses, in lockstep.
void enable();
// Park both mirrors at V_BIAS (all channels). Does NOT touch Board::enable or
// FCLK — Safety::disarm sequences those.
void disable();
// STAGE a position for one or both mirrors; nothing goes on the wire until
// apply(). Restaging before apply() overwrites (latest wins).
void set(Device device, const Channels &pos);
// Commit every staged position: per staged mirror 3x WRITE_IREG (channels A,
// B, D) + 1x APPLY_IREG (channel C, write + update all), both buses in
// lockstep, so all channels of both mirrors change on the same final SCLK
// edge. No-op when nothing is staged.
// Synchronous hook at the final APPLY falling edge, after both lane stores
// and before that edge restores interrupts. It must only publish bounded RAM
// state: no waiting, allocation or re-entrant bus calls. Context lives until
// apply() returns; the hook is never retained or called asynchronously.
using AppliedHook = void (*)(void *context);
void apply(AppliedHook applied = nullptr, void *context = nullptr);

} // namespace MEMS

#endif
