// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// rig: Teensy on a real serial port
//
// Handshake and power cycle against the real controller. Moves nothing.

import "./support/rig.ts";

import { SerialPort } from "serialport";
import { Device, Protocol } from "core/Controller";

const info = (await SerialPort.list()).find((p) => p.vendorId === "16c0" && p.productId === "0483");
if (!info) {
  console.error("Device not found, did you plug it in?");
  process.exit(1);
}

console.log("Device found:", info);
const device = new Device(info.path);
try {
  console.log("Version:", await device.verifyVersion());
  await device.disable();
  console.log("Log level:", await device.setLogLevel("INFO"));
  console.log("Bias:", await device.setBias(Protocol.Limits.NEUTRAL_BIAS));
  console.log("State:", await device.state());
  const started = performance.now();
  console.log("Enable:", await device.enable());
  console.log("Enable round trip ms:", performance.now() - started);
  console.log("State:", await device.state());
  console.log("Disable:", await device.disable());
  console.log("Link:", device.stats);
} finally {
  device.close();
}
