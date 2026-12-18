// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#ifndef FOVEA_HOST_SIM
#include <Arduino.h>

#include "Platform.h"

// i.MX RT1062. The reset cause is SRC_SRSR, the retained word SNVS_LPGPR3
// (SNVS low-power domain, kept across every reset while powered), the
// watchdog WDOG1, the cycle counter DWT_CYCCNT (started by the core).
namespace Platform {

namespace {
// The core's fault handler writes this to SRC_GPR5 before it restarts.
constexpr uint32_t CORE_FAULT_MARK = 0x0BAD00F1;
uint8_t cause = 0;
bool sampled = false;
} // namespace

uint8_t resetCause() {
  if (sampled) return cause;
  sampled = true;
  const uint32_t srsr = SRC_SRSR;
  CCM_CCGR3 |= CCM_CCGR3_WDOG1(CCM_CCGR_ON);
  if ((srsr & SRC_SRSR_WDOG_RST_B) && (WDOG1_WRSR & WDOG_WRSR_TOUT))
    cause |= WATCHDOG;
  if (srsr & SRC_SRSR_LOCKUP_SYSRESETREQ)
    cause |= SRC_GPR5 == CORE_FAULT_MARK ? FAULT : SOFTWARE;
  if (!cause) cause = POWER;
  SRC_SRSR = srsr;
  SRC_GPR5 = 0;
  return cause;
}

uint32_t retained() { return SNVS_LPGPR3; }

void retain(uint32_t value) { SNVS_LPGPR3 = value; }

void watchdogStart(uint32_t timeout_ms) {
  uint32_t halfSeconds = (timeout_ms + 499) / 500;
  if (halfSeconds < 1) halfSeconds = 1;
  if (halfSeconds > 256) halfSeconds = 256;
  CCM_CCGR3 |= CCM_CCGR3_WDOG1(CCM_CCGR_ON);
  WDOG1_WMCR = 0;
  WDOG1_WCR = WDOG_WCR_WT(halfSeconds - 1) | WDOG_WCR_WDBG | WDOG_WCR_SRS |
              WDOG_WCR_WDA | WDOG_WCR_WDE;
  watchdogFeed();
}

void watchdogFeed() {
  WDOG1_WSR = 0x5555;
  WDOG1_WSR = 0xAAAA;
}

uint32_t cycles() { return ARM_DWT_CYCCNT; }

uint32_t cyclesPerUs() { return F_CPU_ACTUAL / 1'000'000; }

void restart() {
  asm volatile("dsb" ::: "memory");
  SCB_AIRCR = 0x05FA0004;
  while (true) {
  }
}

} // namespace Platform
#endif
