# Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
"""Multi-fovea files carry JSON descriptor tracks beside the raw frame tracks."""

import json
import zlib
from pathlib import Path

import numpy as np
from mcap.writer import Writer

from fcap import FoveaReader
from fcap.cli import main


def write_multi_fovea(path: Path, settings: bool = False) -> None:
    with path.open("wb") as f:
        w = Writer(f)
        w.start(profile="fovea", library="test")
        raw = w.register_schema(name="fovea.raw_frame/v1", encoding="jsonschema", data=b"{}")
        js = w.register_schema(name="fovea.target/v1", encoding="jsonschema", data=b"{}")
        frames = w.register_channel(topic="left", message_encoding="x-fovea-raw", schema_id=raw, metadata={
            "dtype": "U8", "shape": "[2, 3]", "channels": "1", "pixelFormat": "Mono8/zlib",
            "significantBits": "8", "stride": "4"})
        target = w.register_channel(topic="fovea/a", message_encoding="json", schema_id=js, metadata={})
        if settings:
            channel = w.register_channel(topic="settings", message_encoding="json", schema_id=js, metadata={})
            w.add_message(channel_id=channel, log_time=5, publish_time=5,
                          data=json.dumps({"rev": 1, "atSteadyNs": "0", "set": {"zoom": 2}}).encode())
        for seq in range(3):
            padded = bytes([seq, 1, 2, 99, 3, 4, 5, 99])
            w.add_message(channel_id=frames, log_time=seq * 1000, publish_time=seq * 1000, sequence=seq,
                          data=zlib.compress(padded))
            w.add_message(channel_id=target, log_time=seq * 1000 + 1, publish_time=seq * 1000 + 1, sequence=seq,
                          data=json.dumps({"x": seq}).encode())
        w.finish()


def test_descriptor_tracks_are_not_frame_streams(tmp_path: Path):
    path = tmp_path / "multi.fcap"
    write_multi_fovea(path)
    with FoveaReader(path) as reader:
        assert list(reader.streams) == ["left"]
        frames = reader.frames()
        assert [f.stream.name for f in frames] == ["left"] * 3
        assert np.array_equal(frames[2].raw, np.array([[2, 1, 2], [3, 4, 5]], dtype=np.uint8))
        assert [f.seq for f in reader.iter_frames_streaming()] == [0, 1, 2]


def test_settings_change_no_frame(tmp_path: Path):
    read = []
    for settings in (False, True):
        path = tmp_path / f"{settings}.fcap"
        write_multi_fovea(path, settings)
        with FoveaReader(path) as reader:
            assert list(reader.streams) == ["left"]
            read.append([(f.stream.name, f.seq, f.raw.tolist(), f.extra) for f in reader.frames()])
    assert read[0] == read[1]


def test_cli_exports_and_inspects_multi_fovea_files(tmp_path: Path, capsys):
    path = tmp_path / "multi.fcap"
    write_multi_fovea(path)
    assert main(["inspect", str(path)]) == 0
    out = capsys.readouterr().out
    assert "left: 3 frames, Mono8/zlib [2, 3]" in out
    assert "fovea/a" not in out
    assert main(["export", str(path), "-o", str(tmp_path / "out")]) == 0
    assert sorted(p.name for p in (tmp_path / "out").iterdir()) == [
        "left-000000.npy", "left-000001.npy", "left-000002.npy"]
