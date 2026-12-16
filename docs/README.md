# FoveaCam Duo documentation

FoveaCam Duo is a stereo camera rig that uses MEMS mirrors to steer its high-resolution views. The desktop app runs on Electron.

- [Manual](./manual/README.md) for setup, calibration, steering, tracking, recording, and playback.
- [Spec](./spec/README.md) for architecture, orchestration interfaces, the MCU controller, and application behavior.
- [Downloads](./downloads.md) for desktop packages and SHA-256 checksums.

## Develop the docs

From the repository root, run `npm --prefix docs ci` once, then `npm run docs:dev`.
VitePress serves the site at [http://127.0.0.1:8080/](http://127.0.0.1:8080/)
and accepts `dev.z-yx.net` as the tunnel's Host header.

Store round notes under `docs/internal/YYYY-MM-DD-slug/`. The first heading in
`index.md` summarizes the round and names its sidebar group. Include the original
instructions and an itemized account of the changes on that page. Add one
Markdown file per delivered feature alongside the index and link to supporting
reports in a subdirectory. VitePress adds each round to the **Rounds** menu and
lists its feature pages in the internal sidebar during development.
Add a numeric `roundNavOrder` to a nested category's `index.md` frontmatter to
include that category and its feature pages in the round sidebar.

Git ignores `docs/internal/`. Run `npm run docs:build` for the public GitHub Pages
site at `/FoveaCamApp/`. The public build excludes internal pages, previews, and
assets. See `scripts/docs/README.md` for staging desktop downloads.
