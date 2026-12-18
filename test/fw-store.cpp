// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The record store on the simulated flash medium, then STORE and BIND on the
// simulated firmware: commits, replacement and deletion; a power cut at every
// byte of an append and of a compaction; random corruption, truncation,
// wrong CRCs, unknown schemas and a full store; the STORE operations end to
// end; BIND match, mismatch, absence and reassignment; every grant reason.
#include <cstdio>
#include <random>
#include <vector>

#include "../firmware/include/Binding.h"
#include "../firmware/include/Store.h"
#include "../firmware/include/StoreMedium.h"
#include "fw-sim/bench.h"
#include "fw-sim/records.h"
#include "fw-sim/sim.h"

using namespace Bench;
using Calibration::Header;
using Calibration::Kind;
using Calibration::Subject;
using Packet::RecordStatus;
using namespace Records;

namespace {

constexpr size_t IMAGE = 2 * Sim::Medium::MAX_BANK;

Calibration::Camera camera(float fx) {
  return {1440, 1080, fx, fx, 720, 540, {0.1f, -0.2f, 0, 0, 0.01f}};
}

void wipe() {
  std::memset(Sim::Medium::image(), 0xFF, IMAGE);
  Sim::Medium::restore();
}

Outcome commit(const Bytes &r) {
  return Store::commit(r.data(), uint16_t(r.size()));
}

// Stored bytes of manifest entry `i`.
Bytes stored(uint8_t i) {
  Bytes out(Store::size(i));
  CHECK(!Store::read(i, 0, out.data(), uint8_t(0)));
  for (uint16_t at = 0; at < out.size();) {
    const uint8_t n = uint8_t(std::min<size_t>(200, out.size() - at));
    CHECK(!Store::read(i, at, out.data() + at, n));
    at += n;
  }
  return out;
}

int indexOf(const Bytes &r) {
  for (uint8_t i = 0; i < Store::count(); i++)
    if (Store::entry(i).status == uint8_t(RecordStatus::Ok) && stored(i) == r)
      return i;
  return -1;
}

// Every listed entry reads back in bounds; Ok entries pass their CRC.
void consistent() {
  CHECK(Store::count() <= Store::MANIFEST);
  for (uint8_t i = 0; i < Store::count(); i++) {
    const auto &e = Store::entry(i);
    CHECK(Store::size(i) <= L::STORE_RECORD_BYTES);
    if (e.status != uint8_t(RecordStatus::Ok)) continue;
    const Bytes b = stored(i);
    Header h;
    std::memcpy(&h, b.data(), sizeof h);
    CHECK(Calibration::valid(h, b.data() + sizeof h, b.size() - sizeof h));
  }
}

const Bytes mirrorL = record(Subject::L, 0x11, mirror(2000));
const Bytes mirrorR = record(Subject::R, 0x12, mirror(2100));
const Bytes cameraC = record(Subject::C, 0x13, camera(1800));
const Bytes cameraC2 = record(Subject::C, 0x14, camera(1900));
const Bytes bound = record(Subject::Rig, 0x15, binding(0x11, 0x12));

void basics() {
  wipe();
  Store::load(false);
  CHECK(Store::count() == 0 && Store::revision() == 0 && Store::digest() == 0);
  CHECK(!commit(mirrorL) && !commit(mirrorR) && !commit(cameraC));
  CHECK(Store::count() == 3 && Store::revision() == 3);
  const uint32_t digest = Store::digest();
  Store::load(false);
  CHECK(Store::count() == 3 && Store::revision() == 3 &&
        Store::digest() == digest);
  CHECK(indexOf(mirrorL) == 0 && indexOf(mirrorR) == 1 && indexOf(cameraC) == 2);
  CHECK(!commit(cameraC2));
  CHECK(Store::count() == 3 && indexOf(cameraC) < 0 && indexOf(cameraC2) == 2);
  Header h;
  Calibration::Mirror m;
  CHECK(Store::find(Subject::L, h, m) && m.x.resonance_hz.value == 2000);
  CHECK(!Store::find(Subject::C, h, m));
  uint8_t id[16];
  std::memset(id, 0x12, sizeof id);
  CHECK(!Store::remove(id) && Store::count() == 2 && indexOf(mirrorR) < 0);
  CHECK(Store::remove(id)->code == Status::Unknown);
  CHECK(Store::revision() == 5);
  CHECK(!Store::format() && Store::count() == 0 && Store::revision() == 6);
  Store::load(false);
  CHECK(Store::count() == 0 && Store::revision() == 6);
  // Corrupt records are refused at commit.
  Bytes bad = mirrorL;
  bad.back() ^= 1;
  CHECK(commit(bad)->code == Status::Storage);
  CHECK(commit(Bytes(mirrorL.begin(), mirrorL.end() - 1))->code ==
        Status::Storage);
  std::puts("commit, replace, delete, format, reload: OK");
}

// A power cut at every byte of `op` from `image`: afterwards every record of
// `kept` is intact and `added` is either whole or absent; once `op` completes,
// `added` is present (or, when empty, the store is).
template <typename Op>
unsigned cutEverywhere(const Bytes &image, const std::vector<Bytes> &kept,
                       const Bytes &added, Op op) {
  std::memcpy(Sim::Medium::image(), image.data(), IMAGE);
  Store::load(false);
  const uint64_t before = Sim::Medium::written();
  op();
  const uint64_t total = Sim::Medium::written() - before;
  for (uint64_t k = 0; k <= total; k++) {
    std::memcpy(Sim::Medium::image(), image.data(), IMAGE);
    Sim::Medium::restore();
    Store::load(false);
    Sim::Medium::cutAfter(int64_t(k));
    op();
    Sim::Medium::restore();
    Store::load(false);
    consistent();
    for (const Bytes &r : kept) CHECK(indexOf(r) >= 0);
    for (uint8_t i = 0; i < Store::count(); i++)
      CHECK(Store::entry(i).status == uint8_t(RecordStatus::Ok));
    if (k == total)
      CHECK(added.empty() ? Store::count() == 0 : indexOf(added) >= 0);
    // The store stays writable after the cut.
    CHECK(!commit(cameraC2) && indexOf(cameraC2) >= 0);
  }
  return unsigned(total);
}

void powerCuts() {
  wipe();
  Store::load(false);
  CHECK(!commit(mirrorL) && !commit(mirrorR) && !commit(bound));
  Bytes image(Sim::Medium::image(), Sim::Medium::image() + IMAGE);
  const unsigned append = cutEverywhere(image, {mirrorL, mirrorR, bound},
                                        cameraC, [] { commit(cameraC); });
  // A torn append leaves the log dirty: the next commit compacts first.
  std::memcpy(Sim::Medium::image(), image.data(), IMAGE);
  Store::load(false);
  Sim::Medium::cutAfter(20);
  commit(cameraC);
  Sim::Medium::restore();
  image.assign(Sim::Medium::image(), Sim::Medium::image() + IMAGE);
  const unsigned compaction = cutEverywhere(
      image, {mirrorL, mirrorR, bound}, cameraC, [] { commit(cameraC); });
  CHECK(compaction > Sim::Medium::MAX_BANK);
  const unsigned format = cutEverywhere(image, {}, {}, [] { Store::format(); });
  std::printf("power cut at every byte: append %u, compaction %u, format %u "
              "bytes: OK\n",
              append, compaction, format);
}

void corruption() {
  wipe();
  Store::load(false);
  CHECK(!commit(mirrorL) && !commit(mirrorR) && !commit(cameraC) &&
        !commit(bound));
  const Bytes image(Sim::Medium::image(), Sim::Medium::image() + IMAGE);
  std::mt19937 rng(7);
  for (int i = 0; i < 2000; i++) {
    std::memcpy(Sim::Medium::image(), image.data(), IMAGE);
    const int flips = 1 + int(rng() % 8);
    for (int f = 0; f < flips; f++)
      Sim::Medium::image()[rng() % 2048] ^= uint8_t(1u << (rng() % 8));
    Store::load(false);
    consistent();
    commit(cameraC2);
    Store::load(false);
    consistent();
  }
  for (int i = 0; i < 200; i++) {
    for (size_t b = 0; b < IMAGE; b++) Sim::Medium::image()[b] = uint8_t(rng());
    Store::load(false);
    consistent();
  }
  std::puts("random corruption and random images: OK");

  // Truncated mid-write at every offset: everything before it survives.
  for (uint32_t cut = 0; cut < 1024; cut++) {
    std::memcpy(Sim::Medium::image(), image.data(), IMAGE);
    std::memset(Sim::Medium::image() + cut, 0xFF, Sim::Medium::MAX_BANK - cut);
    Store::load(false);
    consistent();
    if (cut > 16 + 12 + mirrorL.size() + 12 + mirrorR.size())
      CHECK(indexOf(mirrorL) >= 0 && indexOf(mirrorR) >= 0);
  }
  std::puts("truncated image at every offset: OK");

  // A wrong record CRC under a good entry CRC, and a wrong entry CRC.
  std::memcpy(Sim::Medium::image(), image.data(), IMAGE);
  Store::load(false);
  const uint32_t at = 16 + 12 + uint32_t(mirrorL.size()) + 12 + 40;
  Sim::Medium::image()[at] ^= 0x40;
  Store::load(false);
  CHECK(Store::count() == 4 && indexOf(mirrorR) < 0);
  CHECK(Store::entry(1).status == uint8_t(RecordStatus::BadCrc));
  Header h;
  Calibration::Mirror m;
  CHECK(Store::find(Subject::L, h, m) && !Store::find(Subject::R, h, m));
  std::puts("wrong CRC listed as BadCrc and skipped: OK");

  // Unknown schemas are listed, kept and never used.
  wipe();
  Store::load(false);
  const auto m2 = mirror(2000);
  const Bytes future =
      record(uint16_t(Kind::Mirror), 9, Subject::L, 0x21, &m2, sizeof m2);
  const uint8_t blob[7] = {1, 2, 3, 4, 5, 6, 7};
  const Bytes alien = record(200, 1, Subject::Rig, 0x22, blob, sizeof blob);
  const Bytes wrongSize = record(uint16_t(Kind::Mirror), 1, Subject::R, 0x23,
                                 blob, sizeof blob);
  CHECK(!commit(future) && !commit(alien));
  CHECK(commit(wrongSize)->code == Status::Storage);
  CHECK(Store::count() == 2 &&
        Store::entry(0).status == uint8_t(RecordStatus::UnknownSchema) &&
        Store::entry(1).status == uint8_t(RecordStatus::UnknownSchema));
  CHECK(!Store::find(Subject::L, h, m));
  CHECK(!commit(mirrorL) && Store::count() == 2 && indexOf(mirrorL) == 1);
  std::puts("unknown schemas listed and ignored: OK");

  // Full: STORE_RECORDS live records, then the bank of the EEPROM backend.
  wipe();
  Store::load(false);
  for (uint8_t i = 0; i < L::STORE_RECORDS; i++) {
    const Bytes r = record(uint16_t(100 + i / 4), 1, Subject(i % 4), i, blob,
                           sizeof blob);
    CHECK(!commit(r));
  }
  CHECK(commit(record(99, 1, Subject::L, 0x30, blob, sizeof blob))->code ==
        Status::Full);
  CHECK(!commit(record(100, 1, Subject::L, 0x31, blob, sizeof blob)));
  CHECK(Store::count() == L::STORE_RECORDS);
  Sim::Medium::configure(1080 / 2);
  wipe();
  Store::load(false);
  Calibration::Steering steering{};
  const Bytes big = record(Subject::L, 0x40, steering);
  CHECK(!commit(big));
  CHECK(commit(record(Subject::R, 0x41, steering))->code == Status::Full);
  CHECK(Store::count() == 1 && indexOf(big) == 0);
  Sim::Medium::configure(Sim::Medium::MAX_BANK);
  std::puts("full store refused with Full: OK");
}

// ---- STORE and BIND on the firmware ----------------------------------------

RawPacket store(Protocol::Method method, const Bytes &payload) {
  return await(send(method, Protocol::STORE, payload.data(), payload.size()));
}

template <typename T> Bytes bytes(const T &v) {
  Bytes out(sizeof v);
  std::memcpy(out.data(), &v, sizeof v);
  return out;
}

Status put(const Bytes &r) {
  for (size_t at = 0; at < r.size(); at += L::STORE_CHUNK_BYTES) {
    const uint8_t n = uint8_t(std::min<size_t>(L::STORE_CHUNK_BYTES, r.size() - at));
    Bytes w = bytes(Packet::StoreWrite{uint8_t(Packet::StoreOp::Write),
                                       uint16_t(at), n});
    w.insert(w.end(), r.begin() + long(at), r.begin() + long(at + n));
    const auto reply = store(Protocol::SET, w);
    CHECK(status(reply) == Status::Ok && reply.dataSize() == 4);
  }
  const auto reply = store(Protocol::SET, bytes(Packet::StoreCommit{
                                              uint8_t(Packet::StoreOp::Commit),
                                              uint16_t(r.size())}));
  if (status(reply) == Status::Ok) {
    const auto ack = as<Packet::StoreAck>(reply);
    CHECK(ack.revision == state().store_revision);
    run(L::STORE_COMMIT_INTERVAL_US);
  }
  return status(reply);
}

struct Listing {
  Packet::StoreListReply head;
  std::vector<Packet::StoreEntry> entries;
};

Listing list() {
  Listing out{};
  uint8_t first = 0;
  do {
    const auto reply = store(Protocol::GET, bytes(Packet::StoreList{
                                                uint8_t(Packet::StoreOp::List),
                                                first}));
    CHECK(status(reply) == Status::Ok);
    std::memcpy(&out.head, reply.data(), sizeof out.head);
    CHECK(reply.dataSize() ==
          sizeof out.head + out.head.count * sizeof(Packet::StoreEntry));
    for (uint8_t i = 0; i < out.head.count; i++) {
      Packet::StoreEntry e;
      std::memcpy(&e, reply.data() + sizeof out.head + i * sizeof e, sizeof e);
      out.entries.push_back(e);
    }
    first = uint8_t(first + out.head.count);
  } while (first < out.head.total);
  return out;
}

Bytes fetch(uint32_t revision, uint8_t index) {
  Bytes out;
  uint16_t total = 0;
  do {
    const auto reply = store(
        Protocol::GET, bytes(Packet::StoreRead{uint8_t(Packet::StoreOp::Read),
                                               revision, index,
                                               uint16_t(out.size())}));
    CHECK(status(reply) == Status::Ok);
    Packet::StoreReadReply head;
    std::memcpy(&head, reply.data(), sizeof head);
    CHECK(head.count <= L::STORE_CHUNK_BYTES && head.offset == out.size());
    total = head.total;
    out.insert(out.end(), reply.data() + sizeof head,
               reply.data() + sizeof head + head.count);
  } while (out.size() < total);
  return out;
}

RawPacket bind(uint32_t l, uint32_t r, uint32_t c, uint8_t reassign = 0,
               uint8_t role = 0) {
  run(L::BIND_INTERVAL_US);
  return await(set(Protocol::BIND, Packet::Bind{{}, {l, r, c}, reassign, role}));
}

Packet::Grant grant() {
  const auto reply = enable(true, Packet::Profile::Lifted);
  const auto granted = Packet::Grant(reply.grant);
  CHECK(reply.profile == uint8_t(granted == Packet::Grant::Granted
                                     ? Packet::Profile::Lifted
                                     : Packet::Profile::Baseline));
  const auto s = state();
  CHECK(s.grant == reply.grant && s.profile == reply.profile);
  enable(false);
  return granted;
}

Calibration::Binding storedBinding() {
  const auto listing = list();
  for (uint8_t i = 0; i < listing.head.total; i++)
    if (listing.entries[i].header.kind == uint16_t(Kind::Binding)) {
      const Bytes r = fetch(listing.head.revision, i);
      Calibration::Binding b;
      std::memcpy(&b, r.data() + sizeof(Header), sizeof b);
      return b;
    }
  CHECK(false);
  return {};
}

// The firmware owns the Binding revision and the reassignment flags: an
// older record committed again, or one with a made-up revision, continues the
// count and clears the flags.
// A commit reads nothing back unless it compacts, and leaves the manifest a
// full scan of the log would build.
void incremental() {
  wipe();
  Store::load(false);
  unsigned compactions = 0;
  for (int i = 0; i < 120; i++) {
    const Bytes r = i % 3 ? record(i % 3 == 1 ? Subject::L : Subject::R, uint8_t(i),
                                   mirror(2000 + float(i)))
                          : record(Subject::C, uint8_t(i), camera(1800 + float(i)));
    const uint64_t read = Sim::Medium::readBytes();
    CHECK(!commit(r));
    if (Sim::Medium::readBytes() != read) ++compactions;
    std::vector<Packet::StoreEntry> live;
    for (uint8_t k = 0; k < Store::count(); k++) live.push_back(Store::entry(k));
    const uint32_t digest = Store::digest(), revision = Store::revision();
    Store::load(false);
    CHECK(Store::count() == live.size() && Store::digest() == digest &&
          Store::revision() == revision);
    for (uint8_t k = 0; k < Store::count(); k++)
      CHECK(std::memcmp(&Store::entry(k), &live[k], sizeof live[k]) == 0);
  }
  CHECK(compactions > 0 && compactions < 20);
  std::printf("commits read nothing back (%u of 120 compacted) and match a "
              "full scan: OK\n",
              compactions);
}

void revisions() {
  auto b = as<Packet::BindReply>(bind(101, 202, 103));
  CHECK(b.revision == 2 && b.reassigned == 2);
  CHECK(put(bound) == Status::Ok);
  b = as<Packet::BindReply>(bind(101, 102, 103));
  CHECK(b.revision == 3 && b.reassigned == 0 && b.results[1] == 0);
  auto forged = binding(0x11, 0x12);
  forged.revision = 1000;
  forged.reassigned = 7;
  CHECK(put(record(Subject::Rig, 0x15, forged)) == Status::Ok);
  const auto stored = storedBinding();
  CHECK(stored.revision == 4 && stored.reassigned == 0);
  b = as<Packet::BindReply>(bind(101, 102, 103));
  CHECK(b.revision == 4 && b.reassigned == 0);
  CHECK(grant() == Packet::Grant::Granted);
  forged.revision = 4;
  auto torn = record(Subject::Rig, 0x15, forged);
  torn.back() ^= 1;
  CHECK(put(torn) == Status::Storage);
  CHECK(storedBinding().revision == 4);
  b = as<Packet::BindReply>(bind(101, 202, 103, 1, 1));
  CHECK(b.revision == 5 && b.reassigned == 2);
  std::puts("Binding revision firmware-owned and monotonic, flags cleared by "
            "COMMIT: OK");
}

void protocol() {
  wipe();
  Sim::Medium::eraseNs = 1'000'000;
  boot();
  run(1000);
  CHECK(state().store_revision == 0 && list().head.total == 0);
  CHECK(grant() == Packet::Grant::NoBind);

  CHECK(put(mirrorL) == Status::Ok && put(cameraC) == Status::Ok);
  auto listing = list();
  CHECK(listing.head.total == 2 && listing.entries[0].header.kind == 1 &&
        listing.entries[1].status == uint8_t(RecordStatus::Ok));
  CHECK(listing.head.revision == 2 && listing.head.digest == state().manifest_digest);
  CHECK(fetch(listing.head.revision, 0) == mirrorL);
  CHECK(fetch(listing.head.revision, 1) == cameraC);
  CHECK(status(store(Protocol::GET,
                     bytes(Packet::StoreRead{uint8_t(Packet::StoreOp::Read),
                                             listing.head.revision - 1, 0, 0}))) ==
        Status::Stale);
  CHECK(status(store(Protocol::GET,
                     bytes(Packet::StoreRead{uint8_t(Packet::StoreOp::Read),
                                             listing.head.revision, 2, 0}))) ==
        Status::Range);
  CHECK(status(store(Protocol::GET, {uint8_t(Packet::StoreOp::Commit)})) ==
        Status::Unknown);
  CHECK(status(store(Protocol::SET, {9})) == Status::Unknown);
  CHECK(status(store(Protocol::SET, bytes(Packet::StoreWrite{2, 500, 20}))) ==
        Status::Malformed);
  CHECK(status(store(Protocol::SET, bytes(Packet::StoreFormat{5, 0x1234}))) ==
        Status::Malformed);

  // Writes need the drivers off and are throttled.
  enable(true);
  CHECK(put(mirrorR) == Status::Busy);
  CHECK(status(bind(101, 102, 103, 1, 0)) == Status::Busy);
  enable(false);
  CHECK(put(mirrorR) == Status::Ok);
  CHECK(put(mirrorR) == Status::Ok);
  const auto commit = bytes(Packet::StoreCommit{uint8_t(Packet::StoreOp::Commit),
                                                uint16_t(mirrorR.size())});
  CHECK(status(store(Protocol::SET, commit)) == Status::Ok);
  CHECK(status(store(Protocol::SET, commit)) == Status::Throttled);
  run(L::STORE_COMMIT_INTERVAL_US);

  // No Binding record: every role absent.
  auto reply = bind(101, 102, 103);
  CHECK(status(reply) == Status::Ok);
  auto b = as<Packet::BindReply>(reply);
  CHECK(b.results[0] == uint8_t(Packet::BindResult::Absent) && b.revision == 0);
  CHECK(status(bind(101, 102, 103, 1, 1)) == Status::Unknown);
  CHECK(grant() == Packet::Grant::BindMismatch);

  CHECK(put(bound) == Status::Ok);
  CHECK(grant() == Packet::Grant::NoBind);
  reply = bind(101, 999, 0);
  b = as<Packet::BindReply>(reply);
  CHECK(b.results[0] == uint8_t(Packet::BindResult::Match) &&
        b.results[1] == uint8_t(Packet::BindResult::Mismatch) &&
        b.results[2] == uint8_t(Packet::BindResult::Mismatch) && b.revision == 1);
  CHECK(grant() == Packet::Grant::BindMismatch);
  b = as<Packet::BindReply>(bind(101, 102, 103));
  CHECK(b.results[0] == 0 && b.results[1] == 0 && b.results[2] == 0);
  CHECK(status(await(set(Protocol::BIND, Packet::Bind{{}, {101, 102, 103}, 0, 0}))) ==
        Status::Throttled);
  CHECK(Binding::matched());
  CHECK(grant() == Packet::Grant::Granted);

  // A mirror record that fails plausibility, or is not the bound one.
  auto weak = mirror(2100);
  weak.y.q.min = -1;
  CHECK(put(record(Subject::R, 0x12, weak)) == Status::Ok);
  CHECK(Binding::matched() && grant() == Packet::Grant::NoMirrorRecord);
  CHECK(put(record(Subject::R, 0x16, mirror(2100))) == Status::Ok);
  CHECK(grant() == Packet::Grant::NoMirrorRecord);
  CHECK(put(mirrorR) == Status::Ok);
  CHECK(grant() == Packet::Grant::Granted);

  // Reassignment: R gets a new serial, the revision rises, IDs stay.
  reply = bind(101, 202, 103, 1, 1);
  CHECK(status(reply) == Status::Ok);
  b = as<Packet::BindReply>(reply);
  CHECK(b.results[1] == uint8_t(Packet::BindResult::Match) && b.reassigned == 2 &&
        b.revision == 2);
  CHECK(grant() == Packet::Grant::Granted);
  b = as<Packet::BindReply>(bind(101, 102, 103));
  CHECK(b.results[1] == uint8_t(Packet::BindResult::Mismatch) && b.reassigned == 2);
  CHECK(grant() == Packet::Grant::BindMismatch);
  listing = list();
  Calibration::Binding stored{};
  for (uint8_t i = 0; i < listing.head.total; i++)
    if (listing.entries[i].header.kind == uint16_t(Kind::Binding)) {
      const Bytes r = fetch(listing.head.revision, i);
      std::memcpy(&stored, r.data() + sizeof(Header), sizeof stored);
      CHECK(std::memcmp(listing.entries[i].header.id, bound.data() + 6, 16) == 0);
    }
  CHECK(stored.serials[1] == 202 && stored.revision == 2 && stored.reassigned == 2);
  CHECK(status(bind(101, 0, 103, 1, 1)) == Status::Range);
  CHECK(status(bind(101, 202, 103, 1, 3)) == Status::Malformed);
  revisions();

  // DELETE, then FORMAT with its magic; RELOAD keeps the store.
  const uint8_t revision = uint8_t(state().store_revision);
  Packet::StoreDelete del{uint8_t(Packet::StoreOp::Delete), {}};
  std::memset(del.id, 0x13, sizeof del.id);
  CHECK(status(store(Protocol::SET, bytes(del))) == Status::Ok);
  run(L::STORE_COMMIT_INTERVAL_US);
  CHECK(status(store(Protocol::SET, bytes(del))) == Status::Unknown);
  CHECK(state().store_revision == revision + 1u);
  const auto reload = store(Protocol::SET, {uint8_t(Packet::StoreOp::Reload)});
  CHECK(status(reload) == Status::Ok &&
        as<Packet::StoreAck>(reload).digest == state().manifest_digest);
  run(L::STORE_COMMIT_INTERVAL_US);
  CHECK(status(store(Protocol::SET,
                     bytes(Packet::StoreFormat{uint8_t(Packet::StoreOp::Format),
                                               Packet::STORE_FORMAT_MAGIC}))) ==
        Status::Ok);
  CHECK(list().head.total == 0 && state().store_revision == revision + 2u);
  CHECK(grant() == Packet::Grant::NoBind);
  std::puts("STORE and BIND round trips, reassignment, every grant reason: OK");
  CHECK(Sim::firmwareAllocations() == 0);
}

} // namespace

int main() {
  basics();
  incremental();
  powerCuts();
  corruption();
  protocol();
}
