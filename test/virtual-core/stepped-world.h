// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// What the world asks of the core's threads, and they of it.
#pragma once
#include <cstdint>
#include <functional>
namespace Stepped {
// The calling thread is the world's: it takes turns with the core's.
void enter();
// Runs the core's threads until every one waits.
void settle();
// Runs every thread whose sleep has ended, earliest first, until all wait.
void settleDue(int64_t nowNs);

// The world's time; no thread but its own can move it.
int64_t nowNs();
// Lets a little virtual time pass; false where the world is already passing it.
bool pass();
// Runs `job` on the world's thread, some virtual time from now.
void background(std::function<void()> job);
}
