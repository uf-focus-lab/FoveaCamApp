// The stepped build's SteadyTime.h: the world owns the host clock.
#pragma once
#include <cstdint>
namespace Stepped { int64_t nowNs(); }
namespace Arv {
inline int64_t steadyNowNs() { return Stepped::nowNs(); }
inline int64_t steadyNowMs() { return steadyNowNs() / 1000000; }
}
