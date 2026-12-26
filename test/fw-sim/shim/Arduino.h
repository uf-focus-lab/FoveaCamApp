// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Host HAL shim: the <Arduino.h> surface the REAL firmware translation units
// compile against on the host.
// Implementations live in test/fw-sim/hal.cpp — micros() off the simulated
// clock (uint32, preserving Teensy wrap semantics), noInterrupts()/
// interrupts() as a nesting mask with prioritised interrupt dispatch, a
// recording pin table (Board.h's Pin<> works unchanged), and a Serial that
// fronts a pty or socket.
// Constants keep the Teensy 4 values so Board.h's `switch (Mode)` cases stay
// distinct and the recorded pin modes read the same as on-device.

#pragma once

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

// Exceptions are ON in this host build, so lib/crash.h's CRASH(type, ERR)
// EVALUATES its message argument (the MCU's exceptions-off variant merely
// stringifies it) — Protocol.h's inflate() then needs type_name<T>() in
// scope. Provide it here (<Arduino.h> is every firmware TU's first include)
// instead of editing lib/.
#include <type_name.h>

// --- Teensy core constants (values mirror teensy4/core_pins.h) --------------
#define LOW (0)
#define HIGH (1)
#define INPUT (0)
#define OUTPUT (1)
#define INPUT_PULLUP (2)
#define INPUT_PULLDOWN (3)
#define OUTPUT_OPENDRAIN (4)
#define INPUT_DISABLE (5)
#define FALLING (2)
#define RISING (3)
#define CHANGE (4)
#define LED_BUILTIN (13)

// --- Time ---------------------------------------------------------------------
// Simulated clock (hal.cpp). uint32_t like Teensy's micros(): Global::now()
// keys its wraparound-correct anchor math on this exact return type. The
// delays advance the clock and run the interrupts that fall due meanwhile.
uint32_t micros();
void delay(uint32_t ms);
void delayMicroseconds(uint32_t us);
void delayNanoseconds(uint32_t ns);

// RAM2 and flash placement on the Teensy; ordinary memory on the host.
#define DMAMEM
#define FLASHMEM

// --- Interrupt priorities ----------------------------------------------------
constexpr unsigned IRQ_GPIO6789 = 157;
void NVIC_SET_PRIORITY(unsigned irq, uint8_t priority);

// --- GPIO ----------------------------------------------------------------------
void pinMode(unsigned pin, unsigned mode);
void digitalWrite(unsigned pin, uint8_t val);
uint8_t digitalRead(unsigned pin);
inline uint8_t digitalReadFast(unsigned pin) { return digitalRead(pin); }
void analogWrite(unsigned pin, unsigned duty);
void analogWriteFrequency(unsigned pin, float freq);
void attachInterrupt(unsigned pin, void (*isr)(), int mode);

// noInterrupts()/interrupts() — a recursive-mutex lock/unlock pair. Injected
// strobe "ISRs" acquire the same mutex, so firmware critical
// sections exclude them exactly like cli/sei does on the MCU.
void noInterrupts();
void interrupts();

// The sim reports the Teensy reboot and exits.
[[noreturn]] void _reboot_Teensyduino_();


// --- Serial ----------------------------------------------------------------------
// Fronts Sim::serialFd (a pty master or a socket). Non-blocking reads
// (available() refills an internal buffer; every byte read costs
// Sim::serialByteNs of simulated time). Writes go through a TX_CAPACITY
// buffer drained into the descriptor without waiting, on every write and
// every available(); availableForWrite() is its free space, 0 while
// Sim::serialTxOpen is false.
// dtr() follows Sim::serialDtr, baud() Sim::serialBaud. flush() returns at
// once. No begin(): the Teensy's waits up to 2 s for a host to hold the
// port, so the firmware never calls it.
namespace Platform {
int readSerial();
void writeSerial(const uint8_t *data, size_t size);
} // namespace Platform

class HostSerial {
public:
  int available();
  int availableForWrite();
  void flush() {}
  bool dtr();
  uint32_t baud();

private:
  // Only Platform masks the USB interrupt that the core's reader and writer race.
  friend int Platform::readSerial();
  friend void Platform::writeSerial(const uint8_t *, size_t);
  int read();
  size_t write(const uint8_t *data, size_t len);
  static constexpr size_t TX_CAPACITY = 4096;
  void pump();
  uint8_t rxBuf[4096];
  void refill();
  size_t rxHead = 0, rxLen = 0;
  uint8_t txBuf[TX_CAPACITY];
  size_t txLen = 0;
};

extern HostSerial Serial;
