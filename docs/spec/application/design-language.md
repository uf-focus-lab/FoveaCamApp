# FoveaCamApp — Design Language

> The principles below guide current renderer work. The component and palette inventory records the earlier design survey. Use `app/src/tokens.css` for current shared values.

Context that shapes every judgement below: this is an **Electron control app run in a
dark-room lab rig**. Operators glance at it from a distance, in low ambient light, while
handling hardware. Glare control, glanceability, and *visible* error state matter more
than polish.

## Principles

1. **Realtime feedback**: interactive elements give INSTANT visual cues on
   hover/interaction. No perceptible lag between input and visual response.
2. **Snap over smooth**: transitions are kept minimal on the critical control
   path — state changes snap. A transition is allowed only when genuinely
   necessary (e.g. disambiguating what moved) or when the element is NOT on a
   critical control path (decorative/peripheral surfaces).
3. **Layout stability**: a component's CONTENT changing must not trigger
   layout reflow — reserve space (fixed/min dimensions, `ch`-sized numeric
   fields, visibility over conditional mount) so live telemetry, state badges,
   toggling controls, and appearing overlays never shift their neighbors.
4. **Icon-only title bars**: buttons in a window's title
   bar NEVER use text labels — always icon only, with a clear `title=`
   tooltip naming the action (the tooltip is the only label, so it must be
   explicit). The shared idiom is AppWindow's `icon-button` + the
   `app/src/windows/icons.ts` set — reuse/extend it; keep hit targets at
   the established size. Labeled controls elsewhere (panel headers, drawers,
   launcher) are unaffected.
5. **Borderless inline controls**: inline interactive
   elements — buttons, control shells, toggles, `<select>`s embedded in a bar
   or panel — carry **no always-visible border or outline** at rest.
   Interactivity reads as a **faint element background** (`--tint-2`) that
   darkens on hover and strengthens on active/pressed (`--tint-3`/`--tint-4`);
   in a dark theme the wash lightens rather than darkens. Two carve-outs stay:
   **`:focus-visible` outlines** (keyboard a11y — never removed) and **primary
   / destructive emphasis**, which is carried by a **solid fill**, not a border
   (e.g. a danger button is a filled red, not a red-bordered ghost).
   **Accepted exception — MirrorLink's Sync Windows checkbox**
   (`app/modules/mirror-link/ScanPatternPane.vue`): the owner explicitly asked
   for a real native checkbox there, so its unchecked resting border is the
   native control's. Checked, it still takes the accent as a fill
   (`accent-color`). This is a recorded one-off, not a precedent: other on/off
   controls stay borderless selectors.
6. **Discoverable interaction**: controls must communicate how to use them through
   their shape, icons, handles, cursors, and visible interaction states. Omit
   on-screen instructions that repeat these cues and skip ornamental copy. Keep
   necessary control labels, units, and status, and give icon controls accessible
   names and concise tooltips.
7. **Graphical controls and feedback**. Show camera geometry in the image,
   trends in plots, and steering targets as draggable handles. Omit annotations
   by default. Keep visible text for necessary labels, units and actions.
   Put concise failure reasons inside the instrument's empty space. Keep
   routine status and instrument identification out of dedicated rows.

---

## 1. Foundations (global)

| Aspect | Value | Source |
|---|---|---|
| Global font | `"Cascadia Code", "Courier New", Courier, monospace` | `app/src/index.css:2` |
| Global text color | `white` | `app/src/index.css:3` |
| App background | `#222` | `app/src/index.css:34` |
| Canvas/stream backdrop | `black` | `app/src/index.css:51` |
| Box model | `box-sizing: border-box` on `*` | `app/src/index.css:6` |
| Responsive width var | `--element-width` 40vw / 90vw at 800px breakpoint | `app/src/index.css:21-31` |

Shared color roles, type sizes, spacing and heights are defined in `app/src/tokens.css`; the root text is 12 px (`--fs-body`). Use semantic custom properties such as `--text-muted`, `--danger` and `--font-mono` for new UI.

### Camera role colors
`app/lib/camera-config.ts:20-24`
```
THEME = { L: "cyan", C: "orange", R: "greenyellow" }   // named CSS colors
ROLE  = { L: "Left Fovea", C: "Center Wide", R: "Right Fovea" }
```
Consumed by `UiCameraMark` and threaded into `StreamView`/`FrameView` via a
`theme` prop → `--theme` custom prop → `outline: 2px solid var(--theme, gray)`. This is the
one genuinely reusable, semantically-named color contract in the codebase. Its reach is
**partial** — see §7.

### Component-local custom properties
The components below also define local properties for role colors and layout.

| Prop | Meaning | Defined in |
|---|---|---|
| `--theme` | role/accent color for a component | `FrameView.vue:208`, `calibrate-intrinsic/index.vue:284` |
| `--color` | active/reactive color (launcher buttons) | `WelcomeWindow.vue:183`, `calibrate-extrinsic/index.vue:363` |
| `--size`, `--offset`, `--opacity`, `--p` | geometry/animation locals | various |

Note the **`--theme` vs `--color` split for the same "accent color" idea** is itself an
inconsistency: the intrinsic buttons key off `--theme`; the
welcome launcher keys off `--color`. A component can't be dropped next to
another and inherit its accent.

---

## 2. Palette survey

~180 distinct hex literals; the frequency leaders are the neutral ramp. Grouped by the
*semantic role the code uses them for* — the multiple hexes per row are the core finding.

### Neutrals (structural) — reasonably coherent
| Role | Values seen | Where |
|---|---|---|
| Window/titlebar bg | `#111` | `TitleBar.vue:168`, `calibrate-intrinsic:319` |
| App/panel bg | `#222` | `index.css:34`, `NavBack.vue:41`, panels |
| Panel bg (alt) | `#1a1a1a`, `#161616` | `WelcomeWindow.vue:307`, `ErrorBoundary.vue:209` |
| Divider/border | `#333`, `#444`, `#666` | titlebar border `#222`, panel border `#333`, select outline `#666` |
| Muted text | `#666`, `#777`, `#888`, `#999`, `#aaa`, `#bbb`, `#ccc`, `#ddd` | pervasive — an 8-step grey text ramp with no names |
| Alpha whites | `#fff1`…`#fff8` | hover/border/overlay tints, pervasive |

The greys are *internally consistent enough* (`#111` chrome / `#222` surface / `#ccc`–`#eee`
text) that they read as an implicit ramp — they just have no names, so every file re-picks a
rung by eye.

### Accent / focus / interactive blue — **fragmented**
| Value | Where | Note |
|---|---|---|
| `#08c` | `TitleBar.vue:202` (active), `calibrate-intrinsic:284` (primary button) | the closest thing to a "primary" |
| `#0af` | `SaveControls.vue:176`, `RecordControls.vue:132` (focus-within), `Sparkline` default `:22`, welcome launcher `:183` | second blue |
| `#08f` | scattered | third blue |
| `#00aaff` | `ViewerWindow.vue:112` | fourth blue (series palette) |
| `#3498db` / `#2980b9` | `ErrorBoundary.vue:150,153` | **foreign Flat-UI blue, used nowhere else** |

### Success / "done" / OK green — **fragmented (a standing vocabulary exists)**
| Value | Where |
|---|---|
| `#080` | `RecordControls.vue:184`, `SaveControls.vue:265`, `SnapshotOverlay.vue:138`, extrinsic capture button |
| `#0f0` | `disparity-scope:302`, `calibrate-intrinsic:166` (marker fills) |
| `#4caf50` | `ProgressMonitor.vue:107` (**the standing progress "done" color**) |
| `#8f8` | `RecordButton.vue:216` (fps ok) |
| `#575` | `RecordButton.vue:227` (drops-ok) |
| `#3a3` | `WelcomeWindow.vue:292` (connected dot) |
| `#36d16f` | `ViewerWindow.vue:112` (series) |

Seven greens for "good". There is a standing progress vocabulary
(dimmed→bright→green-done); ProgressMonitor implements it with `#4caf50`, but nothing else
in the app shares that green.

### Error / stop / danger red — **most fragmented**
| Value | Where |
|---|---|
| `#a00` | `RecordControls.vue:187`, `SaveControls.vue:267`, extrinsic delete button |
| `#f33` | `RecordButton.vue:154` (recording blink) |
| `#f66` | `RecordButton.vue:224`, extrinsic delete text `:399`, drops |
| `#f56` | `ProfilerWindow.vue:623,645`, `GraphPanel.vue:107` (alarm) |
| `red` (keyword) | `SaveControls.vue:178`, `RecordControls.vue:136` (invalid outline) |
| `#e74c3c` | `ErrorBoundary.vue:88,128,210` (**foreign Flat-UI red**) |
| `#c0392b` + `#ff9b8f` | `SessionStatus.vue:56-57` (**a third distinct error scheme**) |
| `#a33` | `WelcomeWindow.vue:290` (disconnected dot) |
| `#ff0` (yellow) | `SaveControls.vue:151`, `RecordControls.vue:150` (invalid-path text) |

### Warning / amber
`#fa0` (welcome/viewer/profiler accents, `theme="#fa0"` multi-fovea), `#ffb000`,
`#ff7a35` — a loose amber cluster, less contended than green/red.

### Series / categorical palettes (multiple, unrelated)
- `ViewerWindow.vue:112`: `#00aaff, #ffb000, #36d16f, #ff5b8a, …`
- `multi-fovea/index.vue:45`: `#ffb000, …`

---

## 3. Typography & iconography

- **Font:** monospace everywhere. Global `Cascadia Code` stack. But the stack is
  **re-declared as a raw string literal** in at least 6 places instead of inheriting:
  `StreamView.vue:293`, `FrameView.vue:481`, plus `font-family: monospace`
  (13×) and `font-family: inherit` (13×) as a third convention. `ErrorBoundary.vue` uses a
  *different* stack — `"Consolas", "Monaco", "Courier New", monospace` (`:130,217`).
- **Sizes:** all relative (`em`/`rem`), no scale. Recurring: overlay/label `0.8em`,
  titlebar `fontSize = height * 0.4` (`TitleBar.vue:84`), headings `1.4rem`/`2rem` ad hoc.
- **Monospace telemetry:** records/overlays/matrices lean on `white-space: pre` +
  `padEnd` column alignment (`FrameView.vue:200-201`, StreamView overlay, `Matrix.vue`,
  RecordButton tooltip). This is a genuine, consistent idiom: **aligned monospace tables for
  live numbers.**
- **Iconography — three parallel systems:**
  1. **FontAwesome** (`@fortawesome/vue-fontawesome`): `faCircle`, `faXmark`, `faSave`,
     `faTrash`, `faExpand`, `faCamera`, `faTelevision`, `faChartLine` — the "real" icon set,
     used in title bars, record/save controls, stream expand.
  2. **Hand-rolled inline SVG**: `ErrorBoundary.vue` warning circle,
     `Loading.vue` 7-dot spinner.
  3. **HTML entities / glyphs**: ProgressMonitor `&#10003;` (✓ done), `&#9203;` (⏳ pending),
     `&times;` dismiss (`ProgressMonitor.vue:26,33,34`); TitleBar connector `-`.
- **Camera marks:** `UiCameraMark` is the letter of a camera in its colour everywhere: bare beside
  words and numbers, `boxed` where it stands for the camera itself, `solid` over a picture.

---

## 4. Spacing & layout

Every pixel shows data or separates two things that must be separated. Spare room goes to pictures, not to a padding.

| Token | Use |
| --- | --- |
| `--sp-2` | between rows of one group |
| `--sp-4` | label to control, control to control, either side of a line |
| `--sp-6` | text to the edge of its own control |
| `--sp-8` | panel padding, page margin, tile gutter |
| `--sp-12` | between sections that no line separates |
| `--w-label` 80, `--w-label-wide` 112, `--w-select` 100, `--w-choice` 112, `--w-number` 64, `--w-slider` 240 px | the lanes of a `UiRow`: label (the wide one for a window with long labels), who sets the value, a choice, a number, the slider at most |
| `--w-table-max` 720 px | a table or a list of read-outs, from a name to its last value |
| `--w-short` 48, `--w-slider-min` 160, `--w-picture-min` 160 px | a small box; the least width of a slider and of a picture |
| `--h-control` 22 px | every control; only `app/src/ui` sets it |
| `--h-page-bar` 30 px | the band under the title bar: a control, 4 px above and below it, its line included |
| `--h-row` 18 px, `--h-table-row` 14 px | a label with its read-out; a row of a table |
| `--h-caption` 20 px | a tile's caption, a panel's title, the smallest mouse target |
| `--fs-label` 11, `--fs-body` 12, `--fs-title` 13 px | labels, units and status; values, controls and captions; titles. `--fs-xs` is for plot ticks only |

The library caps its own widths, so no page sets them: a button, a segmented control and
a number at `--w-slider`, a text or path field at twice that, a select at its longest option between the two. What is left over goes to pictures,
pads and plots, or stays margin beside a left-aligned block.

What a word is decides its size, weight and colour. The classes are in `app/src/ui/text.css`; the library applies them, and a page uses the class where it writes the words itself.

| Role | px / weight / colour |
| --- | --- |
| `text-heading` | 13 / 600 / `--text` |
| `text-subheading` | 11 / 600 / `--text-muted` |
| `text-caption` | 12 / 400 / `--text-muted` |
| `text-label`, `text-unit`, `text-status` | 11 / 400 / `--text-muted` |
| `text-value` | 12 / 400 / `--text` |
| `text-cell`, a number in a table of 14 px rows | 11 / 400 / `--text-strong` |

A state (`--ok`, `--warn`, `--danger-text`), a camera's colour, or `--text-faint` for what is absent may take the place of the colour. A unit after a space is a unit; a degree or percent sign belongs to its number. The weights are `--fw-text` 400, `--fw-control` 520 and `--fw-strong` 600.

A window whose first row is no picture's caption has one band under its title bar, a `UiPageBar` (the Viewer's is 22 px, for its pictures); `UiTabs` stands at the same height. A value stands at the left of its lane, beside its label. The action that starts the work of a page is `primary`; while it runs, the button that stops it takes its place as `running`, outlined in the text colour. The actions of a camera's column share its width (`.action-row`).

What deletes for good asks first (`ConfirmPopover`, `danger`). Its button is muted until its row is selected, pointed at or focused, and red then: the page sets `--ui-danger` on the row. Where it stands alone, it is muted until pointed at. Going back to an earlier state (Revert) counts: it gives up what is in force.

A row of a label, its control and its value is a `UiRow`; a group of rows is a `UiPanel`, whose title is the one heading: sentence case, no rule. A choice among buttons is a `UiSegmented`: what is chosen has the grey fill; a pressed `UiButton` is a single thing switched on. Text over a picture is 11 px at any size of the tile (`useOverlayUnits`). Rows that repeat the same labels in neighbouring columns share one pitch (`aligned` on a read-out that stands beside a control). What is left over stays one block at the bottom of the page. The title bar is 32 px (`TITLE_BAR_HEIGHT` in `app/lib/windows.ts`). 

`scripts/check-spacing.mjs`, a stage of the gate, fails on any other length in a margin, padding, gap, offset, radius, font size, size, grid track, variable or inline style, on a margin, padding or gap that is a sum or a multiple of steps or takes a height or a width, on a multiple of a width, on a `var(` in a media or container query, on `--fs-xs` away from the numbers of an axis, on a width token that fewer than four files use, and on a page that draws its own control or sizes or restyles one of `app/src/ui`. The height of a row and a line is a token at any size; widths, squares and icons under 20 px are marks, and sizes in `ch` count characters. A bar that stands over a page is reserved under its own name (`--foot`, `--top`, `--bar`). The script names each plot that has its own size by its selector, and the widths where a page or a container turns over. There is no list of exceptions. The survey below describes the pages before these values.

In a drawer every row, a panel's title and a read-out included, stands on one 24 px pitch, and a drawer is as high as its controls: a text box or a list in it takes the height that they set.

- **Unit soup, but with a dominant idiom:** horizontal rhythm is overwhelmingly `ch`
  (monospace-column-aware — `0.5ch`, `1ch`, `0.8ch` for gaps/padding), vertical rhythm is
  `em`/`rem`. Widths use `ch` for text fields (`min-width: 40ch`), `vw` for panels
  (`max(30vw, 20ch)`). This `ch`-first convention is actually a *strength* for a monospace
  app and is fairly consistent.
- **The dominant app layout: split view.** Nearly every calibrate/control module renders a
  `.view` with a **left stream area (`#111`) + right control panel (`#222`, `border-left:
  2px solid #333`, `padding: 1rem`)**: `calibrate-intrinsic:306-361`, mirrored in
  `disparity-scope`, `calibrate-drift`, `calibrate-extrinsic`, `manage-cameras/CameraConfig`,
  `manual-control`. **Each module re-implements this `.view/.left/.right` CSS locally** — it
  is a de-facto layout component that was never extracted.
- **`HorizontalDivision`** (`app/src/layouts/`) is the one real layout primitive, a
  draggable splitter, used by `playground` and the capture preview. Most modules
  ignore it and use a plain flex `.view`.
- **`camera-row.css`** (`app/src/layouts/`): three equal, top-aligned columns of a picture over a
  pad or a second picture, 8 px apart, as large as the page's width and height allow; the pads take the height left. A page gives only
  what stands besides a picture and its pad (`--pad-column`) and besides two pictures (`--picture-column`; with `--beneath: .66` a pad alone stands under every picture, and the pictures are larger for it), and
  the height of its open drawer (`--drawer`), so a drawer covers nothing. A pad is at most as wide as its picture; its
  read-outs stand in 14 px lanes.
- **Scroll containers:** `overflow-y: scroll` (forces a track even when unneeded) appears in
  records lists (`calibrate-extrinsic:384`) alongside `overflow-y: auto` elsewhere — mixed.
- **`UiRow`** is the row and **`UiPanel`** the panel of every page: label, mode, control and value
  stand in the lanes of `tokens.css`. No page styles a control or sets its height:
  `scripts/check-spacing.mjs` fails the gate for either, and for any length off the tokens.

---

## 5. Component catalog

Reusable set under `app/src/components/**` (+ inputs/layouts/record/capture). "Theming hook"
= how a caller recolors it.

| Component | Role | Props / slots | Theming hook | Notes / duplication |
|---|---|---|---|---|
| `StreamView` | ring or picture → canvas + overlay + expand | `feed, mat, other, stages, theme, title, footnote, inspector, projectable` | `theme`→`--theme` outline | wraps `FrameView`; forwards all slots; projection button implicit — the feed carries its stream address (`FrameFeed.source`) |
| `FrameView` | canvas of the [frame surface](../orchestration/frame-surface.md), drag/mouse, projection btn | `feed, mat, other, stages, theme, title, footnote, info, projection` | `theme`→`--theme` | **carries orphaned `.no-stream`/`.stream-info` CSS** that StreamView also duplicates (dead in both) |
| `FrameOverlay` / `Overlay` | glass overlay panel + title-bar overlay host | slot; `Overlay` exports an `overlay` singleton ref | — | overlay-toggle button styling mirrored ad hoc |
| `UiRow` / `UiPanel` / `UiTabs` / `UiTextField` | row, panel, the sections of a window, one line of text | see `app/src/ui` | `--ui-*` | the form system |
| `UiCameraMark` | L/C/R mark | `role, boxed, solid` | via `THEME[role]` | the only camera mark |
| `UiPageBar` | band under the title bar | `as, wrap`, slot | — | the only such band; `UiTabs` has its height |
| `RangeSelect` / `RangeSlider` | Numeric range input | See [shared UI](./shared-ui.md) for the slider contract | `color` | `components/RangeSelect` and shared `app/src/ui/RangeSlider.vue` |
| `Matrix` | numeric matrix table | `mat, round` | `#ccc`/`#eee` borders (hardcoded) | monospace right-aligned cells |
| `PosPad` | 2D XY pad (voltage/angle), drag | `pos, color, unit, lim, digits, step` | `color` | `UiPosView` of the library |
| `NavBack` | back arrow bar | slot; `back` event | `UiButton`, quiet | |
| `TitleBar` | window chrome + actions slot + overlay host | `title, subtitle, homeButton` | `#111`/`#333`/`#08c` | fullscreen-aware; drag regions |
| `ProgressMonitor` | spin-up step overlay | `items`; `close` event | dimmed/bright/`#4caf50` | **the standing progress vocabulary lives here only** |
| `RecordButton` + `RecordControls` | record toggle + destination popup | via `current_recording` | `#080`/`#a00` action buttons | `button.action` CSS **duplicated verbatim** with `SaveControls` |
| `SaveControls` (capture) | save destination, format and Save/Discard icon buttons | `capture` | `#080`/`#a00`, `#0af` focus | see above duplication |
| `SessionStatus` | session `status.error` banner | `name` | `#c0392b` scheme | **its own error palette** |
| `ErrorBoundary` | crash catcher (component errors) | slot | `#e74c3c`/`#3498db` | **foreign Flat-UI palette; only crash surface** |
| `Loading` | full-window spinner | — | `#222` bg | 7-dot SVG spinner |
| `Sparkline` | inline trend line | `values, max, color` | `color` default `#0af` | canvas |
| `Controller`, `Drawer`, `InlineSelect`, `Line2D`, `FrameCursor`, `MarkerTargetInputs`, `RemoteCanvas`(+`Teleport`,`Splash`) | misc app-specific | — | — | RemoteCanvas = projection teleport |
| `graphics/*` (`Checker`, `CrossHair`, `Marker`, `StereoFrameGuide`) | SVG frame annotations | — | — | overlay glyphs on streams |
| Window shells: `AppWindow`, `DebugWindow`, `ProjectionWindow`, `ViewerWindow`, `WelcomeWindow`, `ProfilerWindow` | per-class chrome | `appId`/`session`/`kind` | — | see §6 |

**Where modules hand-roll what a component already provides:**
- Buttons: at least **8 independent button implementations** (see §8) — no `<Button>` exists.
- The left/right split view (§4) — no `<SplitView>` exists; ~6 copies.

---

## 6. Window classes & chrome

| Class | Shell | Chrome | Bg | Distinguishing |
|---|---|---|---|---|
| App | `AppWindow.vue` | `TitleBar` with actions (RecordButton, capture, RemoteCanvas, profiler, Controller); `home-button` title | `#222` | hosts `SessionStatus` + `ProgressMonitor` + `ErrorBoundary` |
| Debug | `DebugWindow.vue` | `TitleBar` **no actions**, no home button | `#222` | thin; `.notice #888` empty state |
| Projection | `ProjectionWindow.vue` | minimal | black | fullscreen stream |
| Viewer | `ViewerWindow.vue` | own chrome | dark | recording playback, own series palette |
| Welcome | `WelcomeWindow.vue` | launcher grid, connection dot (`#3a3`/`#a33`) | `#222`/`#1a1a1a` | app launcher cards keyed `--color` `#0af`(prod)/`#f6f`(dev) |
| Profiler | `ProfilerWindow.vue` | `TitleBar` + `SnapshotOverlay` | dark | graphs, `#fa0`/`#f56` alarm colors |

Title-bar **icon buttons** are re-implemented in `AppWindow.vue:155-175` (`.icon-button`)
with a comment saying it *mirrors* `Overlay.vue`'s `.overlay-toggle` — i.e. copy-to-match,
not shared.

---

## 7. Interaction & state patterns (inventory)

- **Hover-reveal controls** (consistent idiom): ProgressMonitor `×` hidden until overlay
  hover (`ProgressMonitor.vue:71,80`); StreamView/FrameView outline + title-color only on
  container hover (`FrameView.vue:427,471`); expand button `opacity 0.5→1` on hover
  (`:408`); record tooltip only while recording+hover (`RecordButton.vue:83`). Good for
  glare reduction; **also means clickable things are invisible until hovered**.
- **Disabled state:** dominant convention `opacity: 0.5` + `cursor: not-allowed`
  (RecordButton, SaveControls, AppWindow icon-button). But calibrate buttons instead go
  **transparent bg + `#666` outline/text** (`calibrate-intrinsic:297-302`) and extrinsic uses
  `opacity 0.5 + saturate(0.2)` (`:373-376`). Three disabled looks.
- **Focus state:** `1px solid #0af`
  (Save/RecordControls) vs browser default elsewhere. No global `:focus-visible` policy.
- **Active/pressed:** `outline: 2px solid #08c` (TitleBar), `transform: scale(0.98)`
  (ErrorBoundary), `filter: brightness(1.2)` (action buttons). Three idioms.
- **Drag surfaces:** `UiPosView` (XY pad);
  `FrameView`; both send [once per frame](./shared-ui.md#continuous-input);
  `HorizontalDivision` splitter; TitleBar `-webkit-app-region: drag` strips.
- **Keyboard accelerators:** Cmd/Ctrl-R → recorder trigger (`RecordButton.vue:20-48`);
  Cmd/Ctrl-S → toggle capture window (`AppWindow.vue:80-85`); Enter → start/save in
  Record/SaveControls; Esc → overlay dismiss (via Overlay host). No central keymap or
  discoverability surface.
- **Live telemetry readouts:** aligned monospace tables (RecordButton tooltip, StreamView
  inspector overlay Ctrl+Shift+I, Matrix, Sparkline). Consistent and good.
- **Progress/spinners — three implementations:** ProgressMonitor CSS border-spinner
  (`:121`), `Loading.vue` 7-dot SVG spinner, record-blink keyframe (`RecordButton.vue:164`).

### State-color vocabulary (the standing one + drift)
Standing progress vocab: **pending = dimmed (`#777`) → active = bright
(`#eee`) → done = green (`#4caf50`)** (`ProgressMonitor.vue:98-108`). Elsewhere the same
three-state idea is expressed with different colors: disabled-dim→enabled-bright, connected `#3a3`/disconnected `#a33` (welcome).
The *concept* is consistent; the *palette* is not.

### Error surfacing — three disconnected surfaces (the crux)
1. `SessionStatus.vue` — renders `status.error` as a red banner (`#c0392b`), `role="alert"`.
   Only shows if a session sets `.error`.
2. `ErrorBoundary.vue` — catches **Vue component render errors** only, full-screen Flat-UI
   panel with stack trace + "Try Again".
3. **A process/orchestrator crash shows nothing** — no boundary catches an orchestrator-side
   death; the app just goes blank/stale.

---

## 8. Explicit inconsistency list (cited)

**Semantic-color drift (same role, different hex):**
1. **Error red = 8 values:** `#a00` (`RecordControls.vue:187`), `#f33`
   (`RecordButton.vue:154`), `#f66` (`RecordButton.vue:224`), `#f56`
   (`ProfilerWindow.vue:623`), `red` (`SaveControls.vue:178`), `#e74c3c`
   (`ErrorBoundary.vue:88`), `#c0392b` (`SessionStatus.vue:56`), `#a33`
   (`WelcomeWindow.vue:290`).
2. **Success green = 7 values:** `#080`, `#0f0`, `#4caf50`, `#8f8`, `#575`, `#3a3`, `#36d16f`
   (cites in §2).
3. **Accent/focus blue = 5 values:** `#08c`, `#0af`, `#08f`, `#00aaff`, `#3498db`
   (cites in §2).
4. **Invalid-input signalled two ways at once:** red outline **and** yellow `#ff0` text
   (`SaveControls.vue:151,178`; `RecordControls.vue:136,150`) — yellow usually means
   *warning*, not *invalid*.

**★ MOST DAMNING — `ErrorBoundary.vue` uses a palette that appears nowhere else in the app.**
The Flat-UI set `#e74c3c` / `#3498db` / `#2980b9` / `#c0392b` (`ErrorBoundary.vue:88,150,153`)
and a *different monospace font stack* (`:130,217`) mean the **one surface an operator sees
when something has broken** looks like it belongs to a different application — in a dark lab
this is exactly the moment the UI must read as "ours, and this is bad." Compounded by
`SessionStatus` inventing yet a *third* error scheme (`#c0392b`/`#ff9b8f`), the app has no
recognizable "error" identity.

**Duplicated component logic:**
5. `button.action { .green #080 / .red #a00 }` is **copy-pasted** between
   `RecordControls.vue:171-196` and `SaveControls.vue:254-280` (near-identical).
6. Left/right split-view CSS re-implemented per module (`calibrate-intrinsic:306-361` and
   ≥5 peers) — no shared `SplitView`.
7. Title-bar icon-button CSS re-implemented in `AppWindow.vue:155` with a comment admitting
   it mirrors `Overlay.vue`'s `.overlay-toggle`.
8. ≥8 independent `<button>` styles: RecordControls/
   SaveControls `.action`, ProgressMonitor `.dismiss`, ErrorBoundary `.primary`,
   RecordButton `.record-toggle`, FrameView `.fullscreen`, TitleBar `.home-button`,
   calibrate-intrinsic/extrinsic module buttons. **No `<Button>` component exists.**

**Token / convention drift:**
9. Accent custom-prop named `--theme` in some components, `--color` in others (§1) — breaks
   drop-in inheritance.
10. Font stack re-declared as a literal string (`StreamView.vue:293`, `FrameView.vue:481`) and a *different* stack in `ErrorBoundary.vue` — no font token.
11. Three disabled-state looks, four active-state looks, two focus-ring colors (§7).

**Dead / orphaned style:**
12. `StreamView.vue:258-274` carries `.no-stream` / `.stream-info` / `.no-stream-text` CSS
    for markup that lives in `FrameView` under **different** class names (`.no-frame`), so
    both the StreamView copy and the FrameView original are partly dead/duplicated.
