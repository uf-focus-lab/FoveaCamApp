# Outdoor checker crops

These gzip files contain row-major maximum RGB codes cropped at native resolution from the November 23, 2026 right-eye previews. The 16-bit preview stores U8 codes multiplied by 257. Division by 257 recovers those codes exactly before the channel maximum. The tests use source-image crop origins and sample measured peaks without geometric resizing.

| Fixture | Preview time (EST) | Pulse | Crop (left, top, width, height) |
| --- | --- | ---: | --- |
| `outdoor-58m-200us-right` | 21:06:31 | 200 µs | 380, 42, 520, 988 |
| `outdoor-95m-200us-right` | 21:29:20 | 200 µs | 505, 28, 360, 1012 |
| `outdoor-95m-2500us-right` | 21:28:39 | 2500 µs | 505, 28, 360, 1012 |

The first two contain separately visible alternating bands with dense peaks. The third has widespread overlap and cannot sustain one supported checker phase across the illuminated trace. The roughly 58 m figure is the GPS reference distance for that setup.
