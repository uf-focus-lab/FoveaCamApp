// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The core addon with its controller, clock and threads in a virtual world:
// the same modules, and `Testing.World` to rule it.
// spec: docs/spec/orchestration/virtual-core.md
#include "../virtual/world.h"
#include <napi.h>
#undef NODE_API_MODULE
#define NODE_API_MODULE(name, init)
#include "../../core/addon.cpp"

#include <algorithm>
#include <array>
#include <deque>
#include <optional>
#include <unistd.h>

#include <Protocol/Names.h>

#include "../../firmware/include/Motion.h"
#include "../fw-sim/sim.h"
#include "Serial.h"
#include "stepped-world.h"

namespace {
using Napi::CallbackInfo;
using Virtual::Fate;
using Virtual::MS;

// ---- what the wire and the DACs saw -------------------------------------------

enum Kind { Request, Reply, Push };
constexpr const char *KINDS[] = {"request", "reply", "push"};
constexpr std::pair<const char *, Protocol::Property> PROPERTIES[] = {
#define PROPERTY(Name, Value) {#Name, Protocol::Name},
    FOVEA_PROTOCOL_PROPERTIES(PROPERTY)
#undef PROPERTY
};
const char *nameOf(Protocol::Property p) {
  for (const auto &[name, property] : PROPERTIES)
    if (property == p)
      return name;
  return "NONE";
}

struct Seen {
  int64_t atNs;
  uint64_t atUs;
  Fate fate;
  Kind kind;
  Protocol::RawPacket packet;
};
std::deque<Seen> &seen = *new std::deque<Seen>;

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

std::optional<Protocol::RawPacket> packetIn(const std::vector<uint8_t> &frame) {
  COBS::RX rx;
  for (uint8_t b : frame)
    if (rx.recv(b))
      return Protocol::RawPacket(rx.data(), rx.len());
  return {};
}
Kind kindOf(bool toController, const Protocol::RawPacket &packet) {
  return toController ? Request : Protocol::method(packet.header().header) == Protocol::SYN ? Push : Reply;
}

// ---- the rules of the wire ----------------------------------------------------

struct Rule {
  uint32_t id;
  Kind kind;
  std::optional<Protocol::Property> property;
  Fate fate;
  double ms = 0, jitterMs = 0;
  Protocol::Status status = Protocol::Status::Slew;
  std::string reason;
  double times = 1;
  bool whileHeld = false;
  uint32_t hits = 0;
};
std::vector<Rule> &rules = *new std::vector<Rule>;
bool made = false;

Virtual::World &world() {
  static Virtual::World &w = *[] {
    auto *it = new Virtual::World;
    made = true;
    Sim::onDacWord = onDacWord;
    it->others = [it] { Stepped::settleDue(it->peekNs()); };
    it->told = [it](bool toController, const std::vector<uint8_t> &frame, Fate fate) {
      if (const auto packet = packetIn(frame))
        seen.push_back({it->peekNs(), Sim::nowUs(), fate, kindOf(toController, *packet), *packet});
    };
    it->relay = [it, seed = 1u](const Virtual::Frame &f) mutable {
      const Kind kind = f.toController ? Request : f.method == Protocol::SYN ? Push : Reply;
      for (Rule &r : rules) {
        if (r.kind != kind || (r.property && *r.property != f.property) || r.hits >= r.times || (r.whileHeld && !it->holding()))
          continue;
        r.hits++;
        seed = seed * 1103515245 + 12345;
        it->lateNs = int64_t((r.ms + r.jitterMs * double(seed >> 8) / (1 << 24)) * MS);
        it->refusal = r.status;
        it->refusalReason = r.reason;
        return r.fate;
      }
      return Fate::Pass;
    };
    return it;
  }();
  return w;
}

// ---- the verbs ----------------------------------------------------------------

double numberOf(const Napi::Object &o, const char *key, double otherwise) {
  const auto v = o.Get(key);
  return v.IsNumber() ? v.As<Napi::Number>().DoubleValue() : otherwise;
}
template <size_t N> int indexOf(const char *const (&names)[N], const Napi::Value &value) {
  const auto it = std::find(names, names + N, value.ToString().Utf8Value());
  if (it == names + N)
    throw Napi::TypeError::New(value.Env(), "the world has no " + value.ToString().Utf8Value());
  return int(it - names);
}

// The core's background tasks. They run between the world's passes, where they
// can wait: `work` when due, `done` when JavaScript's thread is free.
struct Task {
  int64_t atNs;
  std::function<void()> work, done;
};
std::deque<Task> tasks;
std::vector<std::function<void()>> doneTasks;
constexpr int64_t TASK_NS = 5 * MS;

// Everything but JavaScript goes on for a while.
Napi::Value burn(const CallbackInfo &info) {
  auto &w = world();
  w.wake();
  const int64_t end = w.peekNs() + int64_t(info[0].As<Napi::Number>().DoubleValue() * MS);
  while (!tasks.empty() && tasks.front().atNs <= end) {
    const Task task = std::move(tasks.front());
    tasks.pop_front();
    w.run(std::max<int64_t>(0, task.atNs - w.peekNs()));
    task.work();
    doneTasks.push_back(task.done);
  }
  w.run(std::max<int64_t>(0, end - w.peekNs()));
  w.others();
  return info.Env().Undefined();
}
// JavaScript's thread is free: what ended meanwhile is told.
Napi::Value turn(const CallbackInfo &info) {
  for (const auto &done : std::exchange(doneTasks, {}))
    done();
  return info.Env().Undefined();
}

Napi::Value camera(const CallbackInfo &info) {
  static constexpr const char *CAMERAS[] = {"C", "L", "R"};
  auto &s = world().strobes[indexOf(CAMERAS, info[0])];
  const auto o = info[1].As<Napi::Object>();
  if (const auto strobe = o.Get("strobe"); strobe.IsObject()) {
    const auto at = strobe.As<Napi::Object>();
    s.armed = true;
    s.riseUs = uint32_t(numberOf(at, "riseUs", 0));
    s.whileTriggered = !at.Get("fallUs").IsNumber();
    s.fallUs = uint32_t(numberOf(at, "fallUs", 0));
    s.jitterUs = uint32_t(numberOf(at, "jitterUs", 0));
  } else if (strobe.IsNull())
    s.armed = false;
  s.readoutUs = uint32_t(numberOf(o, "readoutUs", s.readoutUs));
  return info.Env().Undefined();
}

Napi::Value wire(const CallbackInfo &info) {
  static constexpr const char *FATES[] = {"drop", "corrupt", "hold", "refuse"};
  static constexpr Fate FATE[] = {Fate::Drop, Fate::Corrupt, Fate::Late, Fate::Refuse};
  static uint32_t next = 1;
  world();
  const auto o = info[0].As<Napi::Object>();
  Rule r{.id = next++, .kind = Kind(indexOf(KINDS, o.Get("frame"))), .fate = FATE[indexOf(FATES, o.Get("fate"))]};
  if (o.Get("property").IsString()) {
    const auto name = o.Get("property").ToString().Utf8Value();
    for (const auto &[known, property] : PROPERTIES)
      if (name == known)
        r.property = property;
    if (!r.property)
      throw Napi::TypeError::New(info.Env(), "the wire has no " + name);
  }
  if (r.fate == Fate::Refuse && r.kind != Request)
    throw Napi::TypeError::New(info.Env(), "only a request is refused");
  r.ms = numberOf(o, "ms", 0);
  r.jitterMs = numberOf(o, "jitterMs", 0);
  r.status = Protocol::Status(numberOf(o, "status", double(r.status)));
  r.reason = o.Get("reason").IsString() ? o.Get("reason").ToString().Utf8Value() : "refused by the test";
  r.times = numberOf(o, "times", 1);
  r.whileHeld = o.Get("whileHeld").ToBoolean();
  rules.push_back(r);
  return Napi::Number::New(info.Env(), r.id);
}
Rule *ruleOf(const CallbackInfo &info) {
  const auto it = std::find_if(rules.begin(), rules.end(), [id = info[0].As<Napi::Number>().Uint32Value()](const Rule &r) { return r.id == id; });
  return it == rules.end() ? nullptr : &*it;
}
Napi::Value wireHits(const CallbackInfo &info) { return Napi::Number::New(info.Env(), ruleOf(info)->hits); }
Napi::Value wireEnd(const CallbackInfo &info) {
  ruleOf(info)->times = 0;
  return info.Env().Undefined();
}

Napi::Value stall(const CallbackInfo &info) {
  static constexpr const char *WHO[] = {"host", "controller", "loop"};
  auto &w = world();
  const int64_t ns = int64_t(info[1].As<Napi::Number>().DoubleValue() * MS);
  switch (indexOf(WHO, info[0])) {
  case 0: w.stallHost(ns); break;
  case 1: w.stick(ns); break;
  case 2: w.stallLoop(ns); break;
  }
  return info.Env().Undefined();
}

Napi::Value skew(const CallbackInfo &info) {
  world().skew(info[0].As<Napi::Number>().DoubleValue());
  return info.Env().Undefined();
}

Napi::Value controller(const CallbackInfo &info) {
  const auto env = info.Env();
  const auto &w = world();
  auto out = Napi::Object::New(env);
  out.Set("nowUs", double(Sim::nowUs()));
  out.Set("enabled", Napi::Boolean::New(env, w.rail()));
  uint32_t underruns[2] = {0, 0};
  for (const Seen &s : seen) {
    Packet::Fault fault;
    if (s.kind == Push && Protocol::property(s.packet.header().header) == Protocol::FAULT && s.packet.payload(fault) &&
        fault.kind == uint8_t(Packet::FaultKind::Underrun) && fault.lane < 2)
      underruns[fault.lane] += fault.count;
  }
  auto lanes = Napi::Array::New(env, 2);
  for (uint8_t lane = 0; lane < 2; lane++) {
    const Packet::LaneStatus s = ::Motion::status(lane);
    auto o = Napi::Object::New(env);
    o.Set("playing", uint32_t(s.playing_seq));
    o.Set("tail", uint32_t(s.tail_seq));
    o.Set("queued", uint32_t(s.tail_seq - s.playing_seq));
    o.Set("braking", Napi::Boolean::New(env, s.flags & Packet::LANE_BRAKING));
    o.Set("underruns", underruns[lane]);
    lanes.Set(uint32_t(lane), o);
  }
  out.Set("lanes", lanes);
  return out;
}

Napi::Value controllerUs(const CallbackInfo &info) {
  bool lossless;
  return Napi::Number::New(info.Env(), world().controllerUs(info[0].As<Napi::BigInt>().Int64Value(&lossless)));
}

template <class T> std::optional<T> headOf(const Protocol::RawPacket &p) {
  if (p.dataSize() < sizeof(T))
    return {};
  T head;
  std::memcpy(static_cast<void *>(&head), p.data(), sizeof head);
  return head;
}
Napi::Value log(const CallbackInfo &info) {
  const auto env = info.Env();
  static constexpr const char *FATES[] = {"pass", "drop", "corrupt", "hold", "refuse"};
  const size_t from = info[0].IsNumber() ? info[0].As<Napi::Number>().Uint32Value() : 0;
  auto out = Napi::Array::New(env);
  for (size_t i = from; i < seen.size(); i++) {
    const Seen &s = seen[i];
    const auto header = s.packet.header();
    const auto method = Protocol::method(header.header);
    const auto property = Protocol::property(header.header);
    auto o = Napi::Object::New(env);
    const auto set = [&](const char *key, double value) { o.Set(key, value); };
    set("atMs", double(s.atNs) / MS);
    set("atUs", double(s.atUs));
    o.Set("frame", KINDS[s.kind]);
    o.Set("property", nameOf(property));
    o.Set("fate", FATES[int(s.fate)]);
    set("sequence", header.sequence);
    if (s.kind == Reply)
      set("status", method == Protocol::REJ && s.packet.dataSize() ? s.packet.data()[0] : 0);
    if (s.kind == Request && property == Protocol::SEGMENTS) {
      if (const auto h = headOf<Packet::SegmentsHeader>(s.packet))
        set("lane", h->lane), set("first", h->first_seq), set("count", h->count), set("tStart", double(h->t_start));
    } else if (s.kind == Request && property == Protocol::REPEAT) {
      if (const auto h = headOf<Packet::Repeat>(s.packet))
        set("lane", h->lane), set("first", h->first_seq), set("count", h->count), set("tStart", double(h->t_start)), set("back", h->back);
    } else if (s.kind == Request && property == Protocol::TRIGGERS) {
      if (const auto h = headOf<Packet::TriggersHeader>(s.packet))
        set("first", h->first_id), set("count", h->count);
    } else if (s.kind == Push && property == Protocol::EXPOSURE) {
      if (const auto h = headOf<Packet::Exposure>(s.packet))
        set("id", h->id), set("status", h->status);
    } else if (s.kind == Push && property == Protocol::FAULT) {
      if (const auto h = headOf<Packet::Fault>(s.packet))
        set("kind", h->kind), set("lane", h->lane), set("seq", h->seq), set("value", h->value), set("count", h->count);
    }
    out.Set(uint32_t(i - from), o);
  }
  return out;
}

// What a lane's DAC held at controller times, in d.
Napi::Value playedAt(const CallbackInfo &info) {
  const auto &w = played[info[0].As<Napi::Number>().Uint32Value() & 1];
  const auto t = info[1].As<Napi::Array>();
  auto out = Napi::Array::New(info.Env(), t.Length());
  for (uint32_t i = 0; i < t.Length(); i++) {
    const double us = t.Get(i).As<Napi::Number>().DoubleValue();
    const auto next = std::upper_bound(w.begin(), w.end(), us, [](double at, const Write &x) { return at < double(x.atUs); });
    const std::array<uint16_t, 4> v = next == w.begin() ? std::array<uint16_t, 4>{} : std::prev(next)->out;
    auto p = Napi::Object::New(info.Env());
    p.Set("x", (double(v[0]) - double(v[1])) / 2);
    p.Set("y", (double(v[2]) - double(v[3])) / 2);
    out.Set(i, p);
  }
  return out;
}

Napi::Value trace(const CallbackInfo &info) {
  std::string text = world().wire;
  for (int lane = 0; lane < 2; lane++)
    for (const auto &w : played[lane]) {
      char line[96];
      std::snprintf(line, sizeof line, "%c %llu %u %u %u %u\n", "LR"[lane], (unsigned long long)w.atUs, w.out[0], w.out[1], w.out[2], w.out[3]);
      text += line;
    }
  return Napi::String::New(info.Env(), text);
}

} // namespace

HostClock &HostClock::steady() { return world(); }
SerialDescriptor SerialOpen(const CallbackInfo &) noexcept { return ::dup(world().hostEnd()); }

namespace Stepped {
int64_t nowNs() { return made ? world().peekNs() : Virtual::BOOT_NS; }
bool pass() { return world().pass(); }
void background(std::function<void()> work, std::function<void()> done) {
  tasks.push_back({world().peekNs() + TASK_NS, std::move(work), std::move(done)});
}
}

static Napi::Object initVirtual(Napi::Env env, Napi::Object exports) {
  static bool entered = false;
  if (std::exchange(entered, true))
    throw Napi::Error::New(env, "the virtual core has one JavaScript environment");
  Stepped::enter();
  init(env, exports);
  auto o = Napi::Object::New(env);
  constexpr std::pair<const char *, Napi::Value (*)(const CallbackInfo &)> VERBS[] = {
      {"burn", burn}, {"turn", turn}, {"camera", camera}, {"wire", wire}, {"wireHits", wireHits}, {"wireEnd", wireEnd},
      {"stall", stall}, {"skew", skew}, {"controller", controller}, {"controllerUs", controllerUs},
      {"log", log}, {"played", playedAt}, {"trace", trace}};
  for (const auto &[name, verb] : VERBS)
    o.Set(name, Napi::Function::New(env, verb, name));
  exports.Get("Testing").As<Napi::Object>().Set("World", o);
  return exports;
}
NAPI_MODULE_INIT() { return Napi::RegisterModule(env, exports, initVirtual); }
