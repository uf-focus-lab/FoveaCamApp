// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <Protocol/Protocol.h>

// Why a request was refused: the wire code and a human-readable reason.
// Operations return nullptr on success.
struct Refusal {
  Protocol::RejectCode code;
  const char *text;
};
using Outcome = const Refusal *;

#define REFUSE(CODE, TEXT)                                                     \
  ([]() -> Outcome {                                                           \
    static constexpr Refusal refusal{Protocol::RejectCode::CODE, TEXT};        \
    return &refusal;                                                           \
  }())
