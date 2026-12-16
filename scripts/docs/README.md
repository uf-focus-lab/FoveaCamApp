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

GitHub Pages builds can read the same manifest and packages from a GitHub
Release. Use hyphens in release asset names (e.g. `FoveaCam-Duo-…`), generate
the manifest with the final filenames, and include `foveacam-downloads.json`
with the packages in the release. Set the repository Actions variable
`FOVEA_DOCS_DOWNLOADS_RELEASE` to that release tag. Docs rebuilds use the
configured tag and fail if its manifest or packages can't be verified. An
unset variable on a clean checkout produces a docs-only build.
