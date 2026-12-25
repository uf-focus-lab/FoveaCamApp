// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// A node's params as plain data: what JSON holds, plus 64-bit integers, dense
// arrays (tensors) and references to native objects. No N-API.
// spec: docs/spec/orchestration/stream-graph.md#description

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <typeindex>
#include <variant>
#include <vector>

namespace Graph {

struct Tensor {
  enum class Type { U8, I8, U16, I16, I32, F32, F64 };
  Type type = Type::U8;
  std::vector<int> shape;
  int channels = 1;
  std::vector<uint8_t> bytes;
  bool operator==(const Tensor &) const = default;
};

/** A native object by identity. */
class Handle {
public:
  template <class T> static Handle of(std::shared_ptr<T> object, const void *identity = nullptr) {
    return Handle(object, identity ? identity : object.get(), typeid(T));
  }
  template <class T> std::shared_ptr<T> as() const {
    return type_ == typeid(T) ? std::static_pointer_cast<T>(object_) : nullptr;
  }
  bool operator==(const Handle &other) const {
    return identity_ == other.identity_ && type_ == other.type_;
  }

private:
  Handle(std::shared_ptr<void> object, const void *identity, std::type_index type)
      : object_(std::move(object)), identity_(identity), type_(type) {}
  std::shared_ptr<void> object_;
  const void *identity_;
  std::type_index type_;
};

/** Reads name the field and throw `invalid_argument` on a wrong type; an absent
 *  or null field reads as nothing. */
class Value {
public:
  using Array = std::vector<Value>;
  using Object = std::map<std::string, Value>;

  Value() = default;
  Value(bool v) : data_(v) {}
  Value(double v) : data_(v) {}
  Value(int v) : data_(static_cast<double>(v)) {}
  Value(int64_t v) : data_(v) {}
  Value(const char *v) : data_(std::string(v)) {}
  Value(std::string v) : data_(std::move(v)) {}
  Value(Tensor v) : data_(std::move(v)) {}
  Value(Handle v) : data_(std::move(v)) {}
  Value(Array v) : data_(std::move(v)) {}
  Value(Object v) : data_(std::move(v)) {}

  bool present() const { return data_.index() != 0; }
  bool operator==(const Value &other) const { return data_ == other.data_; }

  const Object &fields() const;
  const Value &operator[](const std::string &key) const;
  /** The field, or a throw naming it. */
  const Value &need(const std::string &key) const;

  std::optional<double> number(const std::string &key) const;
  std::optional<int64_t> integer(const std::string &key) const;
  std::optional<std::string> text(const std::string &key) const;
  std::optional<bool> flag(const std::string &key) const;
  template <class T>
  T oneOf(const std::string &key, const std::map<std::string, T> &choices, T fallback) const {
    const auto name = text(key);
    if (!name)
      return fallback;
    const auto it = choices.find(*name);
    if (it == choices.end())
      unknownChoice(key, *name);
    return it->second;
  }
  const Array *array(const std::string &key) const;
  const Tensor *tensor(const std::string &key) const;
  template <class T> std::shared_ptr<T> handle(const std::string &key) const {
    const auto *handle = std::get_if<Handle>(&(*this)[key].data_);
    return handle ? handle->as<T>() : nullptr;
  }

  std::optional<double> asNumber() const;
  /** Calls `f` with what the value holds. */
  template <class F> decltype(auto) visit(F &&f) const { return std::visit(std::forward<F>(f), data_); }
  std::optional<int64_t> asInteger() const;

private:
  [[noreturn]] static void unknownChoice(const std::string &key, const std::string &name);
  std::variant<std::monostate, bool, double, int64_t, std::string, Tensor, Handle, Array, Object> data_;
};

} // namespace Graph
