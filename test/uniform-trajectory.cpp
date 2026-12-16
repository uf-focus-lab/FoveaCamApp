#include "../firmware/include/PeriodicDeadline.h"
#include "../firmware/include/UniformTrajectory.h"
#include <cassert>
#include <cmath>
#include <iostream>

int main() {
  using namespace UniformTrajectory;
  // Odd/non-divisible periods, one sample, maximum capacity, and full uint32 P.
  for (uint32_t period : {1u, 7u, 101u, 100003u, 0xffffffffu}) {
    for (uint16_t count : {1, 2, 3, 7, 128, 2048}) {
      if (count > period)
        continue;
      Grid grid(period, count);
      assert(grid.offset(0) == 0 && grid.offset(count) == period);
      for (uint16_t i = 0; i < count; ++i) {
        const uint32_t start = grid.offset(i), end = grid.offset(i + 1);
        assert(end > start);
        for (uint32_t phase : {start, end - 1, start + (end - start) / 2}) {
          const auto s = segment(grid, phase);
          assert(s.a == i && s.b == (i + 1 == count ? 0 : i + 1));
          MirrorPosition a{{0, 65535, 15000, 32000}},
              b{{65535, 0, 32000, 15000}};
          const auto value = interpolate(a, b, s.fraction);
          for (unsigned c = 0; c < 4; ++c) {
            const double exact = a.ch[c] + (int(b.ch[c]) - a.ch[c]) *
                                               double(phase - start) /
                                               (end - start);
            assert(std::abs(value.ch[c] - exact) <= 0.50002);
          }
        }
      }
    }
  }
  // Absolute grid deadlines, independent epochs, long gaps and retuned grids.
  using namespace PeriodicDeadline;
  const Grid left(100003, 128), right(150007, 127);
  const uint64_t epoch = 9876543210123ULL;
  auto armed = window(left, epoch, epoch - 1);
  assert(!armed.hasDue && armed.next.at == epoch);
  for (uint64_t cycle : {0ULL, 1ULL, 1000000ULL}) {
    for (uint16_t j = 0; j < left.count; ++j) {
      const Point expected = point(left, epoch, cycle, j);
      const auto at = window(left, epoch, expected.at);
      assert(at.hasDue && at.due.at == expected.at && at.due.index == j &&
             at.due.cycle == cycle);
      assert(at.next.at > expected.at);
      const auto before = window(left, epoch, at.next.at - 1);
      assert(before.due.at == expected.at && before.next.at == at.next.at);
    }
  }
  auto previous = window(left, epoch, epoch).due;
  auto delayed =
      window(left, epoch, epoch + 10 * left.period + left.offset(45));
  assert(delayed.due.cycle == 10 && delayed.due.index == 45);
  assert(skipped(left, previous, delayed.due) == 10 * 128 + 44);
  assert(window(right, epoch + 91, epoch + 10 * left.period).due.at <=
         epoch + 10 * left.period);
  // Same-epoch retune changes the grid but never advances epoch by now+delay.
  const Grid retuned(100003, 2048);
  assert(window(retuned, epoch, delayed.due.at).next.at ==
         epoch + 10 * retuned.period +
             retuned.offset(window(retuned, epoch, delayed.due.at).next.index));
  // The MCU micros() source wraps at 32 bits while its accumulated time is
  // wide.
  const uint64_t wrapEpoch = (1ULL << 32) - 100;
  const auto crossed =
      window(left, wrapEpoch, (1ULL << 32) + left.period * 3ULL);
  assert(crossed.due.cycle == 3 && crossed.next.at > (1ULL << 32));
  std::cout << "absolute periodic deadline windows/skipping: OK\n";
  std::cout << "uniform trajectory grid/interpolation: OK\n";
}
