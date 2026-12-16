# FoveaCam Duo app icon

`icon.svg` is the editable vector source for Focus Triad: three equally sized
blue glass camera lenses share a horizontal centerline, framed by short metal
focus brackets on a deep slate tile. Bright optical rims and clear dark
apertures keep the lenses readable at small sizes and on dark interfaces.
The tile has a 96px transparent margin on the 1024px canvas so macOS can display
it directly without another rounded backing plate.

From the repository root, run `npm --workspace app run icons:generate` after
editing the SVG. The pinned `@resvg/resvg-js` renderer generates:

- `icon.png`: 1024px master and runtime icon on macOS/Linux.
- `icon.ico`: seven real PNG representations from 16px through 256px for Windows.
- `icon.icns`: standard and Retina representations through 1024px for macOS.
- `icons/*.png`: individual sizes for Linux desktop integration.

These generated assets are checked in. Packaging consumes them directly and does
not depend on a network service, macOS command-line tools, or an image editor.
`icon.psd` is the older hardware-render artwork, retained as a historical source.
