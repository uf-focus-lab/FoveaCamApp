# Desktop downloads for the docs

Use a directory containing final, verified desktop packages. For a verified
unpacked macOS build, archive the app with:

```sh
ditto -c -k --sequesterRsrc --keepParent /path/to/FoveaCam.app \
  /path/to/packages/FoveaCam-Duo-0.1.0-20261121-mac-arm64.zip
```

Generate a manifest by listing the exact deliverables and their build date.
Staging verifies size and SHA-256, publishes checksum files, and replaces the
previous staged set. List all packages you want the site to offer.

```sh
node scripts/docs/downloads.mjs manifest /path/to/packages 2026-11-21 \
  FoveaCam-Duo-0.1.0-20261121-mac-arm64.zip
node scripts/docs/downloads.mjs stage /path/to/packages
npm --prefix docs ci
npm --prefix docs run build
```

For a release that combines builds from different dates, combine the generated
manifest entries into one `foveacam-downloads.json` array before staging it.
Supported targets are macOS arm64 (`.dmg`, `.zip`), Linux x64 and arm64
(`.tar.gz`), and Windows x64 (`.exe`, `.zip`). Staged packages and checksums
are copied to `docs/.vitepress/dist/downloads/` at build time.

The published site stages nothing: a Pages site is limited to 1 GB, so its download page
links to the GitHub release. Staging is for local docs previews.
