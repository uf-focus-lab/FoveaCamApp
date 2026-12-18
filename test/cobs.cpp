// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <COBS/RX.h>
#include <COBS/TX.h>
#include <cstdio>
#include <cstdlib>
#include <vector>

COBS::RX rx;
COBS::TX tx;

void report(const char *msg, const uint8_t *data, size_t len) {
  printf("%s: (%zu bytes)", msg, len);
  for (size_t i = 0; i < len; i++)
    printf("%02X ", data[i]);
  printf("\n");
}

std::vector<uint8_t> generate() {
  // Randomly generate some data
  size_t len = rand() % 253 + 1;
  std::vector<uint8_t> data(len);
  for (size_t i = 0; i < len; i++)
    data[i] = rand() % 256;
  return data;
}

void test(std::vector<uint8_t> data) {
  // Encode
  auto ret = tx.encode(data);
  if (!ret) {
    report("TX::encode failed", data.data(), data.size());
    exit(1);
  }
  // Decode
  ret = false;
  for (size_t i = 0; i < tx.size(); i++) {
    if (ret) {
      report("RX::recv: Terminate too early", tx.data(), tx.size());
      exit(1);
    }
    ret = rx.recv(tx.data()[i]);
  }
  if (!ret) {
    report("RX::recv: Did not terminate", tx.data(), tx.size());
    exit(1);
  }
  // Check data
  std::vector<uint8_t> decoded(rx.data(), rx.data() + rx.len());
  if (decoded.size() != data.size()) {
    report("RX::recv: Size mismatch src = ", tx.data(), tx.size());
    report("RX::recv: Size mismatch dst = ", decoded.data(), decoded.size());
    exit(1);
  }
  for (size_t i = 0; i < data.size(); i++) {
    if (decoded[i] != data[i]) {
      report("RX::recv: Data mismatch src = ", tx.data(), tx.size());
      report("RX::recv: Data mismatch dst = ", decoded.data(), decoded.size());
      exit(1);
    }
  }
}

// Feeds `bytes`; returns the frames that completed.
std::vector<std::vector<uint8_t>> feed(const std::vector<uint8_t> &bytes) {
  std::vector<std::vector<uint8_t>> frames;
  for (uint8_t b : bytes)
    if (rx.recv(b)) frames.emplace_back(rx.data(), rx.data() + rx.len());
  return frames;
}

void malformed() {
  tx.encode(std::vector<uint8_t>{1, 2, 3});
  const std::vector<uint8_t> good(tx.data(), tx.data() + tx.size());
  // A zero inside a code block ends the frame; it is discarded.
  const uint32_t before = rx.discarded();
  auto frames = feed({5, 9, 9, 0});
  if (!frames.empty() || rx.discarded() != before + 1) {
    std::puts("zero inside a block was not discarded");
    exit(1);
  }
  frames = feed(good);
  if (frames.size() != 1 || frames[0] != std::vector<uint8_t>{1, 2, 3}) {
    std::puts("no recovery after a malformed frame");
    exit(1);
  }
  // Oversized: 600 nonzero bytes decode past the buffer; discarded whole.
  std::vector<uint8_t> big;
  for (int i = 0; i < 600; i++) big.push_back(i % 254 == 0 ? 0xFF : 7);
  big.push_back(0);
  frames = feed(big);
  if (!frames.empty()) {
    std::puts("oversized frame delivered");
    exit(1);
  }
  frames = feed(good);
  if (frames.size() != 1) {
    std::puts("no recovery after an oversized frame");
    exit(1);
  }
  // Idle delimiters are not frames.
  if (!feed({0, 0, 0}).empty()) {
    std::puts("empty frame delivered");
    exit(1);
  }
}

int main() {
  malformed();
  for (int i = 0; i < 1000; i++) {
    auto data = generate();
    try {
      test(data);
    } catch (const std::exception &e) {
      report(e.what(), data.data(), data.size());
      exit(1);
    }
  }
  printf("All tests passed\n");
  return 0;
}
