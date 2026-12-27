// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#if defined(__EXCEPTIONS) || defined(__cpp_exceptions)
#include <stdexcept> // IWYU pragma: keep
#define CRASH(type, ERR) throw std::type(ERR)
#else
// Without exceptions the embedder defines crash(): it must not return and
// must not allocate.
[[noreturn]] void crash(const char *err);
#define CRASH(type, ERR) crash("[" #type "] " #ERR)
#endif
