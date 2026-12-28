# Desktop packages

The release entry points are `npm run package:dir` (unpacked app) and
`npm run package` (installers/archives). Run them on the target OS and CPU;
cross compiling or combining incompatible native dependency trees is rejected.
The workflow `.github/workflows/package.yml` builds every target and uploads artifacts;
it never publishes or opens camera/controller hardware. Dispatch it for a review build.
A release tag runs it through `release.yml`: see [Releasing](./releasing.md).

| Target | Runner / toolchain | Output | Validation status |
| --- | --- | --- | --- |
| macOS ARM64 | native Apple Silicon, Xcode | `.app`, DMG, ZIP | Local ARM64 build + import-only package smoke passed |
| Linux x64 | manylinux_2_28 container, GCC 14 | tar.gz | Configured CI; must run before distribution |
| Linux ARM64 | manylinux_2_28 container on an ARM runner, GCC 14 | tar.gz | Configured CI; must run before distribution |
| Windows x64 | Windows 2022, MSVC, dynamic `x64-windows` vcpkg | NSIS, ZIP | Configured CI; native port must pass Windows tests |

Intel and universal macOS and Windows ARM64 are deferred. They require another complete
native dependency closure and validation, rather than changing an archive label.
The macOS bundle needs the macOS version of its runner (15) or newer, because Homebrew's
libraries are built for that version; `mac.minimumSystemVersion` says so to the system.

Each bundle carries its own camera, vision and video libraries. On Linux it needs the desktop
libraries every Electron app needs; `scripts/packaging/release-notes.md` lists their packages.

## Linux floor {#linux-floor}

Linux packages need glibc 2.28 or newer: RHEL/AlmaLinux 8, Debian 10, Ubuntu 20.04 and
later. Nothing lower is possible, since the `serialport` prebuilt addon already needs
2.28. Electron 41 lists Debian 10 (2.28) as its oldest verified Debian, and the pinned
FFmpeg targets 2.28.

- The build runs in the manylinux_2_28 container (AlmaLinux 8). Its GCC links libstdc++
  symbols newer than GCC 8's statically, and the bundle carries that old libstdc++.
- `scripts/packaging/glibc-floor.py` reads the version-needs table of every ELF file in the
  unpacked app, Electron included, and fails the build above GLIBC 2.28, GLIBCXX 3.4.25
  or CXXABI 1.3.11.
- One exception: the bundled `ffmpeg` may need `GLIBC_PRIVATE`. Its static glibc resolver
  uses nine private symbols, present in glibc 2.31, 2.39 and 2.42, that a later glibc may drop. The binary is
  linked `BIND_NOW`, so `ffmpeg -version` fails at once on such a system. The fully static
  FFmpeg builds have no such need, but lack SVT-AV1.
- glibc's own libraries, `libmvec` included, always come from the system.
- The `linux-clean` job unpacks the archive on plain AlmaLinux 8, Ubuntu 20.04 and Ubuntu
  24.04. It proves that every native module imports in the packaged Electron and that
  `ffmpeg -version` runs, not that a window, the GPU or the sandbox works.
- GLib comes from the system. Electron already links the system copy, and a second one in
  the same process would have its own type system.

## Build inputs

Use Node 24 or newer and `npm ci --ignore-scripts` after installing native build
prerequisites. The checked-in root lockfile pins JS tools and runtime packages;
Electron is exactly 41.2.0 and electron-builder is exactly 26.18.1. The separate
`scripts/packaging/runtime` lockfile supplies an isolated production install.
There must be no external workspace links in that install: in particular,
TeleCanvas comes from the published, locked package. Changing app production
dependencies requires updating that runtime manifest/lockfile as well.

On macOS install Xcode tools, CMake, Ninja, pkgconf, GLib, libusb, gettext and
FFmpeg with Homebrew. On Linux install the corresponding compiler/development
packages plus patchelf. The workflow lists exact package names.
`npm run native:deps` builds checksummed Aravis 0.8.35 and OpenCV/contrib 4.13.0
with `scripts/packaging/build-deps.py`: about four minutes, once per recipe and machine.
The developer build, the tests and the package all link that one build. It lives in
`~/.cache/foveacam/native/<recipe>/prefix`, outside every checkout; `FOVEA_NATIVE_PREFIX`
names another place, as CI does. The recipe is a hash of the script, the compiler, the SDK,
Meson and GLib. `core/scripts/env.cjs` is the only code that looks for the prefix; without
one, or with one of another recipe, a native build stops and names the command. Homebrew's
OpenCV is never used.

The script disables Aravis viewer, GStreamer, introspection and tests, and OpenCV's GUI and
video plugins. OpenCV compiles its own copies of the picture codecs and takes nothing that
the machine happens to have (Eigen, AVIF, JPEG XL, a LAPACK other than macOS's Accelerate).
It is asked for five modules; those need seven more, `calib3d`, `flann`, `features2d`,
`imgcodecs`, `objdetect`, `plot` and `video`. Source archives and the licence of everything
compiled in stay under the prefix.

```sh
npm run native:deps
npm ci --ignore-scripts
node node_modules/electron/install.js
npm run icons:generate --workspace app
npm run package:dir
```

System GLib/libusb/FFmpeg and compiler versions still come from the provider;
these builds are reproducible recipes with checksummed primary sources, not a
claim of byte-identical output across mutable runner images. CI records installed
provider package versions. Release provenance also records the actual linked
binary hashes and FFmpeg configuration.

Windows uses `scripts/packaging/windows/vcpkg.json` at the pinned baseline,
MSVC-compatible Aravis/GLib/OpenCV, and the dynamic release CRT. The workflow
initializes the VS developer environment so `dumpbin` and the compiler are
available, then sets `CMAKE_TOOLCHAIN_FILE`, `VCPKG_INSTALLED_DIR`,
`VCPKG_TARGET_TRIPLET`, `CMAKE_PREFIX_PATH`, `PKG_CONFIG`, and `PKG_CONFIG_PATH`.
Do not mix MinGW-built OpenCV with the MSVC addon.

## Package contents and verification

Packaging first builds the Node and exact Electron native outputs, then the
renderer/main/preload/worker bundles. A native build error stops packaging.
`core` is copied into the isolated app as a real production package with all
exports and the exact Electron addon and sibling shared-memory reader.
It does not package the development workspace link or unrelated Node binaries.

`native-deps.py` inspects every selected `.node` binary, plus FFmpeg, recursively
collects its actual Mach-O/ELF/DLL dependencies and fails on unresolved/conflicting
library names. It verifies target architecture, rewrites macOS loader paths or
Linux ELF dependencies/RPATH (GLib stays a system library there), and signs changed Mach-O binaries ad hoc. Windows
DLLs are copied beside addon loaders. OS ABI libraries remain supplied by the OS.
Native libraries and core loaders are explicitly unpacked from ASAR. Icons and
native notices/data are under the app's Resources directory. Aravis uses compiled
GLib resources for its built-in GenICam/fake-camera XML; provider-installed
`share/aravis-0.8` and `share/genicam` runtime trees are copied when present.
Camera-specific XML continues to come from the camera through Aravis.

`native-manifest.json` records the complete collected closure, original hashes,
source paths, packaged locations and the [source of each component](./releasing.md#sources). Homebrew notices/receipts, Debian copyright
files, RPM license files, vcpkg notices and the explicit native notice directory are preserved under
`Resources/native/licenses`. App and npm dependency licenses are retained.
The MIT project license is included separately from third-party terms.

**A step that deletes or renames a core module runs `npm run package` as one of its gates**:
the smoke imports every module `core/package.json` exports, and only the package shows what
the bundle still asks for. `app/test/packaging-smoke.test.ts` compares the two lists.

`npm run package:verify` checks required worker/preload/renderer files, physical
native unpacking, icon presence and library resolution. It runs the packaged
Electron executable as Node from a temporary directory with a minimal PATH and
cleared development library paths. This imports core and each subpath, its reader,
USB, serialport, MCAP and the required TeleCanvas APIs. It does not enumerate or
open cameras, connect serial devices, enable MEMS or launch the application UI.
It also runs bundled FFmpeg `-version` and checks for forbidden nonfree builds.

FFmpeg is always resolved from `Resources/native/ffmpeg` first. macOS uses the installed
provider binary (`ffmpeg@8` in CI); Linux and Windows use the exact checksummed assets in
`ffmpeg-assets.json`. `FOVEA_FFMPEG_PATH` overrides both except on Windows. The pinned
builds are month-end FFmpeg-Builds releases, which that project keeps for two years:
move the pin before November 2028. Packaging fails unless the major version is the
validated one, `major` in `ffmpeg-assets.json` (8; last checked locally with 8.1.2), and
`provenance.json` records the exact version. Packaging rejects `--enable-nonfree`
and verifies all five encoder names offered by the export UI. The upstream
ffmpeg-static macOS ARM64 asset was deliberately excluded: its build enables
nonfree components. The provider binary, license output, build configuration and
encoder list are preserved. No runtime download or host FFmpeg installation is
needed by the resulting package.

## Distribution gates

These artifacts are unsigned local/CI review builds. Before a public release:

- Run each native target's CI build and hardware-free regression suite. A target
  entry in the matrix does not mean it has been built or tested.
- Test the installed package on a clean machine without Homebrew/vcpkg/development
  dependencies, and exercise actual acquisition/export separately with safe rig
  procedures. Import-only smoke cannot validate drivers, permissions or hardware.
- Preserve exact corresponding source archives, downstream patches and build
  recipes for LGPL/GPL libraries and FFmpeg, including provider dependencies.
  Included notices and source URLs alone do not complete source obligations.
  A release attaches the pinned Aravis/OpenCV archives and links the rest:
  [Sources](./releasing.md#sources).
- Configure signing/notarization credentials and confirm `appId` before a signed
  release: [Releasing](./releasing.md#signing).

## Local validation (2026-11-09)

Native Node 26.4.0 and Electron 41.2.0 ARM64 builds completed on macOS. The
packaged `.app` passed the import-only smoke from its final ASAR/unpacked layout,
including every core subpath and the shared-memory reader. The actual local
closure contains 159 binaries; bundled FFmpeg 8.1.2 executed successfully with
no host library search overrides. This used existing Homebrew OpenCV 4.13.0 and
Aravis 0.8.35; it does not validate the pinned lean-source CI recipe or other OSes.
Published TeleCanvas integration tests passed 6/6 and export tests passed 44/44.
