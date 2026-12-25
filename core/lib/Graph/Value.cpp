// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

#include "Value.h"

#include <cmath>
#include <stdexcept>

namespace Graph {

namespace {

[[noreturn]] void wrong(const std::string &key, const char *expected) {
  throw std::invalid_argument("`" + key + "` must be " + expected);
}

template <class T, class Variant>
const T *field(const Variant &data, const std::string &key, const char *expected) {
  if (data.index() == 0)
    return nullptr;
  if (const auto *value = std::get_if<T>(&data))
    return value;
  wrong(key, expected);
}

} // namespace

const Value::Object &Value::fields() const {
  static const Object none;
  const auto *object = std::get_if<Object>(&data_);
  return object ? *object : none;
}

const Value &Value::operator[](const std::string &key) const {
  static const Value nothing;
  const auto &object = fields();
  const auto it = object.find(key);
  return it == object.end() ? nothing : it->second;
}

const Value &Value::need(const std::string &key) const {
  const auto &value = (*this)[key];
  if (!value.present())
    throw std::invalid_argument("`" + key + "` is required");
  return value;
}

std::optional<double> Value::asNumber() const {
  double v = NAN;
  if (const auto *number = std::get_if<double>(&data_))
    v = *number;
  else if (const auto *integer = std::get_if<int64_t>(&data_))
    v = static_cast<double>(*integer);
  return std::isfinite(v) ? std::optional(v) : std::nullopt;
}

std::optional<int64_t> Value::asInteger() const {
  if (const auto *integer = std::get_if<int64_t>(&data_))
    return *integer;
  const auto v = asNumber();
  if (!v || std::floor(*v) != *v || std::abs(*v) > 9007199254740992.0)
    return std::nullopt;
  return static_cast<int64_t>(*v);
}

std::optional<double> Value::number(const std::string &key) const {
  const auto &value = (*this)[key];
  if (!value.present())
    return std::nullopt;
  if (const auto v = value.asNumber())
    return v;
  wrong(key, "a finite number");
}

std::optional<int64_t> Value::integer(const std::string &key) const {
  const auto &value = (*this)[key];
  if (!value.present())
    return std::nullopt;
  if (const auto v = value.asInteger())
    return v;
  wrong(key, "an integer");
}

std::optional<std::string> Value::text(const std::string &key) const {
  const auto *v = field<std::string>((*this)[key].data_, key, "a string");
  return v ? std::optional(*v) : std::nullopt;
}

std::optional<bool> Value::flag(const std::string &key) const {
  const auto *v = field<bool>((*this)[key].data_, key, "a boolean");
  return v ? std::optional(*v) : std::nullopt;
}

const Value::Array *Value::array(const std::string &key) const {
  return field<Array>((*this)[key].data_, key, "an array");
}

const Tensor *Value::tensor(const std::string &key) const {
  return field<Tensor>((*this)[key].data_, key, "a typed array");
}

void Value::unknownChoice(const std::string &key, const std::string &name) {
  throw std::invalid_argument("`" + key + "` does not know \"" + name + "\"");
}

} // namespace Graph
