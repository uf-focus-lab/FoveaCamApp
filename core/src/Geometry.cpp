// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <napi.h>
#include <opencv2/core.hpp>
#include <opencv2/imgproc.hpp>

#include "napi-helper.h"

using namespace Napi;
using namespace cv;
using std::vector;
using FP = float;
using Points2D = vector<Point_<FP>>;

static FN(area) {
  const auto env = info.Env();
  try {
    auto contour = convert<Points2D>(info[0]);
    return convert(env, cv::contourArea(contour));
  }
  JS_EXCEPT(env.Undefined());
}

#define EXPORT_FUNCTION(F) exports.Set(#F, Napi::Function::New<F>(env, #F));

void exportGeometryModule(Napi::Env env, Napi::Object &exports) {
  EXPORT_FUNCTION(area);
}
