# ------------------------------------------------------
# Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
# This source code is licensed under the MIT license.
# You may find the full license in project root directory.
# -------------------------------------------------------
"""Mirrored constants for the ``.fovea``/``.fcap`` container schema."""

from __future__ import annotations

import json

FOVEA_EXTENSION = ".fovea"
FOVEA_PROFILE = "fovea"
FOVEA_LIBRARY = "FoveaCamApp"

TELEMETRY_TOPIC = "telemetry"
RAW_FRAME_SCHEMA_NAME = "fovea.raw_frame/v1"
TELEMETRY_SCHEMA_NAME = "fovea.frame_meta/v1"
JSON_SCHEMA_ENCODING = "jsonschema"
RAW_FRAME_MESSAGE_ENCODING = "x-fovea-raw"
TELEMETRY_MESSAGE_ENCODING = "json"

SESSION_METADATA_NAME = "fovea:session"
FINALIZE_METADATA_NAME = "fovea:finalize"

DEFAULT_CHUNK_BYTES = 256 * 1024
DEFAULT_MAX_QUEUED_FRAMES = 32

RAW_FRAME_SCHEMA_DATA = json.dumps(
    {
        "description": "Frame payload exactly as it arrived on the pipe — VERBATIM, "
        "never unpacked/decoded/decompressed. The channel metadata "
        "(pixelFormat, width, height, stride, significantBits, dtype, "
        "channels) is copied verbatim from the pipe advert; "
        "`pixelFormat` is OPAQUE and may carry codec suffixes (e.g. "
        "\"BayerRG12p/bz2\"). Those fields are the authoritative decode "
        "props."
    }
).encode()

TELEMETRY_SCHEMA_DATA = json.dumps(
    {
        "description": "Per-frame JSON metadata document: {stream, seq, t, ...extras} — "
        "extras are the legacy .meta sidecar's `x` payload "
        "(volt/angle/affine). `volt.source` names the provenance: "
        "`fin-averaged` (TRIGGER mode — the exposure-averaged FIN "
        "voltage), `history-interpolated` (FREE-RUN — the mirror voltage "
        "at the frame's exposure host-ns, linearly interpolated from the "
        "orchestrator's actuation history), or `live-snapshot`. `affine` "
        "is the 3x3 row-major homography A2H(angle) for the stream "
        "(intended map: fovea frame corners into wide/undistorted pixels "
        "— the viewer footprint quad; the H-vs-inverse orientation "
        "shares the homography-feeder OPEN question and is "
        "rig-unverified — see fovea-footprint-overlay.md). Correlate "
        "with the frame by stream+seq (or logTime)."
    }
).encode()

FRAME_METADATA_KEYS = (
    "dtype",
    "shape",
    "width",
    "height",
    "channels",
    "pixelFormat",
    "significantBits",
    "stride",
)

