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
// reset but power-on), SRC_GPR5, WDOG1_WRSR. Retained copies: SNVS_LPGPR0..3
// (SNVS low-power domain) and the 16 bytes below the core's crash report at
// the top of OCRAM, which startup neither copies nor clears. Watchdog: WDOG1
// with its timeout warning interrupt. Alarm: GPT2 compare 1, free running.
namespace Platform {

namespace {

volatile uint32_t *const RAM_COPY = reinterpret_cast<uint32_t *>(0x2027FF70);
volatile uint32_t *const SNVS_COPY = &SNVS_LPGPR0;
// The SNVS low-power domain takes a few 32 kHz cycles to accept a write.
constexpr uint32_t SNVS_SETTLE_US = 200;

constexpr uint16_t WICR_WIE = 1u << 15;
constexpr uint16_t WICR_WTIS = 1u << 14;

ResetWords words{};
bool sampled = false;

void (*alarmCallback)() = nullptr;
uint32_t countsPerUs = 0;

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

void readRetained(uint8_t copy, uint32_t (&out)[RETAINED_WORDS]) {
  volatile uint32_t *source = copy == SNVS ? SNVS_COPY : RAM_COPY;
  if (copy == RAM)
    arm_dcache_delete(const_cast<uint32_t *>(RAM_COPY), RETAINED_WORDS * 4);
  for (unsigned i = 0; i < RETAINED_WORDS; i++) out[i] = source[i];
}

bool writeRetained(uint8_t copy, const uint32_t (&in)[RETAINED_WORDS]) {
  volatile uint32_t *target = copy == SNVS ? SNVS_COPY : RAM_COPY;
  for (unsigned i = 0; i < RETAINED_WORDS; i++) target[i] = in[i];
  if (copy == RAM)
    arm_dcache_flush_delete(const_cast<uint32_t *>(RAM_COPY),
                            RETAINED_WORDS * 4);
  asm volatile("dsb" ::: "memory");
  for (uint32_t waited = 0;; waited++) {
    bool kept = true;
    for (unsigned i = 0; i < RETAINED_WORDS; i++) kept &= target[i] == in[i];
    if (kept) return true;
    if (copy == RAM || waited >= SNVS_SETTLE_US) return false;
    spinUs(1);
  }
}

void watchdogStart(uint32_t timeout_ms, void (*warning)()) {
  uint32_t halfSeconds = (timeout_ms + 499) / 500;
  if (halfSeconds < 2) halfSeconds = 2;
  if (halfSeconds > 256) halfSeconds = 256;
  CCM_CCGR3 |= CCM_CCGR3_WDOG1(CCM_CCGR_ON);
  attachInterruptVector(IRQ_WDOG1, warning);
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

void onFault(void (*handler)()) {
  for (unsigned i = 2; i < NVIC_NUM_INTERRUPTS + 16; i++)
    if (_VectorsRam[i] == unused_interrupt_vector) _VectorsRam[i] = handler;
  asm volatile("dsb" ::: "memory");
}

void restart() {
  asm volatile("dsb" ::: "memory");
  SCB_AIRCR = 0x05FA0004;
  while (true) {
  }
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
