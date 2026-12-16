const { app, BrowserWindow } = require("electron");
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");

const [base, out, compiled, check] = process.argv.slice(2);
assert(base && out && compiled, "Pass the loopback fixture URL and screenshot destination");
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/$/);
const userData = mkdtempSync(join(tmpdir(), "fovea-offscreen-"));
app.setPath("userData", userData);
if (process.platform === "darwin") app.setActivationPolicy("prohibited");
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("force-device-scale-factor", "1");
app.on("window-all-closed", () => {});
const width = 1600, height = 1120;
const manifest = {};
let window;

function evaluate(fn, ...args) {
  return window.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
}

async function settlePaint() {
  await window.webContents.executeJavaScript(
    "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
  );
  await delay(100);
}

async function load(query) {
  const url = new URL(base);
  url.search = "capture&" + query;
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      window.webContents.off("console-message", onConsole);
      reject(new Error("Timed out waiting for production canvas paint: " + url));
    }, 7_000);
    function onConsole(details, ...legacy) {
      const message = details.message ?? legacy[1] ?? "";
      if (message.startsWith("VIRTUAL_CAPTURE ")) {
        clearTimeout(timeout);
        window.webContents.off("console-message", onConsole);
        resolve(JSON.parse(message.slice("VIRTUAL_CAPTURE ".length)));
      } else if (legacy[0] >= 2 || ["error", "warning"].includes(details.level)) {
        console.error(message);
      }
    }
    window.webContents.on("console-message", onConsole);
  });
  const [, data] = await Promise.all([window.loadURL(url.href), ready]);
  await delay(90);
  manifest[query || "default"] = data;
  return data;
}

function crop(rect, pad = 12) {
  assert(rect, "Missing production DOM element for capture");
  const [viewportWidth, viewportHeight] = window.getContentSize();
  const x = Math.max(0, Math.floor(rect.left) - pad);
  const y = Math.max(0, Math.floor(rect.top) - pad);
  return {
    x, y,
    width: Math.min(viewportWidth, Math.ceil(rect.left + rect.width) + pad) - x,
    height: Math.min(viewportHeight, Math.ceil(rect.top + rect.height) + pad) - y,
  };
}

async function save(name, rect) {
  await settlePaint();
  const png = await window.webContents.capturePage(rect, { stayHidden: true });
  assert(!png.isEmpty(), name + ": empty capture");
  writeFileSync(join(out, name + ".png"), png.toPNG());
  console.log(name, png.getSize());
}

async function verifyDrawer() {
  await load("drawer=150");
  const evaluate = fn => window.webContents.executeJavaScript(`(${fn})()`);
  const measure = () => evaluate(() => {
    const drawer = document.querySelector(".mirror-controls");
    const button = drawer.querySelector(".drawer-button");
    const content = drawer.querySelector(".drawer-content");
    const scroll = drawer.querySelector(".drawer-scroll");
    return {
      height: drawer.getBoundingClientRect().height,
      published: window.virtualCapture.read().drawerHeight,
      content: content?.getBoundingClientRect().height,
      scrollable: scroll ? scroll.scrollHeight > scroll.clientHeight : false,
      viewportCap: Math.max(0, innerHeight - 80),
      label: button.getAttribute("aria-label"),
      icon: button.querySelector("svg").dataset.icon,
      text: button.textContent.trim(),
      handleHeight: button.getBoundingClientRect().height,
    };
  });
  const short = await measure();
  assert.equal(short.height, 150);
  assert.equal(short.published, short.height);
  assert(short.scrollable);
  assert.equal(short.icon, "grip-lines");
  assert.equal(short.text, "");
  assert(short.handleHeight <= 14);

  await evaluate(() => {
    const handle = document.querySelector(".mirror-controls .drawer-button");
    const y = handle.getBoundingClientRect().top;
    handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, buttons: 1, clientY: y }));
    window.dispatchEvent(new MouseEvent("mousemove", { buttons: 1, clientY: y - 1200 }));
    window.dispatchEvent(new MouseEvent("mouseup"));
  });
  await delay(90);
  const tall = await measure();
  assert.equal(tall.height, Math.min(tall.content, tall.viewportCap));
  assert.equal(tall.published, tall.height);
  assert(tall.height > short.height);
  await save("12a-drawer-at-content-cap");

  await evaluate(() => document.querySelector(".mirror-controls .drawer-button").click());
  await delay(90);
  const closed = await measure();
  assert.equal(closed.height, 0);
  assert.equal(closed.published, 0);
  assert.equal(closed.icon, "chevron-up");
  assert.equal(closed.text, "");
  assert.equal(closed.label, "Show Controls");
  await save("12b-drawer-collapsed");
  await evaluate(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "`", ctrlKey: true })));
  await delay(90);
  assert.equal((await measure()).height, tall.height);

  await evaluate(() => {
    const child = document.createElement("div");
    child.id = "drawer-size-probe";
    child.style.cssText = "height: 24px; padding: 8px; margin-block: 4px 6px; box-sizing: content-box";
    document.querySelector(".mirror-controls .drawer-content").append(child);
  });
  await delay(90);
  const withSpacing = await measure();
  assert.equal(withSpacing.height, tall.height + 50);
  await evaluate(() => { document.querySelector("#drawer-size-probe").style.height = "1200px"; });
  await delay(90);
  const viewportLimited = await measure();
  assert.equal(viewportLimited.height, viewportLimited.viewportCap);
  assert(viewportLimited.scrollable);
  await evaluate(() => document.querySelector("#drawer-size-probe").remove());
  await delay(90);
  assert.equal((await measure()).height, tall.height);
  manifest.drawer = { short, tall, closed, withSpacing, viewportLimited };
}

// Exercise the actual Vue controls in a hidden renderer; the browser bridge is
// the only command target. Each screenshot uses its own preset.
async function verifyInteractions() {
  await load("drawer=440");
  const evaluate = (fn, ...args) => window.webContents.executeJavaScript(
    `(${fn})(...${JSON.stringify(args)})`,
  );
  const snapshot = () => evaluate(() => {
    const profiles = [...document.querySelectorAll(".scan-profile")];
    return {
      linked: document.querySelector('[aria-label="Link scan controls"]').getAttribute("aria-pressed"),
      axes: profiles.map(p => Number(p.querySelector('[role="slider"][aria-label="Scan axis"]').getAttribute("aria-valuenow"))),
      phases: profiles.map(p => Number(p.querySelector('[role="slider"][aria-label="Schedule phase"]').getAttribute("aria-valuenow"))),
      phaseUnits: profiles.map(p => p.querySelector(".scan-dial:nth-child(2) button.unit")?.textContent.trim()),
      traces: profiles.map(p => p.querySelector(".scope g path.trace-x").getAttribute("d")),
      appliedX: profiles.map(p => p.querySelector(".scope rect.applied:not(.adjacent)").getAttribute("x")),
      grids: [...document.querySelectorAll(".sample-grid-button")].map(b => b.getAttribute("aria-pressed")),
      checker: document.querySelector('[aria-label="L decoder"] [aria-label="Checker"]').getAttribute("aria-pressed"),
      scanning: document.querySelector(".scan-row .scan-button").getAttribute("aria-pressed") === "true",
    };
  });
  async function waitFor(description, predicate) {
    for (let attempt = 0; attempt < 80; attempt++) {
      const current = await snapshot();
      if (predicate(current)) return current;
      await delay(25);
    }
    throw new Error("Timed out waiting for " + description);
  }
  async function click(selector, index = 0) {
    await evaluate((query, i) => document.querySelectorAll(query)[i].click(), selector, index);
  }
  async function press(selector, key, index = 0, shiftKey = false) {
    await evaluate((query, i, key, shiftKey) => {
      const target = document.querySelectorAll(query)[i];
      target.focus();
      target.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true }));
    }, selector, index, key, shiftKey);
  }
  const dial = label => `[role="slider"][aria-label="${label}"]`;
  const controls = await evaluate(() => ({
    actions: [...document.querySelectorAll(".scan-row .ui-button")].length,
    toggles: [...document.querySelectorAll(".control-grid [role=switch], .workspace-controls [role=switch]")].length,
    waveformChoices: [...document.querySelectorAll(".scan-pattern-choices [role=radio]")].length,
    ticks: document.querySelectorAll(".control-grid .step-mark").length,
    extraCycleLabels: [...document.querySelectorAll(".scope text")].filter(text => /\bcycle\b/i.test(text.textContent)).length,
  }));
  assert(controls.actions >= 2 && controls.toggles >= 2 && controls.ticks > 0);
  assert.equal(controls.waveformChoices, 6);
  assert.equal(controls.extraCycleLabels, 0);
  manifest.controls = controls;
  const initial = await snapshot();
  assert.equal(initial.linked, "false");
  await press(dial("Scan axis"), "Enter");
  const reversed = await waitFor("left axis reversal and recompiled voltage trace", next =>
    Math.abs(next.axes[0] - initial.axes[0]) === 180 && next.traces[0] !== initial.traces[0]);
  assert.equal(reversed.axes[1], initial.axes[1]);
  assert.equal(reversed.traces[1], initial.traces[1]);

  await click('[aria-label="Link scan controls"]');
  const linked = await waitFor("linked scan profiles", next =>
    next.linked === "true" && next.axes.every(axis => axis === reversed.axes[0]));
  await press(dial("Schedule phase"), "ArrowRight", 1);
  const phased = await waitFor("linked phase edit", next =>
    next.phases.every(phase => phase !== linked.phases[0] && phase === next.phases[0]));
  const scanProfiles = () => evaluate(() => window.captureMirrorLinkSnapshot().session.scan_profiles);
  const phaseUnit = ".scan-profile:first-child .scan-dial:nth-child(2) button.unit";
  const beforeConversion = await scanProfiles();
  await click(phaseUnit);
  const inDegrees = await waitFor("degree phase display", next => next.phaseUnits[0] === "deg");
  assert(Math.abs(inDegrees.phases[0] - phased.phases[0] * 180 / Math.PI) < 1e-9);
  assert.deepEqual(await scanProfiles(), beforeConversion);
  await click(phaseUnit);
  await waitFor("radian phase display", next => next.phaseUnits[0] === "rad");
  assert.deepEqual(await scanProfiles(), beforeConversion);
  await press(".scan-profile:first-child .scope rect.window", "ArrowRight", 0, true);
  await waitFor("linked committed exposure timing", next =>
    next.appliedX.every((x, index) => x !== phased.appliedX[index]));

  await click('[aria-label="Link scan controls"]');
  const split = await waitFor("split scan profiles", next => next.linked === "false");
  await press(dial("Scan axis"), "Enter", 1);
  await waitFor("independent right axis update", next => next.axes[0] === split.axes[0]
    && Math.abs(next.axes[1] - split.axes[1]) === 180 && next.traces[1] !== split.traces[1]);

  await click(".sample-grid-button");
  await waitFor("sampling-grid overlay", next => next.grids[0] === "true");
  await click('[aria-label="L decoder"] [aria-label="Checker"]');
  await waitFor("decoder selection removes the Pixels overlay control", next =>
    next.checker === "true" && next.grids.length === 1);
  await click(".scan-row .scan-button");
  await waitFor("mock scan stop", next => !next.scanning);
  await click(".scan-row .scan-button");
  await waitFor("mock scan restart", next => next.scanning);
  console.log("Verified Mirror Link scan and decoder interactions");
}

async function saveSnapshot(name, side) {
  const snapshot = await window.webContents.executeJavaScript(
    `window.captureMirrorLinkSnapshot(${JSON.stringify(side) ?? "undefined"})`,
  );
  assert.equal(snapshot.version, 2);
  const json = JSON.stringify(snapshot) + "\n";
  for (const dir of [out, compiled]) {
    const snapshots = join(dir, "snapshots");
    mkdirSync(snapshots, { recursive: true });
    writeFileSync(join(snapshots, name + ".json"), json);
  }
  return snapshot;
}

async function verifyInspectorClicks() {
  await load("drawer=440&checker&checkerFailures");
  const snapshot = side => window.webContents.executeJavaScript(
    `window.captureMirrorLinkSnapshot(${JSON.stringify(side)}).inspection`,
  );
  const click = (mode) => window.webContents.executeJavaScript(`(${mode => {
    const target = document.querySelectorAll(".eye-view .inspect-target")[1];
    const polygon = target.parentElement.querySelector(".checker-spots polygon");
    let origin;
    if (mode === "blank") {
      origin = new DOMPoint(1, 1).matrixTransform(target.getScreenCTM());
    } else {
      const points = Array.from({ length: polygon.points.numberOfItems }, (_, index) => polygon.points.getItem(index));
      origin = new DOMPoint(
        points.reduce((sum, point) => sum + point.x, 0) / points.length,
        points.reduce((sum, point) => sum + point.y, 0) / points.length,
      ).matrixTransform(polygon.getScreenCTM());
    }
    const button = mode === "right" ? 2 : mode === "pan" ? 1 : 0;
    const metaKey = mode === "both";
    const press = { bubbles: true, isPrimary: true, pointerId: 1, pointerType: "mouse",
      button, metaKey, clientX: origin.x, clientY: origin.y };
    const release = mode === "drag" ? { ...press, clientX: press.clientX + 24 } : press;
    target.dispatchEvent(new PointerEvent("pointerdown", press));
    if (mode === "drag") target.dispatchEvent(new PointerEvent("pointermove", release));
    target.dispatchEvent(new PointerEvent("pointerup", release));
    target.dispatchEvent(new MouseEvent("click", release));
  } })(${JSON.stringify(mode)})`);

  await click("drag");
  await click("pan");
  await click("right");
  await delay(80);
  assert.equal(await snapshot("R"), null, "A drag or context click opened the inspector");
  await click("cell");
  await delay(80);
  const checker = await snapshot("R");
  assert(checker.selectedCell, "The Checker cell click did not preserve the selection");
  assert.equal(await snapshot("L"), null);
  await saveSnapshot("checker-click", "R");
  await click("blank");
  await delay(80);
  const blank = await snapshot("R");
  assert(blank.id > checker.id);
  assert.equal(blank.selectedCell, null);
  await saveSnapshot("checker-blank-click", "R");
  await click("both");
  await delay(80);
  assert.equal((await snapshot("L")).kind, "pixels");
  assert((await snapshot("R")).id > blank.id);
  await window.webContents.executeJavaScript(`(${() => {
    const canvas = document.querySelector('.decoder-column[aria-label="L decoder"] .matrix canvas');
    const readout = window.captureMirrorLinkSnapshot().telemetry.ring.L.grid;
    const row = Math.floor(readout.rows.length / 2);
    const middle = readout.rows[row];
    const column = middle.confidences.findIndex((value, index) => value > 0.5 && middle.valid?.[index] !== false);
    const columns = Math.max(...readout.rows.map(row => row.confidences.length));
    const bounds = canvas.getBoundingClientRect();
    const init = { bubbles: true, isPrimary: true, pointerId: 1, button: 0,
      clientX: bounds.left + bounds.width * (column + 0.5) / columns,
      clientY: bounds.top + bounds.height * (row + 0.5) / readout.rows.length,
    };
    for (const type of ["pointerdown", "pointerup"]) canvas.dispatchEvent(new PointerEvent(type, init));
    canvas.dispatchEvent(new MouseEvent("click", init));
  }})()`);
  await delay(80);
  const pixels = await snapshot("L");
  assert.equal(pixels.kind, "pixels");
  assert(pixels.selectedCell, "The Pixels cell click did not preserve the selection");
  await saveSnapshot("pixels-click", "L");
  await evaluate(() => window.virtualCapture.setCheckerFailure("no scan-aligned lattice"));
  await settlePaint();
  await click("blank");
  await delay(80);
  const failed = await saveSnapshot("checker-failed-click", "R");
  assert.equal(failed.inspection.decoderReadout.reason, "no scan-aligned lattice");
  console.log("Verified Pixels and Checker cell selection, blank and modifier clicks, and the pan, drag and context guards");
}

async function readPsf(selector) {
  return evaluate(async selector => {
    const panel = document.querySelector(selector);
    const canvas = panel.querySelector("canvas");
    const ctx = canvas.getContext("2d");
    const tile = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", tile));
    const bounds = node => node.getBoundingClientRect().toJSON();
    const empty = panel.querySelector(".no-detection");
    const box = query => bounds(panel.querySelector(query));
    const text = query => [...panel.querySelectorAll(query)].map(node => ({
      value: node.textContent.trim(), rect: bounds(node),
    }));
    return {
      label: panel.getAttribute("aria-label").split(" · ").slice(1).join(" · "),
      title: panel.querySelector(".measurement").title,
      empty: empty && { heading: empty.querySelector("strong").textContent.trim(),
        reason: empty.querySelector("span")?.textContent.trim(), rect: bounds(empty) },
      envelope: [...panel.querySelectorAll(".envelope")].map(path => path.getAttribute("d")),
      trace: [...panel.querySelectorAll(".trace")].map(path => path.getAttribute("d")),
      tileHasData: tile.some((value, index) => index % 4 === 3 && value > 0),
      tileHash: Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join(""),
      samples: [canvas.width, canvas.height],
      raster: bounds(canvas),
      tile: box(".tile-frame"),
      xPlot: box(".chart.x .frame"),
      yPlot: box(".chart.y .frame"),
      intensityLabels: text(".intensity-axes text"),
      plotLabels: text(".chart text"),
      offsetX: text(".offset-axis.x text"),
      offsetY: text(".offset-axis.y text"),
      offsetUnit: text(".offset-unit"),
      rect: bounds(panel),
      measurement: box(".measurement"),
      next: panel.nextElementSibling?.classList.contains("checker-capture"),
    };
  }, selector);
}

function psfMeasurement({ label, trace, envelope, tileHash, samples }) {
  return { label, trace, envelope, tileHash, samples };
}

function verifyPsfGeometry(value) {
  const { tile, xPlot, yPlot, samples, raster, intensityLabels, plotLabels, offsetX, offsetY, offsetUnit } = value;
  const tolerance = 0.06;
  const same = (actual, expected, message) =>
    assert(Math.abs(actual - expected) < tolerance, `${message}: ${actual}, ${expected}`);
  const contains = (outer, inner) => inner.left >= outer.left - tolerance && inner.top >= outer.top - tolerance
    && inner.right <= outer.right + tolerance && inner.bottom <= outer.bottom + tolerance;
  if (value.empty) assert(contains(tile, value.empty.rect), "Empty state fits inside the tile");
  same(xPlot.bottom, tile.top, "X plot meets the tile at its top edge");
  same(yPlot.left, tile.right, "Y plot meets the tile at its right edge");
  same(tile.width, tile.height, "Square PSF tile");
  same(xPlot.width, tile.width, "X plot shares the tile width");
  same(yPlot.height, tile.height, "Y plot shares the tile height");
  same(xPlot.height, yPlot.width, "Both plots use the same intensity-axis depth");
  same(xPlot.left, tile.left, "X plot and tile share a left edge");
  same(yPlot.top, tile.top, "Y plot and tile share a top edge");
  assert(!plotLabels.length, "Offset and intensity labels belong outside the two profile rectangles");
  const corner = { left: yPlot.left, right: yPlot.right, top: xPlot.top, bottom: xPlot.bottom };
  assert.deepEqual(intensityLabels.map(mark => mark.value), ["0%", "50%", "100%"]);
  for (const { rect } of intensityLabels) {
    assert(contains(corner, rect), "Each intensity label fits within the corner");
    assert(rect.right - corner.left + rect.bottom - corner.top < corner.bottom - corner.top,
      "Each intensity label clears the diagonal ruler");
  }
  if (value.empty) {
    assert.deepEqual([...offsetX, ...offsetY, ...offsetUnit], [], "An empty tile has no camera-pixel labels");
    const { measurement } = value;
    same(tile.left - measurement.left, measurement.right - yPlot.right, "Left and right empty margins match");
    same(xPlot.top - measurement.top, measurement.bottom - tile.bottom, "Top and bottom empty margins match");
    return;
  }
  assert.deepEqual(offsetUnit.map(mark => mark.value), ["px"], "One label supplies both offset units");
  const unit = offsetUnit[0].rect;
  assert(contains(value.rect, unit), "Pixel unit fits in the panel");
  assert(unit.right < tile.left && unit.top > tile.bottom, "Pixel unit sits below and left of the tile");
  for (const mark of offsetX) {
    same(mark.rect.top, unit.top, "X labels share the pixel unit row");
    assert(mark.rect.left > unit.right, "X labels clear the pixel unit");
  }
  for (const mark of offsetY) {
    same(mark.rect.right, unit.right, "Y labels share the pixel unit column");
    assert(contains(value.rect, mark.rect) && mark.rect.bottom < unit.top, "Y labels fit above the pixel unit");
  }
  if (value.tileHasData) {
    const tickScale = (labels, axis) => {
      const first = labels[0], last = labels.at(-1);
      const coordinate = mark => axis === "x" ? mark.rect.left + mark.rect.width / 2 : mark.rect.top + mark.rect.height / 2;
      const offset = mark => Number(mark.value.replace("−", "-"));
      assert(labels.length >= 3 && labels.every(mark => Number.isFinite(offset(mark))), "Both offset axes have numeric pixel ticks");
      return (coordinate(last) - coordinate(first)) / (offset(last) - offset(first));
    };
    const scaleX = tickScale(offsetX, "x"), scaleY = tickScale(offsetY, "y");
    same(scaleX, scaleY, "Camera pixel scale is isotropic");
    same(raster.width / samples[0], scaleX, "Each raster column spans one camera pixel");
    same(raster.height / samples[1], scaleY, "Each raster row spans one camera pixel");
    same(raster.left + raster.width / 2, tile.left + tile.width / 2, "Raster is centered horizontally");
    same(raster.top + raster.height / 2, tile.top + tile.height / 2, "Raster is centered vertically");
    assert(contains(tile, raster), "Sample support stays inside the square");
  }
  assert(offsetX.every(mark => mark.rect.top >= tile.bottom - tolerance), "X pixel labels are below the tile");
  assert(offsetY.every(mark => mark.rect.right <= tile.left + tolerance), "Y pixel labels are left of the tile");
}

async function verifyFrozenInspector(side, scene) {
  await load(`kind=decoder-${side === "L" ? "left" : "right"}&snapshot=${scene}&checkerFailures`);
  const kind = side === "L" ? "pixels" : "checker";
  const panel = ".decoder-inspection .intensity-panel";
  const layout = () => evaluate(() => window.virtualInspectionSave.layout);
  const { preferredWidth } = await layout();
  window.setContentSize(preferredWidth, height);
  await settlePaint();
  const fitted = await layout();
  assert.equal(fitted.viewportWidth, preferredWidth);
  window.setContentSize(fitted.viewportWidth, fitted.height);
  await settlePaint();
  assert.equal(await evaluate(() => {
    const scroller = document.querySelector(".main.inspector");
    return scroller.scrollHeight > scroller.clientHeight;
  }), false, "The fitted inspector should show its full content");
  await save(`${scene}-frozen`);
  const read = () => evaluate(() => {
    const ctx = document.querySelector(".frozen-frame canvas").getContext("2d");
    const pixels = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data;
    const [psf, psfCell] = document.querySelector(".frozen-psf")?.getAttribute("aria-label").split(" · ") ?? [];
    return crypto.subtle.digest("SHA-256", pixels).then(hash => ({
      heading: document.querySelector(".frozen-frame .title > span").textContent.trim(),
      cell: psfCell?.startsWith("Cell ") ? psfCell : document.querySelector(".chart-title span")?.textContent.trim(),
      polygon: document.querySelector(".frozen-frame .cell-outline")?.getAttribute("points"),
      preview: document.querySelector(".frozen-frame .preview-outline")?.getAttribute("points"),
      matrixMarker: document.querySelector(".matrix .selected-cell")?.getAttribute("style"),
      chart: psf ?? document.querySelector(".chart-title strong")?.textContent.trim(),
      scope: document.querySelector(".frozen-scan .scope svg").innerHTML,
      scopeControls: document.querySelectorAll(".frozen-scan [tabindex], .frozen-scan button, .frozen-scan input").length,
      bodySave: document.querySelector(".decoder-inspection button[aria-keyshortcuts]") !== null,
      titleSave: document.querySelector(".title-bar button[aria-label='Save frame']")?.disabled === false,
      sha256: Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join(""),
      probe: window.virtualInspectionSave,
    }));
  });
  const initial = await read();
  assert.equal(initial.heading, `${side === "L" ? "Left" : "Right"} Fovea - Frozen`);
  assert.match(initial.cell, /^Cell /);
  assert.equal(initial.chart, kind === "pixels" ? "Confidence Matrix" : "PSF");
  assert(initial.polygon && initial.titleSave && !initial.bodySave);
  assert.equal(initial.scopeControls, 0, "The frozen scan scope should have no focusable controls");
  assert(initial.scope.includes("trace trace-x") && initial.scope.includes('class="applied'));
  assert.equal(initial.probe.reads, 1);
  const useAlternateFrameCell = ({ click, leave }) => evaluate(({ click, leave }) => {
    const snapshot = window.captureMirrorLinkSnapshot().inspection;
    const { selectedCell, cells, source, kind } = snapshot;
    const picked = cells.find(cell => (cell.row !== selectedCell.row || cell.column !== selectedCell.column) &&
      cell.center.x >= 1 && cell.center.x < source.width - 1 && cell.center.y >= 1 && cell.center.y < source.height - 1);
    const offset = kind === "checker" ? 0.5 : 0;
    const target = document.querySelector(".frozen-frame .inspect-target");
    const origin = new DOMPoint(picked.center.x + offset, picked.center.y + offset).matrixTransform(target.getScreenCTM());
    const point = { bubbles: true, isPrimary: true, pointerId: 1, button: 0,
      clientX: origin.x, clientY: origin.y,
    };
    const hit = document.elementFromPoint(origin.x, origin.y) === target;
    target.dispatchEvent(new PointerEvent("pointermove", point));
    if (click) {
      for (const type of ["pointerdown", "pointerup"]) target.dispatchEvent(new PointerEvent(type, point));
      target.dispatchEvent(new MouseEvent("click", point));
    }
    if (leave) target.dispatchEvent(new PointerEvent("pointerleave"));
    return { hit, output: { id: snapshot.id, source, selectedCell: { row: picked.row, column: picked.column } } };
  }, { click, leave });
  const selection = await useAlternateFrameCell({ click: true, leave: true });
  await evaluate(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true }));
  });
  await delay(100);
  const changed = await read();
  assert(selection.hit, "The frozen frame hit area must be on top of the raster");
  const output = { ...selection.output, side, path: `MirrorLink-${side}-${selection.output.source.seqExact}.png` };
  assert.equal(changed.cell, `Cell ${output.selectedCell.row}, ${output.selectedCell.column}`);
  assert.notEqual(changed.cell, initial.cell);
  assert.notEqual(changed.polygon, initial.polygon);
  assert.equal(changed.sha256, initial.sha256, "Choosing a different cell changed the frozen raster");
  assert.equal(changed.scope, initial.scope, "Choosing a cell changed the frozen scope");
  assert.equal(changed.probe.reads, initial.probe.reads, "Choosing a different cell reacquired the frame");
  assert.deepEqual(changed.probe.exports, [output]);
  let mean;
  if (kind === "pixels") {
    assert.notEqual(changed.matrixMarker, initial.matrixMarker, "Frame selection should mark the same matrix cell");
    const useOriginalMatrixCell = select => evaluate(select => {
      const { selectedCell, decoderReadout } = window.captureMirrorLinkSnapshot().inspection;
      const rows = decoderReadout.grid.rows;
      const columns = Math.max(...rows.map(row => row.confidences.length));
      const canvas = document.querySelector(".matrix canvas");
      const bounds = canvas.getBoundingClientRect();
      const init = { bubbles: true, isPrimary: true, pointerId: 1, button: 0,
        clientX: bounds.left + bounds.width * (selectedCell.column + 0.5) / columns,
        clientY: bounds.top + bounds.height * (selectedCell.row + 0.5) / rows.length };
      if (select) {
        for (const type of ["pointerdown", "pointerup"]) canvas.dispatchEvent(new PointerEvent(type, init));
        canvas.dispatchEvent(new MouseEvent("click", init));
        canvas.dispatchEvent(new PointerEvent("pointerleave"));
        document.querySelector(".title-bar button[aria-label='Save frame']").click();
      } else canvas.dispatchEvent(new PointerEvent("pointermove", init));
      return selectedCell;
    }, select);
    const original = await useOriginalMatrixCell(false);
    await settlePaint();
    assert(await evaluate(() => !!document.querySelector(".frozen-frame .preview-outline") &&
      !!document.querySelector(".matrix .hover-cell.preview")), "Matrix hover should preview the source footprint");
    await useOriginalMatrixCell(true);
    await delay(100);
    const restored = await read();
    assert.equal(restored.polygon, initial.polygon, "Matrix selection should mark the same source footprint");
    assert.equal(restored.matrixMarker, initial.matrixMarker);
    assert.deepEqual(restored.probe.exports, [output, { ...output, selectedCell: original }]);
    assert.equal(restored.probe.reads, initial.probe.reads);
    await useOriginalMatrixCell(true);
    await delay(100);
    const cleared = await read();
    assert(!cleared.cell && !cleared.polygon && !cleared.matrixMarker);
    assert.deepEqual(cleared.probe.exports, [output, { ...output, selectedCell: original }, { ...output, selectedCell: null }]);
    await useAlternateFrameCell({ click: true, leave: true });
    await useAlternateFrameCell({ click: true, leave: false });
    await settlePaint();
    const frameCleared = await read();
    assert(!frameCleared.cell && !frameCleared.polygon && !frameCleared.matrixMarker && frameCleared.preview);
    assert.equal(frameCleared.sha256, initial.sha256);
    assert.equal(frameCleared.scope, initial.scope);
    assert.equal(frameCleared.probe.reads, initial.probe.reads);
  } else {
    const focused = await readPsf(panel);
    assert.match(focused.label, /^Cell /);
    assert(focused.tileHasData && focused.trace.every(Boolean) && focused.envelope.every(path => path === ""));
    verifyPsfGeometry(focused);
    await useAlternateFrameCell({ click: true, leave: true });
    await evaluate(() => document.querySelector(".title-bar button[aria-label='Save frame']").click());
    await delay(100);
    const cleared = await read();
    assert(!cleared.cell && !cleared.polygon);
    assert.equal(cleared.sha256, initial.sha256);
    assert.equal(cleared.scope, initial.scope);
    assert.equal(cleared.probe.reads, initial.probe.reads);
    assert.deepEqual(cleared.probe.exports, [output, { ...output, selectedCell: null }]);
    mean = await readPsf(panel);
    assert.match(mean.label, /^Mean · \d+ spots$/);
    assert.equal(mean.title, `PSF · ${mean.label}\nFrozen frame ${output.source.seqExact}`);
    assert.equal(mean.empty, null);
    assert.notEqual(mean.tileHash, focused.tileHash);
    assert(mean.tileHasData && mean.trace.every(Boolean) && mean.envelope.every(Boolean));
    verifyPsfGeometry(mean);
    assert.deepEqual(mean.rect, focused.rect);
    assert.deepEqual(mean.tile, focused.tile);
    assert.deepEqual(mean.samples, focused.samples, "The frozen mean and selection share the native grid");
    assert.deepEqual(mean.raster, focused.raster);
    await evaluate(() => { document.querySelector(".save-status").style.visibility = "hidden"; });
    await save("checker-inspector-mean-frozen");
    await evaluate(() => { document.querySelector(".save-status").style.visibility = ""; });

    await useAlternateFrameCell({ click: false, leave: false });
    await settlePaint();
    const hovered = await read();
    assert(!hovered.cell && !hovered.polygon && hovered.preview);
    assert.deepEqual(await readPsf(panel), mean, "Hover previews the outline without changing the mean");
    await evaluate(() => window.virtualCapture.setCheckerFailure("too few spots"));
    await settlePaint();
    assert.equal(await evaluate(() => window.captureMirrorLinkSnapshot().telemetry.checker.R.ok), false);
    assert.deepEqual(await readPsf(panel), mean, "A later live decode failure cannot change the frozen mean");
    await evaluate(() => window.virtualCapture.setCheckerFailure(null));
    await useAlternateFrameCell({ click: true, leave: true });
    await settlePaint();
    assert.deepEqual(await readPsf(panel), focused, "A click restores the selected spot PSF");
  }
  assert.equal(await evaluate(() => document.querySelector(".save-status")?.textContent), "Saved PNG and metadata");

  const geometry = () => evaluate(kind => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    const scroller = document.querySelector(".main.inspector");
    return {
      frame: rect(".frozen-frame canvas"),
      chart: rect(kind === "pixels" ? ".decoder-inspection .matrix" : ".decoder-inspection .measurement"),
      visuals: rect(".inspection-grid"),
      scope: rect(".frozen-scan"),
      overflowY: scroller.scrollHeight > scroller.clientHeight,
    };
  }, kind);
  const layouts = [];
  for (const viewportWidth of [1600, 780, 390]) {
    window.setContentSize(viewportWidth, height);
    await settlePaint();
    const metrics = await geometry();
    const measured = await layout();
    assert.equal(measured.viewportWidth, viewportWidth, "Fit should use the current viewport width");
    assert.equal(measured.preferredWidth, preferredWidth, "Widening should not increase the preferred width");
    assert.equal(measured.minimumHeight, Math.ceil(metrics.visuals.bottom + 12), "Minimum height should follow the instrument row");
    assert(Math.abs(metrics.chart.height - metrics.frame.height) < 0.06, "Chart and raster heights must match");
    assert(Math.abs(metrics.chart.top - metrics.frame.top) < 0.06, "Chart and raster must start on the same row");
    if (layouts.length) {
      const wider = layouts.at(-1);
      assert(wider.frame.width > metrics.frame.width && wider.chart.width > metrics.chart.width &&
        wider.minimumHeight > measured.minimumHeight, "Both instruments and the height floor should grow when widened");
    }
    if (kind === "pixels") {
      assert.equal(await evaluate(() => document.querySelector(".decoder-inspection .intensity-panel")), null);
      layouts.push({ viewportWidth, minimumHeight: measured.minimumHeight, ...metrics });
      continue;
    }
    const psf = await readPsf(panel);
    verifyPsfGeometry(psf);
    assert(psf.tileHasData);
    await evaluate(() => {
      document.querySelector(".measurement").style.transformOrigin = "top left";
      document.querySelector(".measurement").style.transform = "scale(.63)";
    });
    const scaled = await readPsf(panel);
    verifyPsfGeometry(scaled);
    assert(Math.abs(scaled.tile.width / psf.tile.width - .63) < .001);
    await evaluate(() => { document.querySelector(".measurement").style.transform = ""; });
    if (viewportWidth === 390) {
      await save(`${scene}-psf-${viewportWidth}`, crop(psf.rect));
    }
    layouts.push({ viewportWidth, minimumHeight: measured.minimumHeight, ...metrics, psf, scaled });
  }
  const expanded = layouts.at(-1);
  const reducedHeight = expanded.minimumHeight;
  window.setContentSize(expanded.viewportWidth, reducedHeight);
  await settlePaint();
  const reduced = await geometry();
  assert.equal(reduced.frame.height, expanded.frame.height, "Height-only resize changed the frame scale");
  assert.equal(reduced.chart.height, expanded.chart.height, "Height-only resize changed the chart scale");
  assert(reduced.overflowY && reduced.scope.top >= reducedHeight, "The scope should sit below the shorter viewport");
  await evaluate(() => { document.querySelector(".main.inspector").scrollTop = 10_000; });
  assert((await geometry()).scope.bottom <= reducedHeight, "Vertical scrolling reveals the entire frozen scope");
  window.setContentSize(expanded.viewportWidth, height);
  await settlePaint();
  let backgroundMean;
  if (kind === "checker") {
    await evaluate(() => {
      const target = document.querySelector(".frozen-frame .inspect-target");
      const bounds = target.getBoundingClientRect();
      const init = { bubbles: true, isPrimary: true, pointerId: 1, button: 0,
        clientX: bounds.left + 0.5, clientY: bounds.top + 0.5 };
      for (const type of ["pointerdown", "pointerup"]) target.dispatchEvent(new PointerEvent(type, init));
      target.dispatchEvent(new MouseEvent("click", init));
    });
    backgroundMean = await readPsf(panel);
    verifyPsfGeometry(backgroundMean);
    assert(!(await read()).polygon, "The frame background clears the selection");
    assert.deepEqual(psfMeasurement(backgroundMean), psfMeasurement(mean));
    assert.deepEqual(backgroundMean.rect, layouts.at(-1).psf.rect);
    assert.deepEqual(backgroundMean.tile, layouts.at(-1).psf.tile);
    await save("checker-inspector-mean-390", crop(backgroundMean.rect));
  }
  assert.equal((await read()).sha256, initial.sha256);
  manifest[`${scene}-frozen`] = { ...changed, selection, layouts, mean, backgroundMean };
  window.setContentSize(width, height);
}

async function verifyPsfAndArming() {
  await load("drawer=760&checker&checkerFailures");
  assert.equal(await evaluate(() => document.querySelector('section[aria-label="L decoder"] .intensity-panel')), null);
  const read = () => readPsf('section[aria-label="R decoder"] .intensity-panel');
  const idle = await read();
  assert.equal(idle.empty.heading, "Hover a cell");
  assert.equal(idle.empty.reason, undefined);
  assert.equal(idle.title, "PSF");
  assert(!idle.tileHasData && idle.trace.every(path => path === "") && idle.envelope.every(path => path === ""));
  assert.deepEqual(idle.measurement, idle.rect, "The PSF takes up exactly its measurement area");
  verifyPsfGeometry(idle);
  assert(idle.next, "Checker sample controls belong directly below the PSF");
  assert(idle.rect.bottom < height, "Capture the full Checker PSF panel in the drawer");
  await save("13a-psf-idle-and-arming");
  await save("13a-psf-idle-detail", crop(idle.rect, 4));
  const hover = (leaveFirst = false) => evaluate(async leaveFirst => {
    const target = document.querySelectorAll(".eye-view .inspect-target")[1];
    const polygon = target.parentElement.querySelector(".checker-spots polygon");
    const points = Array.from({ length: polygon.points.numberOfItems }, (_, index) => polygon.points.getItem(index));
    const center = new DOMPoint(points.reduce((sum, point) => sum + point.x, 0) / points.length,
      points.reduce((sum, point) => sum + point.y, 0) / points.length).matrixTransform(polygon.getScreenCTM());
    if (leaveFirst) target.dispatchEvent(new PointerEvent("pointerleave"));
    target.dispatchEvent(new PointerEvent("pointermove", { clientX: center.x, clientY: center.y, bubbles: true }));
    await Promise.resolve();
    return document.querySelector('section[aria-label="R decoder"] .measurement').title;
  }, leaveFirst);
  await hover();
  await delay(120);
  const hovered = await read();
  assert.match(hovered.label, /^Cell \d+, \d+$/);
  assert.match(hovered.title, /^PSF · Cell \d+, \d+\nDecoder frame \d+/);
  assert(hovered.trace.every(Boolean) && hovered.tileHasData);
  assert(hovered.envelope.every(path => path === ""));
  verifyPsfGeometry(hovered);
  assert.deepEqual(hovered.rect, idle.rect);
  assert.deepEqual(hovered.samples, [93, 93], "The hovered spot uses the common native grid");
  await save("13b-psf-hover", crop(hovered.rect, 4));

  assert.equal(await hover(true), "PSF", "Re-entering the same cell clears its old measurement until the new request completes");
  await settlePaint();
  assert.deepEqual(await read(), hovered);

  await evaluate(() => window.virtualCapture.setCheckerFailure("too few spots"));
  await settlePaint();
  const failed = await read();
  verifyPsfGeometry(failed);
  assert.equal(failed.empty.heading, "No Detection");
  assert.equal(failed.empty.reason, "Too few spots");
  assert.equal(failed.title, "PSF");
  assert(!failed.tileHasData && failed.trace.every(path => path === "") && failed.envelope.every(path => path === ""));
  assert.deepEqual(failed.rect, idle.rect, "A failed decode leaves the PSF in place");
  for (const region of ["tile", "xPlot", "yPlot"]) {
    assert(Math.abs(failed[region].width - idle[region].width) < 0.06);
    assert(Math.abs(failed[region].height - idle[region].height) < 0.06);
  }
  await save("13c-psf-failed-decode", crop(failed.rect, 4));
  await evaluate(() => window.virtualCapture.setCheckerFailure(null));
  await settlePaint();
  assert.deepEqual(await read(), hovered);
  await evaluate(() => document.querySelectorAll(".eye-view .inspect-target")[1].dispatchEvent(new PointerEvent("pointerleave")));
  await settlePaint();
  assert.deepEqual(await read(), idle);

  const before = await evaluate(() => window.captureMirrorLinkSnapshot().session.checker_capture);
  assert.equal(before.L.armed, true);
  assert.equal(before.R.armed, true);
  assert.equal(before.R.count, 16);
  const available = await evaluate(() => {
    const section = document.querySelector('section[aria-label="R decoder"]');
    const armed = section.querySelector('[role="switch"][aria-label="Arm R checker collection"]');
    const slider = section.querySelector('[role="slider"][aria-label="R checker sample count"]');
    armed.click();
    slider.focus();
    slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    return { controls: [...section.querySelectorAll(".checker-capture button")].map(button => button.getAttribute("aria-label")),
      actions: [...section.querySelectorAll("button")].map(button => button.getAttribute("aria-label") ?? button.textContent.trim()),
    };
  });
  assert.deepEqual(available.controls, ["Arm R checker collection"]);
  assert(!available.actions.some(label => /^(Capture|History|Save|Delete|Cancel)/i.test(label)));
  await delay(100);
  const after = await evaluate(() => window.captureMirrorLinkSnapshot().session.checker_capture);
  assert.deepEqual(after, { ...before, R: { count: 17, armed: false } });
  manifest.psf = { idle, hovered, failed, before, after };
  console.log("Verified live PSF idle cue, hovered camera pixel axes, stale-hover clearing, failed decode and recovery, and per-eye sample count and arming");
}

async function verifySparsePsf() {
  await load("kind=decoder-right&snapshot=checker-blank-click&sparsePsf");
  const selector = ".decoder-inspection .intensity-panel";
  const psf = await readPsf(selector);
  verifyPsfGeometry(psf);
  assert(psf.trace.every(path => path === "") && psf.envelope.every(path => path === ""));
  const sparse = await evaluate(selector => [...document.querySelectorAll(`${selector} .chart`)].map(chart => {
    const points = chart.querySelectorAll(".trace-point");
    const whiskers = chart.querySelector(".envelope-whiskers").getAttribute("d").split("M").slice(1);
    const grid = chart.querySelector(".grid").getAttribute("d").split("M");
    const vertical = chart.classList.contains("y");
    const intensity = point => Number(point.split(",")[vertical ? 0 : 1]);
    const midpointGrid = intensity(grid.at(-2).split("L")[0]);
    const midpointTrace = Number(points[1].getAttribute(vertical ? "cx" : "cy"));
    const midpointWhisker = intensity(whiskers[1].split("L")[0]);
    return { points: points.length, whiskers: whiskers.length, midpointGrid, midpointTrace, midpointWhisker };
  }), selector);
  for (const { points, whiskers, midpointGrid, midpointTrace, midpointWhisker } of sparse) {
    assert.equal(points, 3);
    assert.equal(whiskers, 3);
    assert.equal(midpointTrace, midpointGrid, "127.5 raw counts land on the 50% guide");
    assert.equal(midpointWhisker, midpointGrid, "The range shares the trace's full-scale calibration");
  }
  await save("14-psf-isolated-offsets", crop(psf.rect, 4));
  manifest.sparsePsf = sparse;
  console.log("Verified isolated samples and min–max whiskers at the shared 50% PSF midpoint");
}

async function verifyInspectors() {
  await load("checker&kind=decoder-right");
  const checker = await saveSnapshot("checker-inspection");
  assert.equal(checker.inspection.source.seqExact, checker.frames.R.seq);
  assert.equal(checker.inspection.source.deviceTimestampExact, checker.frames.R.deviceTimestamp);
  await load("kind=decoder-right&snapshot=checker-inspection");
  await save("10-checker-inspection");
  await verifyInspectorClicks();
  await verifyFrozenInspector("L", "pixels-click");
  await verifyFrozenInspector("R", "checker-click");
  await load("kind=decoder-right&snapshot=checker-blank-click");
  const initialMean = await readPsf(".decoder-inspection .intensity-panel");
  assert.match(initialMean.label, /^Mean · 112 spots$/);
  assert.deepEqual(initialMean.samples, [93, 93]);
  assert(initialMean.tileHasData && initialMean.trace.every(Boolean) && initialMean.envelope.every(Boolean));
  assert.deepEqual(psfMeasurement(initialMean), psfMeasurement(manifest["checker-click-frozen"].mean));
  await load("kind=decoder-right&snapshot=checker-failed-click");
  const failed = await readPsf(".decoder-inspection .intensity-panel");
  assert.equal(failed.empty.heading, "No Detection");
  assert.equal(failed.empty.reason, "No scan-aligned lattice");
  assert(!failed.tileHasData && failed.trace.every(path => path === ""));
  verifyPsfGeometry(failed);
  assert.deepEqual(failed.rect, initialMean.rect, "An empty frozen chart retains the mean chart's footprint");
  await verifyPsfAndArming();
  assert.deepEqual(initialMean.samples, manifest.psf.hovered.samples,
    "The frozen mean and live hovered spot share the same native grid for this frame");
  console.log("Verified frozen PSF mean, click deselection and hover, and null selection on save");
  await verifySparsePsf();
}

async function verifyWorkspaceLayout() {
  const metrics = () => evaluate(() => {
    const bounds = element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    };
    const area = document.querySelector(".mirror-workspace");
    const scroller = area.closest(".main");
    const cameras = area.querySelector(".cameras");
    return {
      workspace: bounds(area),
      viewport: bounds(scroller),
      cameras: bounds(cameras),
      cameraGap: parseFloat(getComputedStyle(cameras).columnGap),
      streams: [...area.querySelectorAll(".view .stream")].map(bounds),
      canvases: [...area.querySelectorAll(".view canvas")].map(bounds),
      actions: bounds(area.querySelector(".workspace-actions")),
      pads: [...area.querySelectorAll(".pad-group")].map(bounds),
      surfaces: [...area.querySelectorAll(".position-pad")].map(bounds),
      hitAreas: [...area.querySelectorAll(".pad-group .pos-pad")].map(bounds),
      overflow: [scroller.scrollWidth > scroller.clientWidth, scroller.scrollHeight > scroller.clientHeight],
    };
  });
  const near = (a, b) => assert(Math.abs(a - b) < 0.061, `Geometry mismatch: ${a} and ${b}`);
  function verifyCameraPack({ streams, canvases, cameraGap }, width) {
    near(cameraGap, Math.min(20, Math.max(8, width * .0125)));
    for (const rects of [streams, canvases]) {
      assert.equal(rects.length, 3);
      for (const rect of rects) {
        near(rect.width, rects[0].width);
        near(rect.height, rects[0].height);
        near(rect.y, rects[0].y);
      }
      near(rects[0].x + rects[0].width + cameraGap, rects[1].x);
      near(rects[1].x + rects[1].width + cameraGap, rects[2].x);
    }
  }
  const debuggerClient = window.webContents.debugger;
  const move = (type, x, y, extra = {}) => debuggerClient.sendCommand("Input.dispatchMouseEvent", { type, x, y, ...extra });
  for (const [label, w, h] of [
    ["ordinary", 1200, 900], ["wide", 1920, 600], ["height-capped", 1920, 430], ["narrow", 390, 640],
  ]) {
    window.setContentSize(w, h);
    await load("checker");
    if (!debuggerClient.isAttached()) {
      debuggerClient.attach("1.3");
      await debuggerClient.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    }
    await settlePaint();
    const original = await metrics();
    const { workspace, viewport, cameras, streams, canvases, actions, pads, surfaces, hitAreas } = original;
    assert(!original.overflow[0], "The workspace must not scroll horizontally");
    verifyCameraPack(original, w);
    near(workspace.x - viewport.x, viewport.x + viewport.width - workspace.x - workspace.width);
    if (label === "height-capped") {
      assert(workspace.width < viewport.width, "Height limits the entire workspace");
      near(cameras.y + cameras.height, viewport.y + viewport.height);
    } else {
      near(streams[0].x, cameras.x);
      near(streams[2].x + streams[2].width, cameras.x + cameras.width);
    }
    assert(cameras.y + cameras.height <= viewport.y + viewport.height + .06);
    near(pads[0].x, cameras.x);
    near(pads[1].x + pads[1].width, cameras.x + cameras.width);
    near(pads[0].y, pads[1].y);
    assert.equal(hitAreas.length, 2);
    for (let i = 0; i < 2; i++) {
      assert(pads[i].y >= cameras.y + cameras.height);
      near(pads[i].x, surfaces[i].x);
      near(pads[i].y, surfaces[i].y);
      near(pads[i].width, surfaces[i].width);
      near(surfaces[i].width, surfaces[i].height);
      assert(hitAreas[i].width >= streams[i === 0 ? 0 : 2].width / 2);
      assert(hitAreas[i].height >= streams[i === 0 ? 0 : 2].width / 2);
    }
    assert(actions.width > streams[1].width, "The lower controls reclaim horizontal space");
    if (label === "narrow") assert(actions.y >= pads[0].y + pads[0].height, "Center controls stack below both pads at narrow widths");
    else assert(actions.x >= pads[0].x + pads[0].width && actions.x + actions.width <= pads[1].x);
    assert.equal(await evaluate(() => {
      const left = document.querySelector(".workspace-actions");
      return left.querySelectorAll(".gain-slider").length === 4 &&
        left.querySelectorAll("[role='switch']").length === 4;
    }), true, "The middle contains gain, invert and rectify controls");
    await save(`mirror-link-${label}`);
    if (label === "wide" || label === "height-capped") assert(original.overflow[1], "Cameras keep their width and the lower area scrolls");
    await evaluate(() => {
      const scroller = document.querySelector(".mirror-workspace").closest(".main");
      scroller.scrollTop = scroller.scrollHeight;
    });
    await settlePaint();
    const controlsVisible = await metrics();
    assert(controlsVisible.actions.y >= viewport.y && controlsVisible.actions.y + controlsVisible.actions.height <= viewport.y + viewport.height + .06,
      `Controls are reachable by scrolling at ${w} × ${h}: ${JSON.stringify(controlsVisible.actions)}`);
    if (label === "height-capped") await save("mirror-link-scrolled");
    await evaluate(() => document.querySelector(".left-pad .position-pad").scrollIntoView({ block: "nearest" }));
    await settlePaint();
    const beforeSteering = await metrics();

    const point = await evaluate(() => {
      const r = document.querySelector(".left-pad .pos-pad").getBoundingClientRect();
      return { x: Math.round(r.x + r.width * .62), y: Math.round(r.y + r.height * .45) };
    });
    const volts = () => evaluate(() => window.captureMirrorLinkSnapshot().telemetry.volt.L);
    const before = await volts();
    await move("mouseMoved", point.x, point.y);
    await settlePaint();
    assert.deepEqual(await metrics(), beforeSteering, "Pad hover must not reshape the workspace");
    await move("mousePressed", point.x, point.y, { button: "left", buttons: 1, clickCount: 1 });
    await move("mouseMoved", point.x + 12, point.y - 8, { button: "left", buttons: 1 });
    await settlePaint();
    assert.deepEqual(await metrics(), beforeSteering, "A held pad drag must not reshape the workspace");
    await move("mouseReleased", point.x + 12, point.y - 8, { button: "left", buttons: 0, clickCount: 1 });
    assert.notDeepEqual(await volts(), before, "Pad drag still steers its eye");
    await evaluate(() => document.querySelector(".scan-row .scan-button").click());
    await settlePaint();
    assert.equal(await evaluate(() => window.captureMirrorLinkSnapshot().telemetry.scan), null);
    assert.deepEqual(await metrics(), beforeSteering, "Scan state and status text must not reshape the workspace");
    await evaluate(() => {
      document.querySelector(".mirror-workspace").closest(".main").scrollTop = 0;
      document.querySelector(".mirror-controls .drawer-button").click();
    });
    await settlePaint();
    const expanded = await metrics();
    assert(expanded.overflow[1], "An expanded drawer should reserve scroll clearance");
    assert.deepEqual(expanded.streams, streams);
    assert.deepEqual(expanded.canvases, canvases);
    assert.deepEqual(expanded.actions, actions);
    assert.deepEqual(expanded.surfaces, surfaces);
    manifest[`workspace-${label}`] = original;
    console.log(`${w} × ${h}: three ${canvases[0].width} × ${canvases[0].height} canvases; ${hitAreas[0].width}px pad; ${workspace.width}px body`);
  }
}

async function verifyBrightness(initial) {
  const baseline = await saveSnapshot("baseline");
  assert(initial.canvases.every(({ filter }) => filter === "none"));
  const { left, top } = initial.canvases[0].rect;
  const rect = { x: Math.max(0, Math.ceil(left)) + 20, y: Math.max(0, Math.ceil(top)) + 20, width: 128, height: 128 };
  const before = await window.webContents.capturePage(rect, { stayHidden: true });
  await window.webContents.executeJavaScript(
    `document.querySelector('[role="switch"][aria-label="L invert brightness"]').click()`,
  );
  for (let attempt = 0; attempt < 80; attempt++) {
    const ready = await window.webContents.executeJavaScript(
      'getComputedStyle(document.querySelector(".cameras .stream canvas")).filter === "invert(1)"',
    );
    if (ready) break;
    if (attempt === 79) throw new Error("Brightness control did not invert the production camera canvas");
    await delay(25);
  }
  const inverted = await saveSnapshot("inverted");
  assert(inverted.session.display_profiles.L.output_invert);
  assert.deepEqual(inverted.session.scan_profiles, baseline.session.scan_profiles);
  assert.deepEqual(inverted.frames, baseline.frames);
  assert(JSON.stringify(inverted.telemetry) === JSON.stringify(baseline.telemetry),
    "Inverting the preview changed the recorded decoder or scan telemetry");
  await delay(150);
  const live = await window.webContents.capturePage(rect, { stayHidden: true });
  const { canvases } = await load("snapshot=inverted");
  assert.equal(canvases[0].filter, "invert(1)");
  const restored = await window.webContents.capturePage(rect, { stayHidden: true });
  const off = before.toBitmap(), on = live.toBitmap(), replay = restored.toBitmap();
  const { width: bitmapWidth, height: bitmapHeight } = before.getSize();
  const pixels = bitmapWidth * bitmapHeight;
  assert.equal(off.length, pixels * 4);
  let exactReplay = 0;
  for (let i = 0; i < off.length; i += 4) {
    if (Math.abs(on[i] - replay[i]) <= 2) exactReplay++;
  }
  assert(exactReplay > pixels * .99, "Replay did not reproduce the live inverted camera crop");
  let complemented = 0;
  for (let i = 0; i < off.length; i += 4) {
    if (Math.abs(off[i] - on[i]) > 32 && Math.abs(off[i] + on[i] - 255) <= 2) complemented++;
  }
  assert(complemented > pixels * .8, "Expected visibly complemented pixels in production camera crop");
  await save("11b-brightness-inverted");
  const restoredBaseline = await load("snapshot=baseline");
  assert(restoredBaseline.canvases.every(({ filter }) => filter === "none"));
  assert((await window.webContents.capturePage(rect, { stayHidden: true })).toBitmap().equals(off),
    "Replay did not reproduce the baseline camera crop");
  await save("11a-brightness-baseline");
  manifest.brightness = { pixels, complemented, restoredWithinTwoLevels: exactReplay, baselineRestoredExactly: true };
  console.log(`Verified replayed brightness inversion in ${complemented}/${pixels} pixels`);
}

async function main() {
  await app.whenReady();
  mkdirSync(out, { recursive: true });
  window = new BrowserWindow({
    show: false, frame: false, useContentSize: true, width, height,
    webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  // The capture renderer can only fetch the local preview.
  window.webContents.session.webRequest.onBeforeRequest((details, callback) =>
    callback({ cancel: !details.url.startsWith(base) }));
  window.webContents.on("render-process-gone", (_event, info) => console.error(info));
  if (check === "--inspectors" || check === "--layout") {
    if (check === "--inspectors") await verifyInspectors();
    else await verifyWorkspaceLayout();
    writeFileSync(join(out, "layout-observations.json"), JSON.stringify(manifest, null, 2) + "\n");
    return;
  }
  const initial = await load("drawer=440");
  await save("01-main-layout-and-dividers");
  await save("02a-wide-matrix", crop(initial.rects.wide));
  await save("02b-tall-matrix", crop(initial.rects.tall));
  const compassClip = ({ rects: { dial, scope } }) => crop({ ...dial, height: scope.top - dial.top }, 8);
  await save("03a-compass-before-reverse", compassClip(initial));
  await save("05-clean-scope", crop(initial.rects.scope, 1));
  const { matrix: [wide, tall] } = initial;
  assert(wide.content.width >= wide.viewport.width - 3, "Wide matrix does not fill viewport width");
  assert(tall.content.height >= tall.viewport.height - 3, "Tall matrix does not fill viewport height");
  assert(initial.grid.every(x => x === "false") && initial.grid.length === 2 && initial.sampleOverlayPaths === 0);
  assert(!initial.rawLight && initial.conciseScope && initial.controlsParagraphs === 0);
  assert.deepEqual(initial.frequency, ["47.25 Hz", "52.75 Hz"]);
  assert.equal(initial.dials[0].ticks, 24);
  await verifyBrightness(initial);
  const reversed = await load("drawer=440&reversed");
  await save("03b-compass-after-reverse", compassClip(reversed));
  assert.equal(Math.abs(reversed.dials[0].value - initial.dials[0].value), 180);
  const beforeSeam = await load("drawer=440&phase=359.8");
  await save("04a-phase-before-zero-frequency", crop(beforeSeam.rects.dial));
  const afterSeam = await load("drawer=440&phase=0.2");
  await save("04b-phase-after-zero-frequency", crop(afterSeam.rects.dial));
  assert(2 * Math.PI - beforeSeam.dials[1].value + afterSeam.dials[1].value < 0.01);
  const grid = await load("drawer=440&grid");
  assert(grid.grid.every(x => x === "true") && grid.grid.length === 2 && grid.sampleOverlayPaths === 2);
  await save("06b-grid-legend-and-overlay-on");
  await load("drawer=440");
  await save("06a-grid-legend-and-overlay-off");
  const pad = await load("");
  await save("07-mirror-position-pad", crop(pad.rects.pad));
  await load("drawer=440&empty");
  await save("08-empty-matrix");
  await load("ring");
  await save("09-ring-and-partial-ring");
  await verifyInspectors();
  await verifyInteractions();
  await verifyDrawer();
  writeFileSync(join(out, "layout-observations.json"), JSON.stringify(manifest, null, 2) + "\n");
}

function close(code) {
  if (window && !window.isDestroyed()) window.destroy();
  rmSync(userData, { force: true, recursive: true });
  app.exit(code);
}

main().then(() => close(0), error => {
  console.error(error.stack ?? error);
  close(1);
});
