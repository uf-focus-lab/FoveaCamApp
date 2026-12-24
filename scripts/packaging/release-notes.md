| System | File |
| --- | --- |
| macOS 15 or newer, Apple Silicon | `FoveaCam-Duo-@VERSION@-mac-arm64.dmg` or `.zip` |
| Windows 10 or newer, x64 | `FoveaCam-Duo-@VERSION@-win-x64.exe` (installer) or `.zip` |
| Linux x64, glibc 2.28 or newer | `FoveaCam-Duo-@VERSION@-linux-x64.tar.gz` |
| Linux ARM64, glibc 2.28 or newer | `FoveaCam-Duo-@VERSION@-linux-arm64.tar.gz` |

Each bundle carries its own camera, vision and video libraries. Check a download against `SHA256SUMS.txt`.

On Linux, GLib, GTK 3, NSS, ALSA, GBM and the other desktop libraries every Electron app needs
come from the system. A desktop installation usually has them; otherwise install:

- **Ubuntu 24.04, Debian 13 and newer**: `libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libcups2t64 libdrm2 libgbm1 libgtk-3-0t64 libnss3 libudev1 libxcomposite1 libxdamage1 libxkbcommon0 libxrandr2`
- **Older Ubuntu and Debian**: the same names without `t64`
- **Fedora, RHEL, AlmaLinux**: `alsa-lib at-spi2-atk atk cups-libs gtk3 libdrm libXcomposite libXdamage libXrandr libxkbcommon mesa-libgbm nss`

These builds are not signed, so the system blocks the first launch:

- **macOS**: move the app to Applications, then run
  `xattr -dr com.apple.quarantine "/Applications/FoveaCam Duo.app"` in Terminal.
- **Windows**: in the SmartScreen dialog choose **More info**, then **Run anyway**.
- **Linux**: unpack and run `fovea-cam-app`. If it reports a sandbox error (Ubuntu 23.10 and newer), run
  `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox` in its folder once.

## Source code

FoveaCam Duo is MIT licensed; its source is this release's tag. The bundles include third-party
software under other licences, among them FFmpeg with x264 and x265 (GPL) and Aravis (LGPL).
`SOURCES.txt` lists every component with its version, licence, source and checksum. The source
archives of Aravis and OpenCV are attached, and
`FoveaCam-Duo-@VERSION@-third-party-notices.tar.gz` holds the licence texts.
