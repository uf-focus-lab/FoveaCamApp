| System | File |
| --- | --- |
| macOS 15 or newer, Apple Silicon | `FoveaCam-Duo-@VERSION@-mac-arm64.dmg` or `.zip` |
| Windows 10 or newer, x64 | `FoveaCam-Duo-@VERSION@-win-x64.exe` (installer) or `.zip` |
| Linux x64, glibc 2.28 or newer | `FoveaCam-Duo-@VERSION@-linux-x64.tar.gz` |
| Linux ARM64, glibc 2.28 or newer | `FoveaCam-Duo-@VERSION@-linux-arm64.tar.gz` |

Each bundle carries its own native libraries and FFmpeg. Check a download against `SHA256SUMS.txt`.

These builds are not signed, so the system blocks the first launch:

- **macOS**: move the app to Applications, then run
  `xattr -dr com.apple.quarantine "/Applications/FoveaCam Duo.app"` in Terminal.
- **Windows**: in the SmartScreen dialog choose **More info**, then **Run anyway**.
- **Linux**: unpack and run `fovea-cam-app`. If it reports a sandbox error (Ubuntu 23.10 and newer), run
  `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox` in its folder once.
