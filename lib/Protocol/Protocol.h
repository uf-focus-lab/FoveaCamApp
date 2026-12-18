// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <utility>

#include <vector>

#include <Buffer/Buffer.h>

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
  X(LOG, 0x0F)

typedef enum Property : uint8_t {
#define FOVEA_PROTOCOL_PROPERTY_ENUM(Name, Value) Name = Value,
  FOVEA_PROTOCOL_PROPERTIES(FOVEA_PROTOCOL_PROPERTY_ENUM)
#undef FOVEA_PROTOCOL_PROPERTY_ENUM
} Property;

using Vector = std::vector<uint8_t>;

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
  uint8_t checksum;
  uint8_t header;
  Sequence sequence;
};
END_PACKED
static_assert(sizeof(Header) == 4, "Protocol::Header size incorrect");

// First payload byte of every REJ (the reason text follows) and the outcome
// field of EXPOSURE.
enum class Status : uint8_t {
  Ok,           // completed
  Malformed,    // wrong length, checksum or field encoding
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

/**
 * @brief Layout (size = n):
 *   [ 0 ] - Checksum
 *   [ 1 ] - Header
 *   [2-3] - Sequence Number (uint16_t) Little Endian
 *   [4-n] - Variable Payload
 */
class RawPacket : public Vector {
public:
  inline RawPacket(Vector &&rx) : Vector(std::move(rx)) {}
  inline RawPacket(Method method, Property property, uint16_t sequence)
      : Vector({0, Protocol::header(method, property), u8(sequence, 0),
                u8(sequence, 8)}) {}
  /**
   * @brief Get the header of the packet.
   *
   * @return const Header&
   */
  inline const Header &header() const {
    return *reinterpret_cast<const Header *>(&at(0));
  }
  inline Header &header() { return *reinterpret_cast<Header *>(&at(0)); }
  /**
   * @brief Validate the packet's checksum.
   *
   * @return uint8_t The header if valid, 0 otherwise.
   */
  inline uint8_t validate() const {
    if (size() < sizeof(Header)) return INVALID; // NOP:NONE
    uint8_t sum = 0;
    for (const auto &byte : *this) sum ^= byte;
    return sum == 0 ? header().header : INVALID;
  }
  /**
   * @brief Finalize the packet by computing the checksum.
   */
  inline Vector &finalize() {
    if (size() < sizeof(Header))
      CRASH(runtime_error, "Protocol::RawPacket::finalize: Packet too short");
    for (auto &byte : *this) header().checksum ^= byte;
    return *this;
  }
  /**
   * @brief Copy data to packet payload.
   *
   * @param data
   * @param len
   */
  void setData(const void *data, size_t len) {
    resize(sizeof(Header) + len);
    if (len != 0) std::memcpy(this->data(), data, len);
  }
  /**
   * @brief Copy data to packet payload.
   *
   * @param data
   * @param len
   */
  template <typename T> void setData(Buffer<T> buffer) {
    setData(buffer.data, buffer.size * sizeof(T));
  }
  /**
   * @brief Set the payload to one packed struct.
   */
  template <typename T> void setPayload(const T &value) {
    setData(&value, sizeof(T));
  }
  /**
   * @brief Copy the payload into one packed struct.
   *
   * @return false unless the payload is exactly sizeof(T) bytes.
   */
  template <typename T> bool payload(T &out) const {
    if (dataSize() != sizeof(T)) return false;
    std::memcpy(&out, data(), sizeof(T));
    return true;
  }
  /**
   * @brief Get pointer to payload data.
   * @return uint8_t*
   */
  uint8_t *data() {
    if (size() < sizeof(Header)) return nullptr;
    return Vector::data() + sizeof(Header);
  }
  /**
   * @brief Get pointer to payload data.
   * @return uint8_t*
   */
  const uint8_t *data() const {
    if (size() < sizeof(Header)) return nullptr;
    return Vector::data() + sizeof(Header);
  }
  /**
   * @brief Get pointer to payload data.
   *
   * @return size_t
   */
  size_t dataSize() const {
    if (size() < sizeof(Header)) return 0;
    return size() - sizeof(Header);
  }
};

// MCU side (firmware/src/Protocol.cpp). send() drops responses to silent
// requests; push() always transmits.
void send(RawPacket &packet);
void push(RawPacket &packet);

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
  static Payload inflate(const RawPacket &packet) {
    if (packet.dataSize() != sizeof(Payload))
      CRASH(runtime_error, "Protocol::inflate: payload size mismatch");
    Payload payload;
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

template <Protocol::Property P>
class StringPacket : public Protocol::Packet<P> {
public:
  using Prototype = StringPacket<P>;
  using Inflated = const std::string;
  static constexpr bool validate(const Protocol::RawPacket &) { return true; }
  static const Inflated inflate(Protocol::RawPacket &packet) {
    return {reinterpret_cast<const char *>(packet.data()), packet.dataSize()};
  }
  static void deflate(const std::string &data, Protocol::RawPacket &packet) {
    packet.setData(reinterpret_cast<const uint8_t *>(data.data()), data.size());
  }
  static void GET(const Sequence &seq);
  static void SET(const Sequence &seq, Inflated);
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

// A fixed header whose `count` field (1..MaxItems) gives the number of
// fixed-size items that follow it.
template <typename Head, typename Item, Property P, size_t MaxItems>
class ArrayPacket : public Packet<P> {
public:
  using Prototype = ArrayPacket<Head, Item, P, MaxItems>;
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
    return head.count >= 1 && head.count <= MaxItems &&
           packet.dataSize() == size(head.count);
  }
  static View inflate(const RawPacket &packet) {
    View view{};
    std::memcpy(&view.head, packet.data(), sizeof(Head));
    view.items = packet.data() + sizeof(Head);
    return view;
  }
  static void deflate(const Head &head, const Item *items, RawPacket &packet) {
    packet.resize(sizeof(Header) + size(head.count));
    std::memcpy(packet.data(), &head, sizeof(Head));
    std::memcpy(packet.data() + sizeof(Head), items,
                head.count * sizeof(Item));
  }
  static void SET(const Sequence &seq, Inflated);
};

} // namespace Protocol
