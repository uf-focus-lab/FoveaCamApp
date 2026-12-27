// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

#include <PortPipe.h>

#include "Brick.h"

namespace Arv {

namespace {

Camera::Ptr cameraIn(const Graph::Value &params) {
  const auto camera = params.handle<Camera::Ptr>("device");
  if (!camera)
    throw std::invalid_argument("camera: `device` must be a Camera");
  return *camera;
}

const Graph::Kind::Add camera{{
    .name = "camera",
    .params = {{"device", "Camera"}},
    .output = false,
    .emits = "camera",
    .make = [](const Graph::Build &a) { return std::make_shared<CameraBrick>(a); },
}};

} // namespace

void Brick::checkHandOver(Graph::Node &next) {
  Node::checkHandOver(next);
  PortPipe::eachLinkTo(id, [&](PortPipe::Link &link) {
    if (const auto port = next.inPort(link.into()); !port || port->tag != link.tag)
      throw std::invalid_argument("graph: " + link.fromId + " feeds the `" + link.into() + "` port of " + id +
                                  ", which its replacement lacks");
  });
}

void Brick::handOver(Graph::Node &next) {
  Node::handOver(next);
  PortPipe::eachLinkTo(id, [&](PortPipe::Link &link) { link.relink(next.inPort(link.into())); });
}

CameraBrick::CameraBrick(const Graph::Build &a)
    : Brick(a), camera(cameraIn(a.params)), stream(Arv::Stream::get(camera)) {}

Graph::Status CameraBrick::status() {
  auto s = statusOf(stream->status());
  if (s.error.empty() && !camera->has_host_clock())
    s.error = "clockUncalibrated: its frames carry raw device time, calibration is tried again";
  return s;
}

FrameSource framesOf(const Graph::Build &a, size_t i) {
  if (const auto brick = std::dynamic_pointer_cast<Brick>(a.inputs.at(i)))
    if (auto frames = brick->frames())
      return frames;
  throw std::invalid_argument(a.id + ": " + a.inputs[i]->id + " produces no converted frames");
}

const CameraBrick &cameraOf(const Graph::Build &a, size_t i) {
  if (const auto camera = std::dynamic_pointer_cast<CameraBrick>(a.inputs.at(i)))
    return *camera;
  throw std::invalid_argument(a.id + ": " + a.inputs[i]->id + " is not a camera");
}

namespace Bricks {

std::shared_ptr<PortPipe::InPort> inPort(const std::string &id, const std::string &name) {
  const auto node = Graph::Engine::instance().find(id);
  if (!node)
    throw std::invalid_argument("no node " + id);
  auto port = node->inPort(name);
  if (!port)
    throw std::invalid_argument("the " + node->kind + " node " + id + " has no " + name + " port");
  return port;
}

FrameSource frameSource(const std::string &id) {
  const auto brick = find<Brick>(id);
  return brick ? brick->frames() : nullptr;
}

} // namespace Bricks
} // namespace Arv
