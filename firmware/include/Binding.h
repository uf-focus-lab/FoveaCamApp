// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

#include <Protocol/Packet.h>

#include "Refusal.h"

// BIND against the stored Binding record, and the inputs of the lifted
// profile's grant rule.
namespace Binding {

// Rate limit of BIND.
bool throttle(uint64_t now);
// Compares the host's serials with the Binding record. With `reassign`, first
// rewrites the record with the new serial for `role`; the caller checked that
// the store may be written.
Outcome bind(const Packet::Bind &request, Packet::BindReply &reply);
// The host connection ended: a new one must BIND again.
void disconnect();

// The last BIND of this connection matched all three roles against the
// current Binding record.
bool matched();
// The Binding record names a plausible Mirror record for both mirrors.
bool mirrors();
// The first condition of the lifted profile that fails, or Granted.
Packet::Grant lifted();

} // namespace Binding
