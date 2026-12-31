# Shared UI components and window behavior

The [design language](./design-language.md) defines interaction and styling rules. Shared Vue components live in `app/src/ui/` and `app/src/components/`. Their hosts own window lifecycle and application commands.

For numeric plots and spatial readouts, the [chart design specification](./chart-design.md) defines shared axes, measured samples, direct manipulation and live inspection. The [migration table](./chart-design.md#migration-by-instrument) covers production instruments and the component studies.

| Component | Contract |
| --- | --- |
| `WindowChrome.vue` | Arranges the title, optional subtitle and home button, leading controls, toolbar, and overlay. The home button emits `back-to-home`. The Electron title-bar adapter supplies native drag regions and spacing for the operating system's controls. The browser host uses the same chrome for its viewport-managed windows. |
| `WindowControls.vue` | Presents named close, minimize, and maximize or restore buttons. The buttons emit intent. The host owns focus, placement, state transitions, and disposal. |
| `UiRow.vue` | A label, its control (default slot) and its `value`. Without a control it is a read-out, 18 px high instead of 22. Lanes from tokens: the label, a `mode` slot for who sets the value, the control, the value, packed from the left: a value stands beside its label at any width. A select in the control lane has one width. `aligned` puts a read-out on the pitch of the rows with controls; a window with longer labels sets `--w-label: var(--w-label-wide)`. `inline` drops the label's lane for rows side by side; `press` passes a click on the label to the control. A `mark` slot stands beside the label. |
| `UiPageBar.vue` | The band under the title bar: 30 px with its line, controls 22 px high. `wrap` allows a second row in a narrow window. |
| `UiEmpty.vue` | A glyph and two or three words in the middle of an area with nothing to show. |
| `UiCameraMark.vue` | A camera's letter in its colour, its name as the tooltip: bare, `boxed`, or `solid` over a picture. |
| `UiPanel.vue` | A group of rows: 8 px padding, rows 2 px apart, an optional 20 px `title` row with a `head` slot, and with `line` a line below it instead of a gap. No border, tint or radius. `hint` is the title's tooltip. Panels placed in a `Drawer` (`app/src/components`) are its columns, at most 256 px wide; the drawer is as high as they are, up to 40 % of the window, and reports its height so that the page makes room. |
| `RangeSlider.vue` | Emits numeric value updates through `v-model`. Supports bounds, steps, readout precision, disabled state, optional drag detents, and step-aligned tick marks. A supplied `neutral` anchors the fill and enables reset. Marks keep 8 px between them, detents first; the cursor alone crosses the whole track, whole at both ends, and passes behind the label and the value: each glyph keeps a rim in the colour of the track (`--surface` names what the slider stands on). A press anywhere on the track drags, the read-out included; on an `editable` slider a click on the read-out that does not move, Enter or a digit opens the editor. `entry` gives the text of the read-out and what the editor sets, for a value in other units than the track. |
| `UiDial.vue` | Edits a full-turn angle with an optional numeric readout. Pass `neutral` in the dial's native units to enable reset. |
| `UiLinkToggle.vue` | Whether an edit of one side sets the other too: one 22 px link icon everywhere, in the line between the two columns, on the first row it links. `label` names the sides where there are no columns. |
| `ConfirmPopover.vue` | The one question before something is deleted or reset for good: a red trigger, last in its row, and the action again in a popover. `labelled` says the action beside the icon. What can simply be done again asks in place instead, on the second press (`useArmed`). |
| `FrameView.vue` and `StreamView.vue` | Use the original frame canvas, hanging captions, overlay slots, and native fullscreen action. Addressable streams wire the project action to their projection descriptor. StreamView consumes stream payloads and delegates frame rendering to FrameView. A right click or the caption button opens the [tile menu](./camera-controls.md#tile-menu). |
| `InlineSelect.vue` | Presents an editable selection in the established inline text style. Use it where the original interface presents a text-style selector. |

Every icon-only control has a `title`. `UiToggle` uses its label; pass a `title` where the row around it has one, since the inner tooltip hides the outer.

Title-bar icons share one idle tone and a 24 × 24 px target (`TitleBarButton`). The icons that only one app has, and **Reset**, stand at the left end of the group, so the shared ones keep their places in every app. **Reset** stands apart from the buttons that open something, and its `title` names what returns to its default (`names` in `app/lib/windows.ts`). The calibration button is a ruler with the calibration's state as its badge. The error tray turns amber with a warning triangle for warnings and red with the fault glyph for errors; its panel is a `UiPopover`. The controller's chip is filled while the mirror output is on, neutral and struck through while it is off, red and struck through while disconnected; a press opens its card. A status too long for its place is cut with an ellipsis and has the whole of it as its `title`; a session's error that the bar gives less than 264 px stands in a 20 px row of its own under the bar, and the page starts below it.

## Drop-in replacements

Legacy widgets give way to the library in `app/src/ui/` step by step: new code uses no bare `<button>`, `<input>` or `<select>` and no legacy shared widget, and a change to a view swaps those it holds where the swap is mechanical. A swap never adds a way to move hardware that the old widget did not have.

Start from the original window and preserve its layout, specialized content, and interaction semantics. Use a shared replacement only when it supports the original behavior and fits the space the control occupies. Retain the original control where it already communicates a specialized choice, including graphical anaglyph cards, fixed Settings and Profiler tabs, and inline text selectors. The component catalog can demonstrate proposals independently. Original components retain their established visual treatment and icons when reused.

## Pads and arrow keys

In every app, arrow keys move a mirror pad (`UiPosView`) only while it shows its focus ring. Tab brings the ring. A mouse press takes it away, and the keys then do nothing. A step is 5 V, 0.5 V with Ctrl or Command, 50 V with Shift; on Drift's pads, which show angles, 0.5°, 0.05° and 5°. Holding a key is a drag: the steps add up, and letting go of it, or losing the focus, is the release.

While the mirror output is off, every pad is dimmed and says `halted` in its upper right corner.

A pad whose pose is unknown (`pos` null) stands at its size, dimmed, without marker or readouts, and takes no input. A drag ends when the pose becomes unknown.

## Input reset

When focus is on an enabled slider, slider thumb, or dial with a declared `neutral` value, Backspace or Delete restores that value through the normal update path. Right-click also restores the same value. Resetting a two-thumb slider restores both ends. Text inputs, including numeric fields and dial readouts, use Backspace and Delete for text editing. Provide reset targets from the control's declared default.

## Choices

A few fixed choices stand side by side in `UiSegmented`; a longer or open list goes in `UiSelect`, a native select in the look of the other fields. Both take options of `value`, `label`, `title` and `disabled`. `wide` fills the row; `pending` tints a choice that is not in effect.

## Slider interaction

Set `tickMarks` to `major` for major marks or `both` for major and minor marks. The default is `none`. On dense grids, marks use a spacing that is an integer multiple of the configured step. Major and minor ticks share a length and differ in intensity. The fill inverts both inside the rounded track. Detents remain independently configurable snap targets.

Clicking the area immediately above or below the track focuses the slider without changing the value. Keyboard focus adds an outline against the existing track edge. Small cursor markers fit in the shared space between stacked tracks. The cursor is two inward carets, 6 px wide and 4 px tall, at the top and the bottom edge; its line joins them where it stands 4 px or more clear of the glyphs of the label and the value. [WAI-ARIA slider pattern](https://www.w3.org/WAI/ARIA/apg/patterns/slider/) · [WCAG focus-visible technique](https://www.w3.org/WAI/WCAG22/Techniques/css/C45.html)

## Continuous input {#continuous-input}

Source: `app/src/composables/liveInput.ts`

A control shows its own value at once and sends the newest value once per animation frame. Every pointer surface (`FrameView`, `UiPosView`, `RangeSlider`, `UiDial`, the scan scope's handles) sends through `frameLatest`: the first value leaves at once, later ones collapse to the newest per frame, and the pending value leaves before the release. The pending value also leaves when the control unmounts, its window closes or loses focus, and within 100 ms in a window whose frames stop. A pad or frame view that unmounts mid-drag releases first. A handler of a release therefore already has the exact final value; a consumer that watches a two-way binding for the release watches synchronously.

A typed number or address is committed on Enter or blur, not per keystroke; Escape restores it. `UiNumberField` refuses a number outside its bounds and keeps it marked. With `bounded` it takes the nearest bound, and with `emptyValue` an empty field stands for that value and shows the `placeholder`. Its `--ui-number-width` has room for every value of its range with the unit, `--w-number` at least; a `UiRow` takes it, and another parent sets `inline-size: var(--ui-number-width)` on it.

A value written by a command and owned by the session goes through `useLocalEcho`: it reads as the newest edit until the session has answered it and the live value agrees. A value the session corrected shows once the edit is answered and its settle time has passed; a pad, whose live value is the mirror's own position, holds it until the release. Agreement is equality: a control that steps from its shown value would lose steps to an older value nearby. The readout beside a control reads the same value as the control. A value set by a [patch](../orchestration/orchestrator-protocol.md#patch) goes through `usePatched`, the same echo with one patch in flight and only the newest edit waiting. State fields assigned directly need no echo of their own: the client [keeps the newest edit](../orchestration/orchestrator-protocol.md#client) until it is answered.

### Views of republished telemetry

A session republishes a whole field when any part of it changes, and each message arrives as new objects. A view of a large field (MirrorLink's scan geometry, Multi Tracking's `rolling`) reads it through `steadyFields` from `app/src/composables/steady.ts`: equal parts keep their identity, so only the views of the parts that changed render again.

## Connector {#connector}

Source: `app/src/connector/`

`TitleBar.vue` carries one plug button for the [accessory connector](../orchestration/connector.md) and the Agent API. Its tooltip names the state, the accessories and the address.

| State | Plug | Mark |
| --- | --- | --- |
| Off | hollow | none |
| Idle | solid | none |
| Active, accessories connected | solid, accent | their number |
| Active, HTTP clients only | solid, accent | dot |
| Settings refused | hollow, or solid when the old listener stays | red `!` |

While the listener answers the LAN, or code access is on, the plug is amber, and the tooltip says which: a warning glyph at its lower right is the LAN, angle brackets at its lower left are code; the mark above it stays. A refused setting is red all the same.

The plug pulses when traffic arrives, at most once a second and never with reduced motion.

A click opens the [Connector window](./windows.md#bridge), the only place that changes these settings. It is a window, for its bridge, that behaves as a popup (`electron/connector-popup.ts`): frameless, under the plug that was clicked and on that window's display, as large as it was last. Escape closes it, and so does using another window, unless it is pinned; a pin lasts until it closes. It always shows two participant rows and scrolls beyond them, so peers come and go without moving a control. Its parts:

- **Header**: where it listens (`Off`, `This Mac`, `LAN`), address with an editable port, copy. `LAN` turns amber with a warning glyph while on, **Code** with angle brackets. A refused setting returns to its old value; the reason stands in red under the accessories. **Code** switches the token-guarded part of the Agent API (JavaScript, patches, hooks) for this launch; changing where it listens or the port switches it off again, so that nobody widens who can run code without saying so; the hover says it.
- **Accessories**: kind, name, time connected, last operation and its age. `→` is a command it called, `←` one called on it. A running call shows Stop, a square inside a ring: dotted while the command is sent, spinning once the provider has acknowledged it. HTTP clients share the row `agent`, shown while they are active alone or once they are in the log. A click filters the log. `↗` marks a peer the app dials: these come first and keep their row while away, with the state glyph and the fault instead of the last operation, and buttons to dial now and to remove the address; `off` while the connector is off. A connected peer without a logged operation shows the check glyph. The TeleCanvas peer is removed in its own setting. The field below adds an address; a refused setting or a port error stands beside it.
- **Commands**: by owner, owners that offer none left out, open sessions first. A struck-through name cannot be called now; its tooltip gives the reason. Only commands that need no arguments have a run button; the others end in `…`. One marked `moves` carries a warning glyph and is armed by the first click (filled blue) and runs on the second within 3 s (`arm.ts`). A command that was stopped is struck through until its handler has returned. The section shows four whole lines; chevrons at its edge page through more.
- **Log**: `OperationLog.vue`. It follows the newest row until scrolled away or a row is opened; the chevron closes the rows and follows again. Failed rows are red and the fault count filters to them; a `busy` answer is amber, a cancelled or stopped call grey, and neither is counted. A sent or acknowledged row shows Stop in the same place, except `agent:*` operations, which main cannot cancel; those show the ring alone. A command never acknowledged (`no_ack`) is a fault. A row expands to the time until its acknowledgement (`—` before it), its arguments and its result, fault or progress. Clearing empties the view, not the log.

`?connector=disabled|idle|error|agent|one|three|burst|platform|platforms|dials` on the virtual page (`app/scripts/virtual-mirror-link`) shows the plug without the app or hardware; add `&code` for code access, `&view=window` for the window. `?app=calibrate-extrinsic&sequence=absent|ambiguous|idle|limits|running|done` shows the [sequence strip](./calibrate-extrinsic.md#sequence-strip), `?app=disparity-scope&lock=<vergence_lock>` the status row, `&down` a crashed orchestrator, and `?valid=0.47` a short MirrorLink window.

## Browser demo windows

A demo starts in its document slot. Pointer or keyboard activation gives the root window ownership of its controls. Before activation, a transparent interaction layer catches the first click. When one root is active, other roots visibly prompt for activation. Activating a different root resets the previous root and closes its children.

The title-bar drag area moves a window over the viewport. Green toggles a padded maximized view and restores the previous placement. Yellow minimizes the window to a Restore button that returns it to its previous placement. These operations keep the renderer mounted. Closing a root returns it to its initial inline placement with a fresh renderer session. Closing a child dismisses that child and returns focus to its parent.

The browser host manages the root and child window layers and embeds the production renderer with replay transport. A supported child, such as Checker inspection, receives the selected frame and inspection state from its current parent. Route changes dispose the demo windows and their sessions.

See [Window lifecycle](./windows.md) for the desktop process and window contracts.
