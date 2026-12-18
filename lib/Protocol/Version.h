// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

// The host accepts exactly this firmware version.
namespace Protocol::Version {
constexpr uint8_t Major = 4;
constexpr uint8_t Minor = 3;
constexpr uint8_t Patch = 0;
} // namespace Protocol::Version
