// The core addon with its controller, clock and threads in a virtual world:
// the same modules, and `World` to step it.
#include "../virtual/world.h"
#include <napi.h>
#undef NODE_API_MODULE
#define NODE_API_MODULE(name, init)
#include "../../core/addon.cpp"
#include <algorithm>
#include <array>
#include <sstream>
#include <unistd.h>

#include "../fw-sim/sim.h"
#include "Serial.h"
#include "stepped-world.h"

namespace {

struct Write {
  uint64_t atUs;
  std::array<uint16_t, 4> out;
};
std::vector<Write> played[2];

// AD5664R channels A, B, D, C carry x+, x-, y+, y-.
void onDacWord(uint8_t mask, const uint8_t *bytes, size_t) {
  static std::array<uint16_t, 4> input[2]{};
  static constexpr int CHANNEL[8] = {0, 1, 3, 2, -1, -1, -1, -1};
  const unsigned cmd = (bytes[0] >> 3) & 7, ch = bytes[0] & 7;
  const uint16_t value = uint16_t(bytes[1] << 8 | bytes[2]);
  for (int lane = 0; lane < 2; lane++) {
    if (!(mask & (1u << lane)))
      continue;
    if ((cmd == 0 || cmd == 2) && CHANNEL[ch] >= 0)
      input[lane][CHANNEL[ch]] = value;
    if (cmd == 3 && ch == 7)
      input[lane].fill(value);
    if (cmd == 2 || (cmd == 3 && ch == 7))
      played[lane].push_back({Sim::nowUs(), input[lane]});
  }
}

Virtual::World &world() {
  static Virtual::World &w = *[] {
    auto *made = new Virtual::World;
    Sim::onDacWord = onDacWord;
    made->others = [made] {
      Stepped::settle();
      while (Stepped::expireOne(made->peekNs()))
        Stepped::settle();
    };
    return made;
  }();
  return w;
}

} // namespace

HostClock &HostClock::steady() { return world(); }
SerialDescriptor SerialOpen(const Napi::CallbackInfo &) noexcept { return ::dup(world().hostEnd()); }

namespace Stepped {
int64_t hostNs() { return world().peekNs(); }
int64_t nowNs() { return hostNs(); }
void background(std::function<void()> job) { world().background(std::move(job)); }
}

static Napi::Object initVirtual(Napi::Env env, Napi::Object exports) {
  init(env, exports);
  auto o = Napi::Object::New(env);
  o.Set("step", Napi::Function::New(env, [](const Napi::CallbackInfo &info) {
    auto &w = world();
    w.others();
    w.wake();
    w.run(int64_t(info[0].As<Napi::Number>().DoubleValue() * 1e6));
  }));
  o.Set("nowMs", Napi::Function::New(env, [](const Napi::CallbackInfo &info) {
    return Napi::Number::New(info.Env(), double(world().peekNs()) / 1e6);
  }));
  o.Set("strobe", Napi::Function::New(env, [](const Napi::CallbackInfo &info) {
    const auto at = [&](size_t i) { return info[i].As<Napi::Number>().Uint32Value(); };
    auto &s = world().strobes[at(0)];
    s.armed = info.Length() > 1;
    if (s.armed)
      s.riseUs = at(1), s.fallUs = at(2), s.jitterUs = at(3);
  }));
  // The controller's clock, µs: now, or at a host time.
  o.Set("controllerUs", Napi::Function::New(env, [](const Napi::CallbackInfo &info) {
    return Napi::Number::New(info.Env(), double(Sim::nowUs()) + (info[0].As<Napi::Number>().DoubleValue() - double(world().peekNs()) / 1e6) * 1e3);
  }));
  // What a lane's DAC held at controller times, in counts from the bias.
  o.Set("played", Napi::Function::New(env, [](const Napi::CallbackInfo &info) {
    const auto &w = played[info[0].As<Napi::Number>().Uint32Value()];
    const auto t = info[1].As<Napi::Array>();
    auto out = Napi::Array::New(info.Env(), t.Length());
    for (uint32_t i = 0; i < t.Length(); i++) {
      const double us = t.Get(i).As<Napi::Number>().DoubleValue();
      auto next = std::upper_bound(w.begin(), w.end(), us, [](double at, const Write &x) { return at < double(x.atUs); });
      auto p = Napi::Object::New(info.Env());
      const std::array<uint16_t, 4> v = next == w.begin() ? std::array<uint16_t, 4>{} : std::prev(next)->out;
      p.Set("x", (double(v[0]) - double(v[1])) / 2);
      p.Set("y", (double(v[2]) - double(v[3])) / 2);
      out.Set(i, p);
    }
    return out;
  }));
  // The underruns the controller told of, by lane.
  o.Set("underruns", Napi::Function::New(env, [](const Napi::CallbackInfo &info) {
    uint32_t told[2] = {0, 0};
    COBS::RX rx;
    std::istringstream lines(world().wire);
    for (std::string line; std::getline(lines, line);) {
      const size_t at = line.find('<');
      if (at == std::string::npos)
        continue;
      for (size_t i = at + 2; i + 1 < line.size(); i += 2) {
        if (!rx.recv(uint8_t(std::stoi(line.substr(i, 2), nullptr, 16))))
          continue;
        const Protocol::RawPacket packet(rx.data(), rx.len());
        Packet::Fault fault;
        if (Protocol::property(packet.header().header) == Protocol::FAULT && packet.payload(fault) &&
            fault.kind == uint8_t(Packet::FaultKind::Underrun) && fault.lane < 2)
          told[fault.lane]++;
      }
    }
    auto out = Napi::Array::New(info.Env(), 2);
    out.Set(0u, told[0]);
    out.Set(1u, told[1]);
    return out;
  }));
  // The wire and the mirror, as text.
  o.Set("trace", Napi::Function::New(env, [](const Napi::CallbackInfo &info) {
    std::string text = world().wire;
    for (int lane = 0; lane < 2; lane++)
      for (const auto &w : played[lane]) {
        char line[96];
        std::snprintf(line, sizeof line, "%c %llu %u %u %u %u\n", "LR"[lane], (unsigned long long)w.atUs, w.out[0], w.out[1], w.out[2], w.out[3]);
        text += line;
      }
    return Napi::String::New(info.Env(), text);
  }));
  exports.Set("World", o);
  return exports;
}
NAPI_MODULE_INIT() { return Napi::RegisterModule(env, exports, initVirtual); }
