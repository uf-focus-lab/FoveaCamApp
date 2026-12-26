// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#ifndef FOVEA_HOST_SIM
#include <Arduino.h>

#include "Irq.h"
#include "Platform.h"

// i.MX RT1062. Reset status: SRC_SRSR (write 1 to clear, kept across every
// reset but power-on), SRC_GPR5, WDOG1_WRSR. Retained block: the 32 bytes
// below the core's crash report at the top of OCRAM, which startup neither
// copies nor clears. Watchdog: WDOG1 with its timeout warning interrupt.
// Clock: the DWT cycle counter. Alarm: GPT2 compare 1, free running.
namespace Platform {

namespace {

volatile uint32_t *const RETAINED = reinterpret_cast<uint32_t *>(0x2027FF60);

constexpr uint16_t WICR_WIE = 1u << 15;
constexpr uint16_t WICR_WTIS = 1u << 14;

ResetWords words{};
bool sampled = false;

void (*alarmCallback)() = nullptr;
uint32_t countsPerUs = 0;

void (*faultHandler)(const Frame &) = nullptr;
void (*warningHandler)(const Frame &) = nullptr;

uint32_t clockLast = 0, clockRest = 0;
uint64_t clockUs = 0;

void alarmInterrupt() {
  GPT2_IR = 0;
  GPT2_SR = GPT_SR_OF1;
  asm volatile("dsb" ::: "memory");
  if (alarmCallback) alarmCallback();
}

void spinUs(uint32_t us) {
  const uint32_t start = ARM_DWT_CYCCNT, span = us * cyclesPerUs();
  while (ARM_DWT_CYCCNT - start < span) {
  }
}

} // namespace

ResetWords resetWords() {
  if (sampled) return words;
  sampled = true;
  CCM_CCGR3 |= CCM_CCGR3_WDOG1(CCM_CCGR_ON);
  words = {SRC_SRSR, SRC_GPR5, WDOG1_WRSR};
  SRC_SRSR = words.srsr;
  SRC_GPR5 = 0;
  return words;
}

void readRetained(uint32_t (&out)[RETAINED_WORDS]) {
  arm_dcache_delete(const_cast<uint32_t *>(RETAINED), RETAINED_WORDS * 4);
  for (unsigned i = 0; i < RETAINED_WORDS; i++) out[i] = RETAINED[i];
}

bool writeRetained(const uint32_t (&in)[RETAINED_WORDS]) {
  for (unsigned i = 0; i < RETAINED_WORDS; i++) RETAINED[i] = in[i];
  arm_dcache_flush_delete(const_cast<uint32_t *>(RETAINED), RETAINED_WORDS * 4);
  asm volatile("dsb" ::: "memory");
  bool kept = true;
  for (unsigned i = 0; i < RETAINED_WORDS; i++) kept &= RETAINED[i] == in[i];
  return kept;
}

extern "C" void platformTrap(const uint32_t *stacked, uint32_t warning) {
  const Frame frame{stacked[6], stacked[5], stacked[7], SCB_CFSR};
  (warning ? warningHandler : faultHandler)(frame);
}

// Exception entry: the stacked frame of the interrupted context, then
// platformTrap(frame, warning).
__attribute__((naked)) void faultEntry() {
  asm volatile("tst lr, #4\n\t"
               "ite eq\n\t"
               "mrseq r0, msp\n\t"
               "mrsne r0, psp\n\t"
               "movs r1, #0\n\t"
               "ldr r2, =platformTrap\n\t"
               "bx r2\n\t"
               ".ltorg");
}

__attribute__((naked)) void warningEntry() {
  asm volatile("tst lr, #4\n\t"
               "ite eq\n\t"
               "mrseq r0, msp\n\t"
               "mrsne r0, psp\n\t"
               "movs r1, #1\n\t"
               "ldr r2, =platformTrap\n\t"
               "bx r2\n\t"
               ".ltorg");
}

// The core's receive interrupt and its reader share a byte count. The reader
// masks the interrupt without a barrier, so one may still run inside it; its
// packet is then missing from the count. The core unmasks on return.
int readSerial() {
  NVIC_DISABLE_IRQ(IRQ_USB1);
  asm volatile("dsb\n\tisb" ::: "memory");
  return Serial.read();
}

// The core's flush timer shares the transmit buffer's position with its writer.
// The compiled writer reads that position before it holds the timer off: a
// flush in between sends the write into the buffer already gone and the old
// bytes of the next one to the host.
void writeSerial(const uint8_t *data, size_t size) {
  NVIC_DISABLE_IRQ(IRQ_USB1);
  asm volatile("dsb\n\tisb" ::: "memory");
  Serial.write(data, size);
  NVIC_ENABLE_IRQ(IRQ_USB1);
}

void watchdogStart(uint32_t timeout_ms, void (*warning)(const Frame &)) {
  uint32_t halfSeconds = (timeout_ms + 499) / 500;
  if (halfSeconds < 2) halfSeconds = 2;
  if (halfSeconds > 256) halfSeconds = 256;
  CCM_CCGR3 |= CCM_CCGR3_WDOG1(CCM_CCGR_ON);
  warningHandler = warning;
  attachInterruptVector(IRQ_WDOG1, warningEntry);
  NVIC_SET_PRIORITY(IRQ_WDOG1, 0);
  NVIC_ENABLE_IRQ(IRQ_WDOG1);
  WDOG1_WMCR = 0;
  WDOG1_WICR = WICR_WIE | WICR_WTIS | (WATCHDOG_WARNING_MS / 500);
  WDOG1_WCR = WDOG_WCR_WT(halfSeconds - 1) | WDOG_WCR_WDBG | WDOG_WCR_SRS |
              WDOG_WCR_WDA | WDOG_WCR_WDE;
  watchdogFeed();
}

void watchdogFeed() {
  WDOG1_WSR = 0x5555;
  WDOG1_WSR = 0xAAAA;
}

extern "C" void unused_interrupt_vector(void);

void onFault(void (*handler)(const Frame &)) {
  faultHandler = handler;
  for (unsigned i = 2; i < NVIC_NUM_INTERRUPTS + 16; i++)
    if (_VectorsRam[i] == unused_interrupt_vector) _VectorsRam[i] = faultEntry;
  asm volatile("dsb" ::: "memory");
}

void restart() {
  asm volatile("dsb" ::: "memory");
  SCB_AIRCR = 0x05FA0004;
  while (true) {
  }
}

uint64_t microseconds() {
  const uint32_t now = ARM_DWT_CYCCNT;
  const uint32_t elapsed = clockRest + (now - clockLast);
  clockLast = now;
  const uint32_t whole = elapsed / cyclesPerUs();
  clockRest = elapsed - whole * cyclesPerUs();
  clockUs += whole;
  return clockUs;
}

uint32_t alarmStart(void (*callback)(), uint8_t priority) {
  alarmCallback = callback;
  CCM_CCGR0 |= CCM_CCGR0_GPT2_BUS(CCM_CCGR_ON) |
               CCM_CCGR0_GPT2_SERIAL(CCM_CCGR_ON);
  GPT2_CR = 0;
  GPT2_PR = 0;
  GPT2_IR = 0;
  GPT2_SR = 0x3F;
  GPT2_CR = GPT_CR_CLKSRC(1) | GPT_CR_FRR | GPT_CR_ENMOD | GPT_CR_EN;
  const uint32_t from = GPT2_CNT;
  spinUs(100);
  countsPerUs = (GPT2_CNT - from + 50) / 100;
  attachInterruptVector(IRQ_GPT2, alarmInterrupt);
  NVIC_SET_PRIORITY(IRQ_GPT2, priority);
  NVIC_ENABLE_IRQ(IRQ_GPT2);
  return countsPerUs;
}

void alarmAt(uint64_t at_us, uint64_t now_us) {
  constexpr uint64_t FAR_US = 10'000;
  if (countsPerUs == 0) return;
  Irq::Guard masked;
  GPT2_IR = 0;
  GPT2_SR = GPT_SR_OF1;
  NVIC_CLEAR_PENDING(IRQ_GPT2);
  if (at_us <= now_us + 1) {
    NVIC_SET_PENDING(IRQ_GPT2);
  } else {
    const uint64_t ahead = at_us - now_us - 1;
    const uint32_t target =
        GPT2_CNT + uint32_t((ahead < FAR_US ? ahead : FAR_US) * countsPerUs);
    GPT2_OCR1 = target;
    GPT2_IR = GPT_IR_OF1IE;
    if (int32_t(GPT2_CNT - target) >= 0 && !(GPT2_SR & GPT_SR_OF1))
      NVIC_SET_PENDING(IRQ_GPT2);
  }
}

void alarmCancel() {
  GPT2_IR = 0;
  GPT2_SR = GPT_SR_OF1;
  NVIC_CLEAR_PENDING(IRQ_GPT2);
}

uint32_t cycles() { return ARM_DWT_CYCCNT; }

uint32_t cyclesPerUs() { return F_CPU_ACTUAL / 1'000'000; }

} // namespace Platform
#endif
