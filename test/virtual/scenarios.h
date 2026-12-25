// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <functional>
#include <string>
#include <vector>

#include "rig.h"

namespace Virtual {

// What a scenario measured, and what of it is wrong.
struct Report {
  std::string text;
  std::vector<std::string> failures;

  void say(const char *format, ...) __attribute__((format(printf, 2, 3)));
  // `ok`, or a failure named by the message.
  void expect(bool ok, const char *format, ...) __attribute__((format(printf, 3, 4)));
};

struct Scenario {
  std::string name;
  RigOptions options;
  std::function<void(Rig &, Report &)> run;
  // A known defect: the scenario fails its checks, and passes them only once
  // the defect is gone.
  bool open = false;
};

std::vector<Scenario> scenarios();

} // namespace Virtual
