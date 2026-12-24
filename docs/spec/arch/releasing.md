# Releasing

1. Set `version` in `app/package.json` (`4.4.0`, or `4.4.0-rc.1` for a prerelease) and commit it to `master`.
2. Rehearse it: [dry run](#dry-run).
3. Tag that commit and push the tag:

```sh
git tag v4.4.0
git push origin v4.4.0
```

`.github/workflows/release.yml` stops at once if the tag and the version differ. Otherwise it
builds all targets through `package.yml` and, only when every target passes, publishes one
GitHub Release. A tag with a `-` suffix becomes a prerelease. If a job fails, rerun it;
nothing is public until the last step.

| Asset | Contents |
| --- | --- |
| `FoveaCam-Duo-<version>-mac-arm64.dmg`, `.zip` | macOS, Apple Silicon |
| `FoveaCam-Duo-<version>-win-x64.exe`, `.zip` | Windows installer and portable folder |
| `FoveaCam-Duo-<version>-linux-x64.tar.gz`, `-linux-arm64.tar.gz` | Linux, [glibc 2.28 or newer](./packaging.md#linux-floor) |
| `native-manifest-<target>.json` | Every bundled native library with its hash |
| `SOURCES.txt` | Every third-party component with its licence, source and checksum: [Sources](#sources) |
| `aravis-*.tar.xz`, `opencv-*.tar.gz`, `opencv_contrib-*.tar.gz` | The source archives the builds compiled |
| `FoveaCam-Duo-<version>-third-party-notices.tar.gz` | Licence texts, Homebrew formulas, FFmpeg provenance, provider package versions |
| `SHA256SUMS.txt` | Checksums of all assets |

The release text comes from `scripts/packaging/release-notes.md`. Installed apps learn of the
release through their [update check](../application/windows.md#update-check). The docs
download page links to the latest release; the bundles themselves exceed the 1 GB a Pages
site may hold.

Before the first release, settle the [distribution gates](./packaging.md#distribution-gates).

## Dry run {#dry-run}

`gh workflow run release.yml -f tag=v<current version>`, or **Run workflow** in the Actions
tab. `release.yml` must be on the default branch. The tag must match `app/package.json` but
need not exist. Then read:

| Job | Its log must show |
| --- | --- |
| `version` | `version=<version>` and the right `prerelease=` |
| `macos` | `Bundled FFmpeg for darwin-arm64: ffmpeg version 8.…`, `"result":"PASS"`, `Verified N unpacked native binaries` |
| `windows` | `Bundled FFmpeg for win32-x64: ffmpeg version n8.1.3…`, `"result":"PASS"`, `Verified N …`, a check mark for each core test |
| `linux` ×2 | Aravis, OpenCV and core compile; `"result":"PASS"`, `Verified N …`; `GLIBC_PRIVATE allowed` once, for FFmpeg; `N binaries run on the floor` |
| `linux-clean` ×6 | `"result":"PASS"`, then `ffmpeg version n8.1.3…` |
| `assets` | `Components without a recorded source:` followed by nothing but `Microsoft Visual C++ runtime`; one checksum line per asset |
| `publish` | Skipped |

Then download the `release-assets` artifact:

1. `shasum -a 256 -c SHA256SUMS.txt` passes for every file.
2. Neither `native-manifest-linux-*.json` mentions `libmvec`; `native-manifest-win-x64.json`
   names no `System32` source except the `msvcp`/`vcruntime` family.
3. The app opens, shows its windows and exports a recording on a clean macOS 15, Windows 10
   and Ubuntu 24.04 machine, following the first-launch steps of the release text. CI opens no window.

## Sources {#sources}

`native-deps.py` records a component for every bundled library: the Homebrew SBOM, the vcpkg
SPDX file, the RPM database, the npm lockfile, or the pins in `build-deps.py` and
`ffmpeg-assets.json`. `release-assets.mjs` merges them into `SOURCES.txt`.

| Component | In the release | Otherwise |
| --- | --- | --- |
| Aravis, OpenCV (macOS, Linux) | Source archives | |
| FFmpeg (Windows, Linux) | | Link to its commit and to the commit of the scripts that built it, which pin x264, x265 and the other libraries inside |
| FFmpeg and its libraries (macOS), other Homebrew libraries | Formula | Link and checksum of the source archive |
| vcpkg libraries (Windows), Aravis and OpenCV included | | Link, checksum and port recipe |
| AlmaLinux libraries (Linux) | | Link to the source package, without a checksum |
| npm packages, Electron | | Link; checksum for npm |

A link is not a copy: whether links satisfy each licence is an open
[distribution gate](./packaging.md#distribution-gates). JavaScript libraries compiled into the
renderer are not listed.

## Signing {#signing}

Bundles are unsigned. The workflows already pass these repository secrets to electron-builder
when they exist:

| Secret | Value |
| --- | --- |
| `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD` | Developer ID certificate as base64 `.p12`, and its password |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` | Windows certificate as base64 `.pfx`, and its password |

Windows signing needs nothing else. For macOS also remove `identity: null` from
`app/electron-builder.yml`; notarization additionally needs Apple credentials in the
`macos` job. Then drop the first-launch instructions from the release text.
