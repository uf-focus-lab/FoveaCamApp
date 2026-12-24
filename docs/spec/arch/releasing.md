# Releasing

1. Set `version` in `app/package.json` (`4.4.0`, or `4.4.0-rc.1` for a prerelease) and commit it to `master`.
2. Optional: run the **Release** workflow by hand with the tag you plan to use. It builds, checks and collects the assets, and publishes nothing.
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
| `FoveaCam-Duo-<version>-third-party-notices.tar.gz` | Licenses, FFmpeg provenance, provider package versions, Aravis source |
| `SHA256SUMS.txt` | Checksums of all assets |
| `foveacam-downloads.json` | Input for the docs download page |

The release text comes from `scripts/packaging/release-notes.md`. Installed apps learn of the
release through their [update check](../application/windows.md#update-check). To offer the
bundles on the docs site, set the repository variable `FOVEA_DOCS_DOWNLOADS_RELEASE` to the
tag and rerun the docs workflow.

Before the first release, settle the [distribution gates](./packaging.md#distribution-gates).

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
