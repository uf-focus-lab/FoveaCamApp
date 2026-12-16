These fixtures preserve the full 1440 × 1080 camera raster from the user's
2026-11-11 MirrorLink captures (15:44:25 and 15:44:41, left and right).
Each `.gray.gz` is a gzip-compressed row-major unsigned 8-bit raster, obtained
by taking max(R, G, B) at every original pixel. This is exactly the scalar
conversion performed by readLinearGrid for RGB input; there is no resizing,
thresholding, geometric correction, or inferred bit content in these fixtures.

The images contain 21 visible scan traces. Tests verify observed shared clock
alignment and retain unknown endpoint coverage. The three independently visible QR finder patterns provide 147 labelled
optical cells per capture; every cell is checked. Tests do not claim recovery
of all physical LEDs or decode the QR payload. Separate 128- and 256-trace
synthetic fixtures verify count, common alignment, and content accuracy against
deterministic binary ground truth.

`2359-left/right.gray.gz` and `0003-left/right.gray.gz` preserve the same full
raster conversion for fresh 2026-11-12 23:59 and 2026-11-13 00:03 captures
(MirrorLink capture folders 0004 and 0005). The left scan intentionally tilts
LED ridges while chip boundaries remain nearly horizontal; the right scan
extends vertically beyond the camera and exceeds the former bright-point
abort threshold. Their visible finder cells have inverted light polarity;
the right source also has a different orientation. Tests label only these
visible cells and geometric boundary direction, never assume QR structure in
the decoder or assert a decoded photographed payload. Both captures verify
partial tile coverage, unknown masks, and observed confidence support.

The `1123-black-separators-right.gray.gz` fixture comes from the original
right-eye `pixel-decoder-error.png` capture. Tests independently locate
59 illuminated carriers in four unmodulated rows and verify white, dark,
and white modules on one genuine carrier. The inspector export was acquired
from a different frame sequence and supplies no labels for this test.

The `1123-95m-tight-qr-right.gray.gz` fixture is the right-eye preview from
the November 23, 2026, 21:30:32 trunk-open baseline at the approximately
95 m GPS reference. The test uses the visible finder centers at native image
coordinates (625, 268), (757, 268), and (616, 668). The reader sees only pixels.
The acceptance check verifies unique cell alignment and polarity on the
visible finder modules. Both fixtures use the full-size max-RGB conversion
described above.

`1123-95m-tinted-qr-right.gray.gz` preserves the right-eye 21:32:03 L1
preview at the same range. Its raw finder centers are translated
approximately +1.5 px horizontally and −3.5 px vertically relative to
the bare view. The two long clipped features beside the pattern provide
no clock labels.

`1123-unresolved-coarse-qr-right.gray.gz` preserves the right-eye
21:09:21 open-trunk preview at the parking-lot GPS reference. The old
grid had four widely spaced tracks over a visibly finer pattern, including
the nonmodulated surround. The regression expects an unresolved optical
grid when the samples cannot establish a reliable common lattice.

`1123-170m-compact-qr-right.gray.gz` preserves the right-eye preview of
the 21:37:31 trunk-open baseline at the approximately 170 m GPS reference.
The camera-space finder centers (727.9, 416.0), (802.2, 413.9), and
(726.2, 505.9) provide independent optical reference points. The test checks
that the finder samples share a single row and column indexing and that areas
outside observed support remain unknown. This fixture does not establish
recovery of the full payload.
