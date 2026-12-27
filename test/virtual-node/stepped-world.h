// What the world asks of the core's own threads, and they of it.
#pragma once
#include <cstdint>
#include <functional>
namespace Stepped {
int64_t hostNs();
// Blocks until every core thread waits.
void settle();
// Wakes the thread whose sleep ended first, if any ended by `nowNs`.
bool expireOne(int64_t nowNs);
// Runs `job` on the world's thread, some virtual time from now.
void background(std::function<void()> job);
}
