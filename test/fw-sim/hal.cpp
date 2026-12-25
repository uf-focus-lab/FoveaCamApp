// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Host HAL implementation: the Arduino/GPIO surface the real firmware TUs run
// against, on a simulated clock. Pin writes go to a level table and the
// observation hooks, fast-GPIO register writes (the MEMS bus bit-bang) go
// through a Teensy 4.0 port model whose bus decoder reports DAC words, and
// interrupts (the IntervalTimer tick, pin-change handlers) are dispatched at
// their due times by priority, deferred while masked or while a handler of
// equal or higher priority runs.

#include <algorithm>
#include <cerrno>
#include <cstdarg>
#include <cstdlib>
#include <cstring>
#include <unistd.h>
#include <vector>

#include <Arduino.h>
#include <IntervalTimer.h>
#include <core_pins.h>

#include "sim.h"

#include "Board.h" // Board::dac lane pins (MEMS bus decoder)

void (*Sim::onPinWrite)(unsigned, uint8_t) = nullptr;
void (*Sim::onDacWord)(uint8_t, const uint8_t *, size_t) = nullptr;
void (*Sim::onIrqRestore)() = nullptr;
void (*Sim::onPwm)(unsigned, bool, float) = nullptr;

// --- Clock and interrupts -------------------------------------------------------

namespace {

constexpr unsigned PIN_COUNT = 64;
constexpr unsigned THREAD = 256; // priority of the main loop

struct PinState {
  uint8_t mode = INPUT_DISABLE;
  uint8_t level = LOW;
  void (*isr)() = nullptr;
};
PinState pins[PIN_COUNT];

uint64_t clockNs = 0;
unsigned masked = 0;
unsigned running = THREAD;
uint8_t gpioPriority = 128;

struct Timer {
  bool active = false;
  void (*callback)() = nullptr;
  uint64_t periodNs = 0, dueNs = 0;
  uint8_t priority = 128;
  uint64_t runs = 0;
};
// The IntervalTimer channels, then the one-shot Platform alarm.
constexpr int INTERVAL_TIMERS = 4, ALARM = 4;
Timer timers[INTERVAL_TIMERS + 1];

struct Edge {
  uint64_t atNs;
  unsigned pin;
  uint8_t level;
};
std::vector<Edge> edges;

} // namespace

uint64_t Sim::tickLatencyNs = 0;

namespace {

uint64_t runsAt(int timer) {
  return timers[timer].dueNs + (timer == ALARM ? 0 : Sim::tickLatencyNs);
}

// The earliest interrupt that may run now, by due time then priority.
bool runnable(uint64_t &at, unsigned &priority, int &timer, size_t &edge) {
  bool found = false;
  auto consider = [&](uint64_t t, unsigned p, int ti, size_t ei) {
    if (t > clockNs || p >= running) return;
    if (!found || t < at || (t == at && p < priority)) {
      found = true;
      at = t;
      priority = p;
      timer = ti;
      edge = ei;
    }
  };
  for (int i = 0; i <= ALARM; i++)
    if (timers[i].active) consider(runsAt(i), timers[i].priority, i, 0);
  for (size_t i = 0; i < edges.size(); i++)
    consider(edges[i].atNs, gpioPriority, -1, i);
  return found;
}

void dispatch() {
  while (masked == 0) {
    uint64_t at = 0;
    unsigned priority = 0;
    int timer = -1;
    size_t edge = 0;
    if (!runnable(at, priority, timer, edge)) return;
    const unsigned saved = running;
    running = priority;
    Sim::Firmware firmware;
    if (timer >= 0) {
      Timer &t = timers[timer];
      if (timer == ALARM) {
        t.active = false;
      } else {
        t.dueNs += t.periodNs;
        while (runsAt(timer) <= clockNs) t.dueNs += t.periodNs;
      }
      t.runs++;
      t.callback();
    } else {
      const Edge e = edges[edge];
      edges.erase(edges.begin() + ptrdiff_t(edge));
      if (e.pin < PIN_COUNT) {
        pins[e.pin].level = e.level;
        if (pins[e.pin].isr) pins[e.pin].isr();
      }
    }
    running = saved;
  }
}

// The next due time of any pending interrupt after the current time.
uint64_t nextEvent(uint64_t limit) {
  uint64_t next = limit;
  for (int i = 0; i <= ALARM; i++) {
    const uint64_t at = runsAt(i);
    if (timers[i].active && at > clockNs && at < next) next = at;
  }
  for (const Edge &e : edges)
    if (e.atNs > clockNs && e.atNs < next) next = e.atNs;
  return next;
}

uint64_t cycleRemainder = 0;

} // namespace

uint64_t Sim::nowNs() { return clockNs; }
uint64_t Sim::nowUs() { return clockNs / 1000; }

void Sim::setClock(uint64_t us) { clockNs = us * 1000; }

void Sim::advanceNs(uint64_t ns) {
  const uint64_t target = clockNs + ns;
  dispatch();
  while (clockNs < target) {
    clockNs = nextEvent(target);
    dispatch();
  }
  Sim::checkWatchdog();
}

void Sim::advanceTo(uint64_t us) {
  if (us * 1000 > clockNs) advanceNs(us * 1000 - clockNs);
}

void Sim::scheduleEdge(uint64_t us, unsigned pin, uint8_t level) {
  edges.push_back({us * 1000, pin, uint8_t(level ? HIGH : LOW)});
}

void Sim::clearEdges() { edges.clear(); }

uint64_t Sim::timerRuns() {
  uint64_t runs = 0;
  for (int i = 0; i < INTERVAL_TIMERS; i++) runs += timers[i].runs;
  return runs;
}

uint32_t micros() { return static_cast<uint32_t>(clockNs / 1000); }

void delay(uint32_t ms) { Sim::advanceNs(uint64_t(ms) * 1'000'000); }
void delayMicroseconds(uint32_t us) { Sim::advanceNs(uint64_t(us) * 1000); }
void delayNanoseconds(uint32_t ns) { Sim::advanceNs(ns); }

void noInterrupts() { masked++; }
void interrupts() {
  if (masked > 0) masked--;
  if (masked > 0) return;
  if (Sim::onIrqRestore) {
    Sim::Untracked untracked;
    Sim::onIrqRestore();
  }
  dispatch();
}

void NVIC_SET_PRIORITY(unsigned irq, uint8_t priority) {
  if (irq == IRQ_GPIO6789) gpioPriority = priority;
}

void Sim::alarm(uint64_t atNs, uint8_t priority, void (*callback)()) {
  timers[ALARM] = {true, callback, 0, atNs, priority, timers[ALARM].runs};
}

void Sim::alarmCancel() { timers[ALARM].active = false; }

bool IntervalTimer::begin(callback_t callback, uint32_t periodUs) {
  for (int i = 0; i < INTERVAL_TIMERS; i++) {
    if (timers[i].active) continue;
    slot = i;
    timers[i] = {true, callback, uint64_t(periodUs) * 1000,
                 clockNs + uint64_t(periodUs) * 1000, level, 0};
    return true;
  }
  return false;
}

void IntervalTimer::end() {
  if (slot >= 0) timers[slot].active = false;
  slot = -1;
}

void IntervalTimer::priority(uint8_t n) {
  level = n;
  if (slot >= 0) timers[slot].priority = n;
}

// --- GPIO -----------------------------------------------------------------------

namespace {
void pinChanged(unsigned pin, uint8_t level) {
  Sim::Untracked untracked;
  if (Sim::onPinWrite) Sim::onPinWrite(pin, level);
}
} // namespace

void pinMode(unsigned pin, unsigned mode) {
  if (pin >= PIN_COUNT)
    return;
  pins[pin].mode = static_cast<uint8_t>(mode);
  // An input with a pull resistor and nothing driving it sits at the rail the
  // resistor pulls to — the level the firmware reads before any injected edge.
  if (mode == INPUT_PULLUP)
    pins[pin].level = HIGH;
  else if (mode == INPUT_PULLDOWN)
    pins[pin].level = LOW;
}

void digitalWrite(unsigned pin, uint8_t val) {
  if (pin >= PIN_COUNT)
    return;
  val = val ? HIGH : LOW;
  if (pins[pin].level == val)
    return; // record CHANGES only — re-writes are electrically invisible
  pins[pin].level = val;
  pinChanged(pin, val);
}

uint8_t digitalRead(unsigned pin) {
  return pin < PIN_COUNT ? pins[pin].level : LOW;
}

uint8_t Sim::pinLevel(unsigned pin) { return digitalRead(pin); }

void analogWrite(unsigned pin, unsigned duty) {
  Sim::emit("pwm pin=%u duty=%u", pin, duty);
  Sim::Untracked untracked;
  if (Sim::onPwm) Sim::onPwm(pin, false, float(duty));
}

void analogWriteFrequency(unsigned pin, float freq) {
  Sim::emit("pwm pin=%u freq=%.1f", pin, static_cast<double>(freq));
  Sim::Untracked untracked;
  if (Sim::onPwm) Sim::onPwm(pin, true, freq);
}

void attachInterrupt(unsigned pin, void (*isr)(), int mode) {
  (void)mode; // firmware only uses CHANGE
  if (pin < PIN_COUNT)
    pins[pin].isr = isr;
}

[[noreturn]] void _reboot_Teensyduino_() {
  Sim::emit("reboot");
  std::exit(0);
}

// --- Serial -----------------------------------------------------------------------

int Sim::serialFd = -1;
uint32_t Sim::serialByteNs = 0;
int Sim::serialUncounted = 0;
bool Sim::serialRxOpen = true;
bool Sim::serialTxOpen = true;
bool Sim::serialDtr = true;
uint32_t Sim::serialBaud = 115200;

HostSerial Serial;

// Appends what the host sent since, as the USB interrupt does.
void HostSerial::refill() {
  pump();
  if (!Sim::serialRxOpen)
    return;
  if (rxHead == rxLen)
    rxHead = rxLen = 0;
  if (rxLen == sizeof(rxBuf))
    return;
  const ssize_t n = ::read(Sim::serialFd, rxBuf + rxLen, sizeof(rxBuf) - rxLen);
  if (n > 0)
    rxLen += static_cast<size_t>(n);
}

int HostSerial::available() {
  refill();
  return static_cast<int>(rxLen - rxHead) - Sim::serialUncounted;
}

int HostSerial::read() {
  if (rxHead == rxLen)
    refill();
  if (rxHead == rxLen)
    return -1;
  if (Sim::serialByteNs) Sim::advanceNs(Sim::serialByteNs);
  return rxBuf[rxHead++];
}

// Outgoing bytes pass through a TX_CAPACITY buffer, like the USB device's
// transmit buffers: availableForWrite() reports its free space, so a frame
// the firmware has room for is always written whole.
void HostSerial::pump() {
  if (!Sim::serialTxOpen) return;
  while (txLen > 0) {
    const ssize_t n = ::write(Sim::serialFd, txBuf, txLen);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return;
    txLen -= static_cast<size_t>(n);
    std::memmove(txBuf, txBuf + n, txLen);
  }
}

int HostSerial::availableForWrite() {
  if (!Sim::serialTxOpen) return 0;
  pump();
  return static_cast<int>(TX_CAPACITY - txLen);
}

size_t HostSerial::write(const uint8_t *data, size_t len) {
  pump();
  const size_t accepted = std::min(len, TX_CAPACITY - txLen);
  std::memcpy(txBuf + txLen, data, accepted);
  txLen += accepted;
  pump();
  return accepted;
}

bool HostSerial::dtr() { return Sim::serialDtr; }
uint32_t HostSerial::baud() { return Sim::serialBaud; }

// --- Fast-GPIO port model + MEMS bus decoder --------------------------------------

namespace {

// Teensy 4.0 pin -> fast-GPIO port/bit (teensy4/core_pins.h CORE_PINn_BIT,
// GPIO6/7/9 after the startup GPR26..29 remap). Pins past 23 are unmapped
// (mask 0): register writes never reach them.
struct PortBit {
  uint8_t port;
  uint8_t bit;
};
constexpr PortBit PORT_MAP[] = {
    {6, 3},  {6, 2},  {9, 4},  {9, 5},  {9, 6},  {9, 8},  {7, 10}, {7, 17},
    {7, 16}, {7, 11}, {7, 0},  {7, 2},  {7, 1},  {7, 3},  {6, 18}, {6, 19},
    {6, 23}, {6, 22}, {6, 17}, {6, 16}, {6, 26}, {6, 27}, {6, 24}, {6, 25},
};
constexpr unsigned MAPPED_PINS = sizeof(PORT_MAP) / sizeof(PORT_MAP[0]);
constexpr unsigned PORTS = 10;

HostGpioReg *gpioReg(unsigned pin, HostGpioReg::Op op) {
  static HostGpioReg regs[PORTS][3];
  static const bool ready = [] {
    for (unsigned p = 0; p < PORTS; p++)
      for (unsigned o = 0; o < 3; o++)
        regs[p][o] = {static_cast<uint8_t>(p), static_cast<HostGpioReg::Op>(o)};
    return true;
  }();
  (void)ready;
  // Unmapped pins land on port 0, which no mapped pin uses: a write is a no-op.
  const uint8_t port = pin < MAPPED_PINS ? PORT_MAP[pin].port : 0;
  return &regs[port][op];
}

// One decoded AD5664R bus (Board::dac[lane]): SYNC low opens a frame, every
// SCLK FALLING edge shifts MOSI in (the DAC's sampling edge), SYNC high
// closes it. A frame that is not exactly 24 bits, or MOSI changing ON a
// falling edge (a setup/hold violation), is reported as a `dac-error` line
// and never becomes a DAC word.
struct DacLane {
  bool selected = false;
  bool pending = false; // a closed 24-bit frame waiting for the pair flush
  bool setupViolation = false;
  unsigned bits = 0;
  uint32_t shift = 0;
  uint32_t word = 0;
};
DacLane dacLanes[2];

struct LaneLevels {
  uint8_t cs, sclk, mosi;
};

LaneLevels laneLevels(unsigned lane) {
  const auto &bus = Board::dac[lane];
  return {pins[bus.cs.number].level, pins[bus.sclk.number].level,
          pins[bus.mosi.number].level};
}

void emitDacWord(uint8_t csMask, uint32_t word) {
  const uint8_t bytes[3] = {static_cast<uint8_t>(word >> 16),
                            static_cast<uint8_t>(word >> 8),
                            static_cast<uint8_t>(word)};
  Sim::Untracked untracked;
  if (Sim::onDacWord) Sim::onDacWord(csMask, bytes, sizeof(bytes));
}

// One register store's effect on both lanes. Within a store the order is:
// SYNC fall, SCLK fall (samples the PRE-store MOSI), SYNC rise.
void decodeDacStore(const LaneLevels (&before)[2]) {
  static const char LANE[] = {'L', 'R'};
  for (unsigned i = 0; i < 2; i++) {
    const LaneLevels now = laneLevels(i);
    DacLane &d = dacLanes[i];
    if (before[i].cs == HIGH && now.cs == LOW) {
      d.selected = true;
      d.setupViolation = false;
      d.bits = 0;
      d.shift = 0;
    }
    if (d.selected && before[i].sclk == HIGH && now.sclk == LOW) {
      if (before[i].mosi != now.mosi)
        d.setupViolation = true;
      d.shift = (d.shift << 1) | (before[i].mosi ? 1u : 0u);
      d.bits++;
    }
    if (d.selected && before[i].cs == LOW && now.cs == HIGH) {
      d.selected = false;
      if (d.bits == 24 && !d.setupViolation) {
        d.pending = true;
        d.word = d.shift & 0xFFFFFFu;
      } else {
        Sim::emit("dac-error cs=%c bits=%u setup=%s", LANE[i], d.bits,
                  d.setupViolation ? "violated" : "ok");
      }
    }
  }
  // Pair flush once both lanes are idle: the bit-bang closes both frames on
  // the same lockstep edge (left store, then right store), so a frame that
  // went out on both buses is emitted once — `cs=LR` when the words match,
  // `cs=L` then `cs=R` when they differ; a single-lane frame as itself.
  DacLane &l = dacLanes[0], &r = dacLanes[1];
  if (l.selected || r.selected || !(l.pending || r.pending))
    return;
  if (l.pending && r.pending && l.word == r.word) {
    emitDacWord(3, l.word);
  } else {
    if (l.pending)
      emitDacWord(1, l.word);
    if (r.pending)
      emitDacWord(2, r.word);
  }
  l.pending = r.pending = false;
}

bool isDacPin(unsigned pin) {
  for (const auto &bus : Board::dac)
    if (pin == bus.cs.number || pin == bus.sclk.number ||
        pin == bus.mosi.number)
      return true;
  return false;
}

} // namespace

HostGpioReg *portSetRegister(unsigned pin) {
  return gpioReg(pin, HostGpioReg::SET);
}
HostGpioReg *portClearRegister(unsigned pin) {
  return gpioReg(pin, HostGpioReg::CLEAR);
}
HostGpioReg *portToggleRegister(unsigned pin) {
  return gpioReg(pin, HostGpioReg::TOGGLE);
}
uint32_t digitalPinToBitMask(unsigned pin) {
  return pin < MAPPED_PINS ? (1u << PORT_MAP[pin].bit) : 0u;
}

void HostGpioReg::operator=(uint32_t mask) {
  const LaneLevels before[2] = {laneLevels(0), laneLevels(1)};
  bool touchedDac = false;
  for (unsigned pin = 0; pin < MAPPED_PINS; pin++) {
    if (PORT_MAP[pin].port != port || !(mask & (1u << PORT_MAP[pin].bit)))
      continue;
    const uint8_t old = pins[pin].level;
    const uint8_t val =
        op == SET ? HIGH : op == CLEAR ? LOW : (old == HIGH ? LOW : HIGH);
    if (val == old)
      continue;
    pins[pin].level = val;
    touchedDac |= isDacPin(pin);
    pinChanged(pin, val); // same observability as digitalWrite()
  }
  if (touchedDac)
    decodeDacStore(before);
}

// The CPU runs F_CPU cycles per second of simulated time; each read of the
// cycle counter costs a few of them.
uint32_t hostCycleCount() {
  constexpr uint64_t CYCLES_PER_READ = 4;
  static uint32_t cycles = 0;
  cycles += CYCLES_PER_READ;
  cycleRemainder += CYCLES_PER_READ * 1'000'000'000ull;
  const uint64_t ns = cycleRemainder / F_CPU;
  cycleRemainder %= F_CPU;
  if (ns) Sim::advanceNs(ns);
  return cycles;
}

// --- Control-plane emit -------------------------------------------------------------

void Sim::emit(const char *fmt, ...) {
  va_list args;
  va_start(args, fmt);
  std::vprintf(fmt, args);
  va_end(args);
  std::putchar('\n');
  std::fflush(stdout);
}
