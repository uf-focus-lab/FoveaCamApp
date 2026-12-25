// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>

#include <crash.h>

namespace Protocol {

// Methods occupy the header's upper nibble. GET/SET are requests; ACK/REJ are
// responses. SYN is a push from the MCU.
#define FOVEA_PROTOCOL_METHODS(X)                                              \
  X(NOP, 0x00)                                                                 \
  X(GET, 0x10)                                                                 \
  X(SET, 0x20)                                                                 \
  X(ACK, 0x30)                                                                 \
  X(REJ, 0x40)                                                                 \
  X(SYN, 0xF0)

typedef enum Method : uint8_t {
#define FOVEA_PROTOCOL_METHOD_ENUM(Name, Value) Name = Value,
  FOVEA_PROTOCOL_METHODS(FOVEA_PROTOCOL_METHOD_ENUM)
#undef FOVEA_PROTOCOL_METHOD_ENUM
} Method;

// Properties occupy the header's lower nibble.
#define FOVEA_PROTOCOL_PROPERTIES(X)                                           \
  X(NONE, 0x00)                                                                \
  X(VERSION, 0x01)                                                             \
  X(STATE, 0x02)                                                               \
  X(ENABLE, 0x03)                                                              \
  X(BIAS, 0x04)                                                                \
  X(LOG_LEVEL, 0x05)                                                           \
  X(SEGMENTS, 0x06)                                                            \
  X(TRIGGERS, 0x07)                                                            \
  X(HALT, 0x08)                                                                \
  X(EXPOSURE, 0x09)                                                            \
  X(FAULT, 0x0A)                                                               \
  X(STORE, 0x0B)                                                               \
  X(BIND, 0x0C)                                                                \
  X(DIAG, 0x0D)                                                                \
  X(REPEAT, 0x0E)                                                              \
  X(LOG, 0x0F)

typedef enum Property : uint8_t {
#define FOVEA_PROTOCOL_PROPERTY_ENUM(Name, Value) Name = Value,
  FOVEA_PROTOCOL_PROPERTIES(FOVEA_PROTOCOL_PROPERTY_ENUM)
#undef FOVEA_PROTOCOL_PROPERTY_ENUM
} Property;

inline constexpr uint8_t header(Method method, Property property) {
  return static_cast<uint8_t>(method) | static_cast<uint8_t>(property);
}

inline constexpr Method method(uint8_t header) {
  return static_cast<Method>(header & 0xF0); // Upper 4 bits
}

inline constexpr Property property(uint8_t header) {
  return static_cast<Property>(header & 0x0F); // Lower 4 bits
}

constexpr uint8_t INVALID = Protocol::header(NOP, NONE); // 0

template <typename Int> inline constexpr uint8_t u8(Int v, unsigned shift) {
  return (v >> shift) & 0xFF;
}

#ifdef _MSC_VER
#define PACKED(NAME)                                                           \
  __pragma(pack(push, 1)) typedef struct NAME NAME;                            \
  struct NAME
#define END_PACKED __pragma(pack(pop))
#else
#define PACKED(NAME)                                                           \
  typedef struct NAME NAME;                                                    \
  struct __attribute__((__packed__)) NAME
#define END_PACKED
#endif

// Sequence 0 marks a silent request: the MCU acts but sends no ACK or REJ.
// SYN pushes ignore it.
typedef uint16_t Sequence;

PACKED(Header) {
  uint16_t crc; // CRC-16/CCITT-FALSE of everything after it
  uint8_t header;
  Sequence sequence;
};
END_PACKED
static_assert(sizeof(Header) == 5, "Protocol::Header size incorrect");

// CRC-16/CCITT-FALSE: polynomial 0x1021, initial value 0xFFFF, no
// reflection, no final XOR.
struct Crc16 {
  uint16_t table[256];
  constexpr Crc16() : table() {
    for (unsigned i = 0; i < 256; i++) {
      uint16_t c = uint16_t(i << 8);
      for (int bit = 0; bit < 8; bit++)
        c = uint16_t(c & 0x8000 ? (c << 1) ^ 0x1021 : c << 1);
      table[i] = c;
    }
  }
  uint16_t operator()(const uint8_t *data, size_t size) const {
    uint16_t crc = 0xFFFF;
    for (size_t i = 0; i < size; i++)
      crc = uint16_t((crc << 8) ^ table[uint8_t((crc >> 8) ^ data[i])]);
    return crc;
  }
};
inline constexpr Crc16 crc16{};

// First payload byte of every REJ (the reason text follows) and the outcome
// field of EXPOSURE.
enum class Status : uint8_t {
  Ok,           // completed
  Malformed,    // wrong length, CRC or field encoding
  Unknown,      // unknown property, operation, record or role
  Disabled,     // needs the drivers enabled, or cancelled by a disarm
  Busy,         // needs the drivers disabled, or a resource is in use
  Range,        // a value outside the limits of the active profile
  Late,         // a deadline is too close or already passed
  Full,         // no capacity left
  Timeout,      // a strobe never completed
  Stale,        // names a revision or index that is no longer current
  Slew,         // a control-polygon leg exceeds the slew cap
  Acceleration, // a segment exceeds the acceleration cap
  Join,         // velocity step at the join with the previous segment
  Gap,          // sequence or start time does not continue the queue
  Cancelled,    // dropped by HALT, an underrun or a replacement
  Throttled,    // rate-limited command repeated too soon
  SafeMode,     // refused while the controller runs in safe mode
  Storage,      // the record store failed or the record is invalid
  Overlap,      // a trigger shares a camera with an overlapping trigger
};

void reject(const Sequence &seq, Property p, Status code, const char *reason);

// Largest decoded packet: header and payload.
constexpr size_t MAX_PACKET = 254;

/**
 * One decoded packet in a fixed buffer, never on the heap.
 *   [0-1] - CRC-16/CCITT-FALSE of bytes 2..n, little endian
 *   [ 2 ] - Header
 *   [3-4] - Sequence Number (uint16_t) Little Endian
 *   [5-n] - Variable Payload
 */
class RawPacket {
public:
  static constexpr size_t CAPACITY = MAX_PACKET;

  // A frame longer than CAPACITY yields an empty, invalid packet.
  RawPacket(const uint8_t *frame, size_t size)
      : size_(size <= CAPACITY ? size : 0) {
    if (size_) std::memcpy(bytes_, frame, size_);
  }
  RawPacket(Method method, Property property, uint16_t sequence)
      : size_(sizeof(Header)) {
    bytes_[0] = bytes_[1] = 0;
    bytes_[2] = Protocol::header(method, property);
    bytes_[3] = u8(sequence, 0);
    bytes_[4] = u8(sequence, 8);
  }

  size_t size() const { return size_; }
  const uint8_t *bytes() const { return bytes_; }
  uint8_t *bytes() { return bytes_; }
  // False, and unchanged, past CAPACITY.
  bool resize(size_t size) {
    if (size > CAPACITY) return false;
    if (size > size_) std::memset(bytes_ + size_, 0, size - size_);
    size_ = size;
    return true;
  }

  const Header &header() const {
    return *reinterpret_cast<const Header *>(bytes_);
  }
  Header &header() { return *reinterpret_cast<Header *>(bytes_); }
  // The header byte when the CRC holds, INVALID otherwise.
  uint8_t validate() const {
    if (size_ < sizeof(Header)) return INVALID;
    const uint16_t stored = uint16_t(bytes_[0] | bytes_[1] << 8);
    return stored == crc16(bytes_ + 2, size_ - 2) ? header().header : INVALID;
  }
  // Sets the CRC.
  RawPacket &finalize() {
    if (size_ < sizeof(Header))
      CRASH(runtime_error, "Protocol::RawPacket::finalize: Packet too short");
    const uint16_t crc = crc16(bytes_ + 2, size_ - 2);
    bytes_[0] = u8(crc, 0);
    bytes_[1] = u8(crc, 8);
    return *this;
  }
  // False, and the payload empty, past the capacity.
  bool setData(const void *data, size_t len) {
    if (!resize(sizeof(Header) + len)) {
      size_ = sizeof(Header);
      return false;
    }
    if (len != 0) std::memcpy(bytes_ + sizeof(Header), data, len);
    return true;
  }
  template <typename T> bool setPayload(const T &value) {
    return setData(&value, sizeof(T));
  }
  // False unless the payload is exactly sizeof(T) bytes.
  template <typename T> bool payload(T &out) const {
    if (dataSize() != sizeof(T)) return false;
    std::memcpy(&out, data(), sizeof(T));
    return true;
  }
  uint8_t *data() { return bytes_ + sizeof(Header); }
  const uint8_t *data() const { return bytes_ + sizeof(Header); }
  size_t dataSize() const {
    return size_ < sizeof(Header) ? 0 : size_ - sizeof(Header);
  }

private:
  uint8_t bytes_[CAPACITY];
  size_t size_;
};

// MCU side (firmware/src/Protocol.cpp). Neither waits: a packet the link
// has no room for is dropped and counted. send() also drops responses to
// silent requests; push() transmits any packet. room() tells whether a
// packet with `payload` bytes would be transmitted now.
void send(RawPacket &packet);
bool push(RawPacket &packet);
bool room(size_t payload);

template <Property P> class Packet {
public:
  static inline constexpr Property PROPERTY = P;
  class Create {
  public:
    static inline RawPacket GET(uint16_t seq) {
      return {Method::GET, PROPERTY, seq};
    }
    static inline RawPacket SET(uint16_t seq) {
      return {Method::SET, PROPERTY, seq};
    }
    static inline RawPacket ACK(uint16_t seq) {
      return {Method::ACK, PROPERTY, seq};
    }
    static inline RawPacket REJ(uint16_t seq) {
      return {Method::REJ, PROPERTY, seq};
    }
    static inline RawPacket SYN(uint16_t seq) {
      return {Method::SYN, PROPERTY, seq};
    }
  };
  static inline void reject(const Sequence &seq, Status code,
                            const char *reason) {
    Protocol::reject(seq, P, code, reason);
  }
};

template <typename T, Property P> class FixedSizePacket : public Packet<P> {
public:
  using Payload = T;
  using Prototype = FixedSizePacket<Payload, P>;
  using Inflated = const Payload &;
  static bool validate(const RawPacket &packet) {
    return packet.dataSize() == sizeof(Payload);
  }
  // Call after validate().
  static Payload inflate(const RawPacket &packet) {
    Payload payload{};
    if (packet.dataSize() == sizeof(Payload))
      std::memcpy(&payload, packet.data(), sizeof(payload));
    return payload;
  }
  static void deflate(const Payload &data, RawPacket &packet) {
    packet.setData(&data, sizeof(Payload));
  }
  // MCU-side handlers, defined only where used.
  static void GET(const Sequence &seq);
  static void SET(const Sequence &seq, Inflated);
};

#define FIXED_SIZE_PACKET(NAME, PROP)                                          \
  PACKED(NAME)                                                                 \
      : public Protocol::FixedSizePacket<NAME, Protocol::Property::PROP>

// Text payload; longer text is cut at the packet capacity.
template <Protocol::Property P>
class StringPacket : public Protocol::Packet<P> {
public:
  using Prototype = StringPacket<P>;
  static constexpr size_t MAX_TEXT = MAX_PACKET - sizeof(Header);
  static constexpr bool validate(const Protocol::RawPacket &) { return true; }
  static std::string inflate(const Protocol::RawPacket &packet) {
    return {reinterpret_cast<const char *>(packet.data()), packet.dataSize()};
  }
  static void deflate(const char *text, size_t size,
                      Protocol::RawPacket &packet) {
    packet.setData(text, size < MAX_TEXT ? size : MAX_TEXT);
  }
};

// SET with no payload.
template <Property P> class EmptyPacket : public Packet<P> {
public:
  using Prototype = EmptyPacket<P>;
  static bool validate(const RawPacket &packet) {
    return packet.dataSize() == 0;
  }
  static void SET(const Sequence &seq);
};

// A fixed header whose `count` field (MinItems..MaxItems) gives the number
// of fixed-size items that follow it.
template <typename Head, typename Item, Property P, size_t MaxItems,
          size_t MinItems = 1>
class ArrayPacket : public Packet<P> {
public:
  using Prototype = ArrayPacket<Head, Item, P, MaxItems, MinItems>;
  static constexpr size_t MIN_ITEMS = MinItems;
  static constexpr size_t MAX_ITEMS = MaxItems;
  static constexpr size_t size(size_t count) {
    return sizeof(Head) + count * sizeof(Item);
  }
  struct View {
    Head head;
    const uint8_t *items;
    Item item(size_t i) const {
      Item out;
      std::memcpy(&out, items + i * sizeof(Item), sizeof(Item));
      return out;
    }
  };
  using Inflated = const View &;
  static bool validate(const RawPacket &packet) {
    if (packet.dataSize() < sizeof(Head)) return false;
    Head head;
    std::memcpy(&head, packet.data(), sizeof(Head));
    return head.count >= MinItems && head.count <= MaxItems &&
           packet.dataSize() == size(head.count);
  }
  static View inflate(const RawPacket &packet) {
    View view{};
    std::memcpy(&view.head, packet.data(), sizeof(Head));
    view.items = packet.data() + sizeof(Head);
    return view;
  }
  static bool deflate(const Head &head, const Item *items, RawPacket &packet) {
    if (head.count > MaxItems ||
        !packet.resize(sizeof(Header) + size(head.count)))
      return false;
    std::memcpy(packet.data(), &head, sizeof(Head));
    if (head.count)
      std::memcpy(packet.data() + sizeof(Head), items,
                  head.count * sizeof(Item));
    return true;
  }
  static void SET(const Sequence &seq, Inflated);
};

} // namespace Protocol
