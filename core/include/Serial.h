#pragma once

#include <cstddef>
#include <cstdint>
#include <napi.h>

#ifdef _WIN32
// An opaque transport-state pointer; never truncate a Windows HANDLE to int.
using SerialDescriptor = std::intptr_t;
#else
using SerialDescriptor = int;
#endif
SerialDescriptor SerialOpen(const Napi::CallbackInfo &info) noexcept;

// Callers serialize write/progress/close using the shared write-seam mutex.
// On Windows a write accepts one copied, bounded overlapped buffer, or
// returns EAGAIN.
std::ptrdiff_t SerialWrite(SerialDescriptor fd, const void *data, size_t bytes);
// True once the driver's output queue is empty, false at the deadline.
bool SerialDrain(SerialDescriptor fd, int timeoutMs);

#ifdef _WIN32
std::ptrdiff_t SerialRead(SerialDescriptor fd, void *data, size_t bytes,
                          int timeoutMs);
void SerialProgress(SerialDescriptor fd);
int SerialOutq(SerialDescriptor fd);
void SerialCancel(SerialDescriptor fd);
void SerialClose(SerialDescriptor fd);
#endif
