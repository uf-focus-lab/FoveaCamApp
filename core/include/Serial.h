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

#ifdef _WIN32
// Write accepts one copied, bounded overlapped buffer, or returns EAGAIN.
// Callers serialize write/progress/close using the shared write-seam mutex.
std::ptrdiff_t SerialWrite(SerialDescriptor fd, const void *data, size_t bytes);
std::ptrdiff_t SerialRead(SerialDescriptor fd, void *data, size_t bytes,
                          int timeoutMs);
void SerialProgress(SerialDescriptor fd);
int SerialOutq(SerialDescriptor fd);
bool SerialDrain(SerialDescriptor fd, int timeoutMs);
void SerialCancel(SerialDescriptor fd);
void SerialClose(SerialDescriptor fd);
#endif
