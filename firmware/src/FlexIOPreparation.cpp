// Standalone preparation/inspection sketch. No DAC pin mux, peripheral enable,
// DMA channel allocation/arming, trigger, rail or filter-clock operations.
#ifdef FOVEA_FLEXIO_PREPARATION
#include "Board.h"
#include "MEMS-SPI.h"
#include <Arduino.h>
#include <DMAChannel.h>
#include <FlexIO_t4.h>
#include <cstring>

namespace {
constexpr unsigned FRAMES = 4;
// Cache ownership is independent for each lane and transfer direction.
struct alignas(32) TxBuffer {
  uint32_t words[FRAMES];
  uint8_t packed[FRAMES][3];
  uint8_t padding[4];
};
struct alignas(32) RxBuffer {
  uint32_t words[FRAMES];
  uint8_t padding[16];
};
static_assert(sizeof(TxBuffer) == 32 && sizeof(RxBuffer) == 32,
              "whole independent M7 cache lines");
DMAMEM TxBuffer tx[2];
DMAMEM RxBuffer rx[2];
// DMASetting owns RAM TCDs, unlike DMAChannel it allocates/enables no channel.
DMASetting txDescriptors[2][FRAMES], rxDescriptors[2][FRAMES];

bool prepare(unsigned lane, FlexIOHandler *&handler) {
  using namespace MEMS::SPI;
  const auto &bus = Board::dac[lane];
  uint8_t mosi = 0xff, sck = 0xff, cs = 0xff;
  handler = FlexIOHandler::mapIOPinToFlexIOHandler(bus.mosi.number, mosi);
  if (!handler)
    return false;
  sck = handler->mapIOPinToFlexPin(bus.sclk.number);
  cs = handler->mapIOPinToFlexPin(bus.cs.number);
  if (sck == 0xff || cs == 0xff)
    return false;
  const uint8_t timer =
      handler->requestTimers(2); // serial + candidate SYNC/gap timer
  const uint8_t output = handler->requestShifter();
  const uint8_t txRequest = handler->shiftersDMAChannel(output);
  const uint8_t input =
      handler->requestShifter(txRequest); // independent completion/drain
  const uint8_t rxRequest = handler->shiftersDMAChannel(input);
  const bool valid = timer != 0xff && output != 0xff && input != 0xff &&
                     txRequest != 0xff && rxRequest != 0xff;
  Serial.printf("lane=%u FlexIO=%d pins CS=%u/D%u SCLK=%u/D%u MOSI=%u/D%u "
                "timers=%u,%u shifters=%u,%u requests=%u,%u valid=%u\n",
                lane, handler->FlexIOIndex() + 1, bus.cs.number, cs,
                bus.sclk.number, sck, bus.mosi.number, mosi, timer,
                uint8_t(timer + 1), output, input, txRequest, rxRequest,
                unsigned(valid));
  if (valid) {
    std::memset(&tx[lane], 0, sizeof(TxBuffer));
    std::memset(&rx[lane], 0, sizeof(RxBuffer));
    for (unsigned frame = 0; frame < FRAMES; ++frame) {
      const uint16_t value = 1000 + lane * 10000 + frame * 1000;
      const auto word = Word(frame == 3 ? CMD::APPLY_IREG : CMD::WRITE_IREG,
                             CH::ch[frame], value)
                            .frame();
      tx[lane].words[frame] = word;
      for (unsigned byte = 0; byte < 3; ++byte)
        tx[lane].packed[frame][byte] = word >> (16 - byte * 8);
      auto &out = txDescriptors[lane][frame];
      auto &in = rxDescriptors[lane][frame];
      std::memset(out.TCD, 0, sizeof(*out.TCD));
      std::memset(in.TCD, 0, sizeof(*in.TCD));
      out.sourceBuffer(&tx[lane].words[frame], sizeof(uint32_t));
      out.destination(handler->port().SHIFTBUFBBS[output]);
      out.disableOnCompletion();
      in.source(handler->port().SHIFTBUFBIS[input]);
      in.destinationBuffer(&rx[lane].words[frame], sizeof(uint32_t));
      in.disableOnCompletion();
      // No scatter/gather link: chaining all four would lose per-frame SYNC
      // gaps. A qualified timer/CS sequencer must launch/drain each frame.
      Serial.printf(
          " lane=%u frame=%u bytes=%02x%02x%02x src=%08lx dst=%08lx NBYTES=%lu "
          "CITER=%u BITER=%u CSR=%04x\n",
          lane, frame, tx[lane].packed[frame][0], tx[lane].packed[frame][1],
          tx[lane].packed[frame][2], (unsigned long)out.TCD->SADDR,
          (unsigned long)out.TCD->DADDR, (unsigned long)out.TCD->NBYTES,
          out.TCD->CITER, out.TCD->BITER, out.TCD->CSR);
    }
    // Concrete cache maintenance on complete, independently owned RAM2 lines.
    // CPU must invalidate RX only after DMA completion in a future transport.
    arm_dcache_flush(&tx[lane], sizeof(TxBuffer));
    arm_dcache_flush_delete(&rx[lane], sizeof(RxBuffer));
    Serial.printf(" lane=%u tx=%08lx rx=%08lx aligned=%u "
                  "proposed_TIMCMP_high=%u (24-bit)\n",
                  lane, (unsigned long)&tx[lane], (unsigned long)&rx[lane],
                  unsigned((uintptr_t(&tx[lane]) % 32) == 0 &&
                           (uintptr_t(&rx[lane]) % 32) == 0),
                  24 * 2 - 1);
  }
  if (timer != 0xff)
    handler->freeTimers(timer, 2);
  if (output != 0xff)
    handler->freeShifter(output);
  if (input != 0xff)
    handler->freeShifter(input);
  return valid;
}
} // namespace
void setup() {
  Serial.begin(115200);
  while (!Serial && millis() < 5000) {
  }
  Serial.println("FlexIO/DMA preparation only: RAM descriptors; no pins muxed, "
                 "no hardware transfer armed");
  FlexIOHandler *left = nullptr, *right = nullptr;
  const bool l = prepare(0, left), r = prepare(1, right);
  Serial.printf("independent controllers=%u resources valid=%u\n",
                unsigned(left && right && left != right), unsigned(l && r));
  Serial.printf(
      "Required: four separate SYNC-low 24-clock mode-1 frames, A/B/D then C "
      "APPLY; SCLK=%luHz default; minimum SYNC-high=%lu ns\n",
      (unsigned long)MEMS::SPI::SCLK_HZ,
      (unsigned long)MEMS::SPI::T_MIN_PHASE_NS);
  Serial.println("Unqualified: shared start/skew, timer-generated SYNC gaps, "
                 "final physical APPLY drain, abort/generation handling, pad "
                 "settings, capture load and cable signal integrity");
}
void loop() {}
#endif
