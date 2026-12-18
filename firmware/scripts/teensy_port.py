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

import os

from serial.tools import list_ports

Import("env")  # noqa: F821

TEENSY_VID = 0x16C0
TEENSY_SERIAL_PID = 0x0483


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


env.AddPreAction("upload", resolve)  # noqa: F821
