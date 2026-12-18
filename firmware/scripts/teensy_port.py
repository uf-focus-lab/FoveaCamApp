# ------------------------------------------------------
# Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
# This source code is licensed under the MIT license.
# You may find the full license in project root directory.
# -------------------------------------------------------
#
# Upload pre-action: sets UPLOAD_PORT to the one serial port of a Teensy
# running USB Serial (VID:PID 16C0:0483), so the 134 baud bootloader request
# never reaches another device. FOVEA_TEENSY_SERIAL picks one Teensy by USB
# serial number when several are attached.
#
# Upload post-action: once the new firmware's port is back, holds it open at
# 115200 for 100 ms, so the host keeps no 134 baud line setting for the next
# open.

import os
import time

import serial

from serial.tools import list_ports

Import("env")  # noqa: F821

TEENSY_VID = 0x16C0
TEENSY_SERIAL_PID = 0x0483
# Longer than the 15 ms a host must hold DTR before the Teensy core counts it.
HOLD_S = 0.1


def teensy_port():
    wanted = os.environ.get("FOVEA_TEENSY_SERIAL")
    ports = [
        p
        for p in list_ports.comports()
        if p.vid == TEENSY_VID
        and p.pid == TEENSY_SERIAL_PID
        and (not wanted or p.serial_number == wanted)
    ]
    if len(ports) != 1:
        found = ", ".join(f"{p.device} (serial {p.serial_number})" for p in ports)
        raise SystemExit(
            f"Upload needs exactly one Teensy serial port (16C0:0483"
            f"{', serial ' + wanted if wanted else ''}); found {len(ports)}"
            f"{': ' + found if found else ''}. Set FOVEA_TEENSY_SERIAL to choose."
        )
    return ports[0].device


def resolve(source, target, env):
    port = teensy_port()
    print(f"Teensy serial port: {port}")
    env.Replace(UPLOAD_PORT=port)


def settle(source, target, env):
    port = env.subst("$UPLOAD_PORT")
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            with serial.Serial(port, 115200, timeout=0):
                time.sleep(HOLD_S)
            print(f"Teensy serial port {port} reopened at 115200 baud")
            return
        except (serial.SerialException, OSError):
            time.sleep(0.1)
    print(f"Teensy serial port {port} did not come back within 10 s")


env.AddPreAction("upload", resolve)  # noqa: F821
env.AddPostAction("upload", settle)  # noqa: F821
