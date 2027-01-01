<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Settings window body (async; mounted under ConfigWindow's <Suspense>). Fixed
  tab header + two tabs: GLOBAL config (bound to the shared `["config"]` doc via
  `useConfigRef` so edits apply live across windows) and per-triple DEVICE config
  (overrides + the full calibration-data inventory, so orphaned entries for
  disconnected rigs stay reachable; the connected rig is selected by default).
-->
<script setup lang="ts">
import UiCameraMark from "@src/ui/UiCameraMark.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiDialog from "@src/ui/UiDialog.vue";
import UiPanel from "@src/ui/UiPanel.vue";
import UiRow from "@src/ui/UiRow.vue";
import UiSelect from "@src/ui/UiSelect.vue";
import UiTabs from "@src/ui/UiTabs.vue";
import UiTextField from "@src/ui/UiTextField.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import ConfirmPopover from "@src/ui/ConfirmPopover.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import { titleWhileCut } from "@src/ui/cut-title";
import "@src/ui/native-controls.css";
import { computed, onMounted, ref, toRaw, watch } from "vue";
import Store from "@lib/store";
import { wireEncode } from "@lib/store-codec";
import { getCameraKey, ROLE, type Role } from "@lib/camera-config";
import { useConfigRef } from "@lib/config";
import { anaglyphCards, type AnaglyphStyle } from "../../../docs/schema/anaglyph";
import TeleCanvasSettings from "@src/components/telecanvas/TeleCanvasSettings.vue";
import {
  enumerateCalibrationData,
  deleteCalibrationEntry,
  enumerateRecords,
  recordsForTriple,
  connectedEyeKeys,
  aggregateBlock,
  contentText,
  recordRow,
  categoryTitle,
  DEFAULT_BASELINE_MM,
  connectedTripleHash,
  orderTriples,
  defaultTripleSelection,
  type CalStore,
  type CalEntry,
  type CalCategory,
  type KnownCamera,
  type TripleConfig,
} from "@lib/calibration-data";
import {
  recordStore,
  addAssociation,
  aggregateRecords,
  buildDeviceExport,
  buildRecordExport,
  decideImport,
  removeAssociations,
  tripleAssociationMatcher,
  makeRecord,
  recordId,
  type CalibrationRecord,
  type RecordInner,
  type DeviceExportFile,
  type RecordExportFile,
  DEVICE_EXPORT_SCHEMA,
  RECORD_EXPORT_SCHEMA,
} from "@lib/calibration-records";
import {
  OVERLAY_DOC,
  OVERLAY_OFF,
  overlayActiveFor,
  type OverlayState,
} from "@lib/calibration-overlay";
import CalibrationVisualizer from "../components/CalibrationVisualizer.vue";
import ControllerCalibration from "./ControllerCalibration.vue";
import { useProbeCameras } from "../composables/useProbeCameras";

// ---- Tabs (fixed header; only the content below scrolls) -------------------
type Tab = "global" | "device";
const TABS = [{ value: "global", label: "Global config" }, { value: "device", label: "Device config" }] as const;
const activeTab = ref<Tab>("global");
// One shared scroller hosts both v-show sections (preserves expanded/transient
// state across switches) — reset it on tab change so Device doesn't open
// pre-scrolled to Global's offset.
const tabContent = ref<HTMLElement | null>(null);
watch(activeTab, () => tabContent.value?.scrollTo({ top: 0 }));

// ---- App-level config (live, writable refs over the shared document) --------
const default_save_dir = await useConfigRef("default_save_dir");
const record_compression = await useConfigRef("record_compression");
const cal_marker_size_mm = await useConfigRef("cal_marker_size_mm");
const cal_marker_ratio = await useConfigRef("cal_marker_ratio");
// Anaglyph style: live-writable ref over the shared
// config doc. The card view-models (label + literal swatch colors + selection)
// come from the SHARED `docs/schema/anaglyph` helper so the cards render the
// exact same truth the viewer/native brick compose. Clicking a card writes the
// style — applies live (disparity-scope center Anaglyph view + viewer 3D).
const anaglyph_style = await useConfigRef("anaglyph_style");
// Auto-close a projection window once ALL its panes have terminated.
// Default ON.
const projection_auto_close = await useConfigRef("projection_auto_close");
// Profiler node-graph hover-card behavior. Same doc key the profiler window
// reads live over the shared config doc.
const profiler_hover_card = await useConfigRef("profiler_hover_card");
const scan_laps = await useConfigRef("scan_laps");
// The packaged app looks for a newer release on GitHub daily.
const update_check = await useConfigRef("update_check");
const anaglyphCardList = computed(() => anaglyphCards(anaglyph_style.value));
function selectAnaglyph(style: AnaglyphStyle): void {
  anaglyph_style.value = style;
}

// Live writability check for the save dir (empty = auto, always OK).
const saveDirValid = ref(true);
async function checkSaveDir() {
  const v = (default_save_dir.value ?? "").trim();
  saveDirValid.value = v === "" ? true : await window.foveaBridge.validateWritablePath(v);
}
void checkSaveDir();
function setSaveDir(value: string) {
  default_save_dir.value = value;
  void checkSaveDir();
}

// ---- Known cameras (friendly names) ----------------------------------------
const cameras = ref<KnownCamera[]>([]);
const probed = useProbeCameras();

// ---- Calibration data enumeration ------------------------------------------
const calStore: CalStore = {
  list: (...s) => Store.list(...s),
  read: (s, f) => Store.read(s, f),
  clear: (...s) => Store.clear(...s),
};

const entries = ref<CalEntry[]>([]);
const loading = ref(false);
// The hash of the currently-connected rig (one camera each of role L/C/R), or
// null when no complete rig is plugged in — the Device tab's default selection.
const connectedKey = ref<string | null>(null);

async function refresh() {
  loading.value = true;
  try {
    entries.value = await enumerateCalibrationData(calStore, cameras.value);
    connectedKey.value = await connectedTripleHash(cameras.value);
    await refreshRecords();
    await refreshNicknames();
  } finally {
    loading.value = false;
  }
}

const grouped = computed(() => {
  const order: CalCategory[] = ["triples", "calibrate-intrinsic", "calibrate-extrinsic"];
  return order
    .map((category) => ({
      category,
      title: categoryTitle(category),
      items: entries.value.filter((e) => e.category === category),
    }))
    .filter((g) => g.items.length > 0);
});

const entryId = (e: CalEntry) => `${e.category}/${e.key}`;

// ---- Device-config triple selection ----------------------------------------
// The configured triples, connected-first (pure ordering — see
// `@lib/calibration-data`). The selector + default resolution consume this.
const orderedTriples = computed(() => orderTriples(entries.value, connectedKey.value));
const selectedTripleKey = ref<string | null>(null);
const selectedTriple = computed(
  () => orderedTriples.value.find((t) => t.key === selectedTripleKey.value) ?? null,
);
const tripleOptions = computed(() => orderedTriples.value.map((t) => ({
  value: t.key,
  label: [nicknames.value[t.key], t.label, t.detail].filter(Boolean).join(" · "),
})));

// Reactive triple docs, opened lazily on selection. `Store.open` returns a
// reactive object; mutating one field re-persists the WHOLE document, so
// drift_l/drift_r (and any other field) are preserved.
const tripleDocs = ref<Record<string, TripleConfig>>({});

async function openTripleDoc(key: string) {
  if (!(key in tripleDocs.value))
    tripleDocs.value[key] = await Store.open<TripleConfig>(["triples", key]);
}

// Keep the selection valid: default to the connected rig (else the first
// triple) whenever the current selection disappears or was never made.
watch(
  orderedTriples,
  (list) => {
    if (selectedTripleKey.value && list.some((t) => t.key === selectedTripleKey.value))
      return;
    selectedTripleKey.value = defaultTripleSelection(list)?.key ?? null;
  },
  { immediate: true },
);
// Record multi-selection — declared BEFORE the immediate watcher below, which
// clears it on triple switch (an immediate watcher runs at setup: referencing a
// later `const` hits the temporal dead zone, rejects the async setup, and spins
// the Suspense forever).
const selectedIds = ref<Set<string>>(new Set());
// Open the selected triple's reactive doc so the per-triple fields bind to it.
watch(
  selectedTripleKey,
  (key) => {
    // A record selection never survives a triple switch — a stale set left the
    // "Aggregate N" header button live while aggregateSelected() filtered to
    // the NEW triple's records and silently no-opped.
    selectedIds.value = new Set();
    if (key) void openTripleDoc(key);
  },
  { immediate: true },
);

/** Read a triple's current zoom_override (0 / absent = none). */
function zoomOf(key: string): number {
  const v = tripleDocs.value[key]?.zoom_override;
  return typeof v === "number" ? v : 0;
}
/** Write a triple's zoom_override: 0/blank CLEARS the field, >0 stores it — the
 *  doc's other fields (drift_l/drift_r) ride along untouched on re-persist. */
function setZoom(key: string, value: number) {
  const doc = tripleDocs.value[key];
  if (!doc) return;
  if (!value || value <= 0) delete doc.zoom_override;
  else doc.zoom_override = value;
}

/** Read a triple's baseline_mm override (0 / absent = none → use app default). */
function baselineOf(key: string): number {
  const v = tripleDocs.value[key]?.baseline_mm;
  return typeof v === "number" ? v : 0;
}
/** Write a triple's baseline_mm: 0/blank CLEARS the field (fall back to the app
 *  default), >0 stores it — other fields ride along untouched on re-persist. */
function setBaseline(key: string, value: number) {
  const doc = tripleDocs.value[key];
  if (!doc) return;
  if (!value || value <= 0) delete doc.baseline_mm;
  else doc.baseline_mm = value;
}

/** Read a triple's trigger settle hold — stored in µs (protocol units), edited
 *  here in ms (0 / absent = no hold). */
function settleMsOf(key: string): number {
  const v = tripleDocs.value[key]?.settle_time_us;
  return typeof v === "number" ? v / 1000 : 0;
}
function setSettleMs(key: string, ms: number) {
  const doc = tripleDocs.value[key];
  if (!doc) return;
  if (!ms || ms <= 0) delete doc.settle_time_us;
  else doc.settle_time_us = Math.round(ms * 1000);
}

async function doDelete(e: CalEntry) {
  await deleteCalibrationEntry(calStore, e);
  delete tripleDocs.value[e.key];
  // Dropping the selected triple's doc → let the watcher re-resolve a default.
  if (e.category === "triples" && selectedTripleKey.value === e.key)
    selectedTripleKey.value = null;
  await refresh();
}

// ---- Per-triple NICKNAME (calibration-records-v2) --------------------------
/** Read a triple's nickname (empty = none). Rides the reactive triple doc. */
function nicknameOf(key: string): string {
  const v = tripleDocs.value[key]?.nickname;
  return typeof v === "string" ? v : "";
}
/** Write a triple's nickname: blank CLEARS it, else stores the trimmed value —
 *  other fields ride along untouched on re-persist. Commit on @change so an
 *  in-progress space isn't stored mid-type. */
function setNickname(key: string, value: string): void {
  const doc = tripleDocs.value[key];
  if (!doc) return;
  const t = value.trim();
  if (!t) delete doc.nickname;
  else doc.nickname = t;
  nicknames.value = { ...nicknames.value, [key]: t };
}

// ---- Calibration records (list, aggregate, inspect, import/export) ---------
const records = ref<CalibrationRecord[]>([]);
// Per-triple nicknames for the selector dialog (read for every triple, not just
// the selected one whose doc is opened reactively).
const nicknames = ref<Record<string, string>>({});
const inspecting = ref<CalibrationRecord | null>(null);
const message = ref<string | null>(null);
// Cross-window overlay toggle — a main-backed doc so the calibrate-extrinsic
// view (or any StreamView) shows the overlay live when it targets its camera.
const overlayState = await Store.open<OverlayState, OverlayState>(OVERLAY_DOC, {
  ...OVERLAY_OFF,
});
// Pending device-config import awaiting a cross-triple nickname.
const pendingDeviceImport = ref<{ bundle: DeviceExportFile; nickname: string } | null>(null);

function notify(msg: string): void {
  message.value = msg;
  setTimeout(() => {
    if (message.value === msg) message.value = null;
  }, 3200);
}

/** The live L/R camera keys of the selected triple (only when it is the
 *  connected rig — a disconnected triple can't resolve its camera keys, so
 *  legacy cameraKey-bound records only surface on the connected rig). */
const liveKeys = computed<string[]>(() =>
  selectedTriple.value?.connected ? connectedEyeKeys(cameras.value) : [],
);
/** Records bound to the selected triple, latest-first. */
const tripleRecords = computed<CalibrationRecord[]>(() =>
  selectedTripleKey.value
    ? recordsForTriple(records.value, selectedTripleKey.value, liveKeys.value)
    : [],
);
const recordRows = computed(() => tripleRecords.value.map((record) => ({ record, row: recordRow(record) })));
const selectedCount = computed(() => selectedIds.value.size);
const selectedRecords = computed(() => tripleRecords.value.filter((r) => selectedIds.value.has(r.id)));
const aggregateBlocked = computed(() => aggregateBlock(selectedRecords.value));
// The inspect visualizer is extrinsic-only — its dataset, or null for intrinsic.
const inspectDataset = computed(() =>
  inspecting.value?.inner.kind === "extrinsic" ? inspecting.value.inner.dataset : null,
);

async function refreshRecords(): Promise<void> {
  records.value = await enumerateRecords(calStore);
  selectedIds.value = new Set(); // selection is index-fragile across a reload
}

/** Read every triple's nickname (for the selector dialog). */
async function refreshNicknames(): Promise<void> {
  const map: Record<string, string> = {};
  for (const t of orderedTriples.value) {
    const doc = await Store.read<TripleConfig>(["triples", t.key], {});
    if (typeof doc.nickname === "string" && doc.nickname.trim())
      map[t.key] = doc.nickname.trim();
  }
  nicknames.value = map;
}

/** Persist a full record doc (whole-doc replace through main; wire-encoded —
 *  record datasets may carry Mats whose attached props structured clone
 *  strips, see store-codec wire framing). */
async function writeRecord(rec: CalibrationRecord): Promise<void> {
  await window.foveaBridge.patchStore(
    [recordStore(rec.inner.kind), rec.id],
    wireEncode([{ replace: rec }]),
  );
}

function toggleSelect(id: string): void {
  const next = new Set(selectedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedIds.value = next;
}

/** The camera key an association to the selected triple should use for `role`:
 *  the live eye camera when connected, else a synthetic triple-scoped key (so a
 *  disconnected-target import still binds + surfaces via the triple hash). */
function eyeKeyForRole(role?: string): string {
  if (role && selectedTriple.value?.connected) {
    const cam = cameras.value.find((c) => c.role === role);
    if (cam) return getCameraKey(cam);
  }
  return `${selectedTripleKey.value}:${role ?? "?"}`;
}

/** Would discarding this record from the selected triple orphan it (→ trash)? */
function wouldOrphan(rec: CalibrationRecord): boolean {
  if (!selectedTripleKey.value) return false;
  return removeAssociations(
    rec,
    tripleAssociationMatcher(selectedTripleKey.value, liveKeys.value),
  ).orphaned;
}

async function doDiscardRecord(rec: CalibrationRecord): Promise<void> {
  if (!selectedTripleKey.value) return;
  // A discarded record must not stay overlaid: the toggle row disappears from
  // the list with it, leaving the live view stuck with no affordance to turn
  // the marks off.
  if (overlayState.recordId === rec.id) Object.assign(overlayState, OVERLAY_OFF);
  const { record, orphaned } = removeAssociations(
    rec,
    tripleAssociationMatcher(selectedTripleKey.value, liveKeys.value),
  );
  if (orphaned) {
    // Refcount hit 0 → move the file to the OS trash (recoverable).
    await window.foveaBridge.trashStoreDoc([recordStore(rec.inner.kind), rec.id]);
  } else {
    await writeRecord(record);
  }
  await refreshRecords();
}

async function aggregateSelected(): Promise<void> {
  const sel = selectedRecords.value;
  if (aggregateBlocked.value || !selectedTripleKey.value) return;
  const first = sel[0]!.outer.associations[0];
  const agg = await aggregateRecords(sel, {
    created: new Date().toISOString(),
    label: `Aggregate of ${sel.length}`,
    association: {
      cameraKey: first?.cameraKey ?? eyeKeyForRole(first?.role),
      tripleHash: selectedTripleKey.value,
      role: first?.role,
    },
  });
  await writeRecord(agg);
  await refreshRecords();
}

async function exportRecord(rec: CalibrationRecord): Promise<void> {
  const file = buildRecordExport(rec, new Date().toISOString());
  const text = JSON.stringify(file, null, 2);
  if (await window.foveaBridge.exportJson(`calibration-${rec.id.slice(0, 8)}`, text)) notify("Record exported.");
}

async function importRecordFile(): Promise<void> {
  if (!selectedTripleKey.value) return;
  const text = await window.foveaBridge.importJson();
  if (!text) return;
  let file: RecordExportFile;
  try {
    file = JSON.parse(text);
  } catch {
    notify("Not valid JSON.");
    return;
  }
  if (file.schema !== RECORD_EXPORT_SCHEMA || !file.record) {
    notify("Not a calibration-record file.");
    return;
  }
  const mismatch = await importOneRecord(file.record);
  await refreshRecords();
  notify(
    mismatch
      ? "Record imported — WARNING: an existing record shares this id but its data differs."
      : "Record imported.",
  );
}

/** Import one record (external file or device bundle) into the selected triple:
 *  existing id → add an association; else create. Warns on an inner-data
 *  mismatch (corrupt bundle). */
async function importOneRecord(incoming: RecordExportFile["record"]): Promise<boolean> {
  // Look up by the RECOMPUTED id (never trust the file's declared id) so a
  // corrupt bundle can't clobber an unrelated record. Returns whether an
  // inner-data mismatch was detected — the CALLER folds it into its toast (a
  // notify here was overwritten by the bundle path's success toast and never
  // seen).
  const trueId = await recordId(incoming.inner);
  const dir = recordStore((incoming.inner as RecordInner).kind);
  const existing = await Store.read<CalibrationRecord | null>([dir, trueId], null);
  const decision = await decideImport(incoming, existing?.inner ? existing : null);
  const assoc = {
    cameraKey: eyeKeyForRole(incoming.role),
    tripleHash: selectedTripleKey.value ?? undefined,
    role: incoming.role,
  };
  if (decision.action === "associate" && existing) {
    await writeRecord(addAssociation(existing, assoc));
  } else {
    const rec = await makeRecord(incoming.inner, {
      created: incoming.created ?? new Date().toISOString(),
      label: incoming.label,
      sources: incoming.sources,
      associations: [assoc],
    });
    await writeRecord(rec);
  }
  return decision.dataMismatch === true;
}

// ---- Device-config import / export / clear ---------------------------------
async function exportDevice(): Promise<void> {
  if (!selectedTripleKey.value) return;
  const doc = tripleDocs.value[selectedTripleKey.value];
  const config = doc ? { ...toRaw(doc) } : {};
  const bundle = buildDeviceExport(config, tripleRecords.value, {
    now: new Date().toISOString(),
    sourceTripleHash: selectedTripleKey.value,
  });
  const name = `device-${nicknames.value[selectedTripleKey.value] || selectedTripleKey.value.slice(0, 8)}`;
  if (await window.foveaBridge.exportJson(name.replace(/\s+/g, "-"), JSON.stringify(bundle, null, 2)))
    notify("Device config exported (with associated records).");
}

async function importDevice(): Promise<void> {
  if (!selectedTripleKey.value) return;
  const text = await window.foveaBridge.importJson();
  if (!text) return;
  let bundle: DeviceExportFile;
  try {
    bundle = JSON.parse(text);
  } catch {
    notify("Not valid JSON.");
    return;
  }
  if (bundle.schema !== DEVICE_EXPORT_SCHEMA) {
    notify("Not a device-config file.");
    return;
  }
  const crossTriple =
    !!bundle.sourceTripleHash && bundle.sourceTripleHash !== selectedTripleKey.value;
  if (crossTriple) {
    // Importing another rig's config → prompt for a fresh nickname.
    pendingDeviceImport.value = { bundle, nickname: "" };
    return;
  }
  await applyDeviceImport(bundle, (bundle.config.nickname as string | undefined) ?? undefined);
}

async function confirmDeviceImport(): Promise<void> {
  const p = pendingDeviceImport.value;
  if (!p) return;
  await applyDeviceImport(p.bundle, p.nickname.trim() || undefined);
  pendingDeviceImport.value = null;
}

async function applyDeviceImport(
  bundle: DeviceExportFile,
  nickname: string | undefined,
): Promise<void> {
  const key = selectedTripleKey.value;
  if (!key) return;
  await openTripleDoc(key);
  const doc = tripleDocs.value[key];
  if (doc) {
    const cfg: Record<string, unknown> = { ...bundle.config, nickname };
    for (const [k, v] of Object.entries(cfg)) {
      if (v === undefined || v === "") delete (doc as Record<string, unknown>)[k];
      else (doc as Record<string, unknown>)[k] = v;
    }
  }
  let mismatches = 0;
  for (const r of bundle.records) if (await importOneRecord(r)) mismatches++;
  await refresh();
  // One toast carries everything — a per-record warning toast was overwritten
  // by this success toast and never seen.
  notify(
    `Imported device config (${bundle.records.length} record${bundle.records.length === 1 ? "" : "s"})` +
      (mismatches ? ` — WARNING: ${mismatches} with a data mismatch.` : "."),
  );
}

async function doClearDevice(): Promise<void> {
  const key = selectedTripleKey.value;
  if (!key) return;
  const doc = tripleDocs.value[key];
  if (!doc) return;
  for (const k of Object.keys(doc)) delete (doc as Record<string, unknown>)[k];
  nicknames.value = { ...nicknames.value, [key]: "" };
  notify("Device settings reset to defaults.");
}

// ---- Inspect + live overlay ------------------------------------------------
function inspectRecord(rec: CalibrationRecord): void {
  // The observed-vs-projected visualizer is extrinsic-only.
  if (rec.inner.kind !== "extrinsic") return;
  inspecting.value = rec;
}
function overlayOn(rec: CalibrationRecord): boolean {
  return overlayActiveFor(overlayState, rec.outer.associations[0]?.cameraKey ?? "") &&
    overlayState.recordId === rec.id;
}
function toggleOverlay(rec: CalibrationRecord): void {
  if (overlayState.recordId === rec.id) {
    overlayState.recordId = null;
    overlayState.cameraKey = null;
    overlayState.role = null;
  } else {
    overlayState.recordId = rec.id;
    overlayState.cameraKey = rec.outer.associations[0]?.cameraKey ?? null;
    overlayState.role = rec.outer.associations[0]?.role ?? null;
  }
}

onMounted(() => {
  // Re-resolve friendly names when the known cameras change.
  watch(probed, (list) => {
    cameras.value = list ?? [];
    void refresh();
  }, { immediate: true });
});
</script>

<template>
  <div class="config-root ui-controls native-controls">
    <UiTabs v-model="activeTab" label="Settings sections" :options="TABS" />

    <div ref="tabContent" class="tab-content">
      <section v-show="activeTab === 'global'" class="columns">
        <div class="column choices">
          <UiPanel class="files" title="Files" line>
            <UiRow label="Save directory" title="Base folder of new captures and recordings · empty: an external drive, else ~/Downloads · red: not writable">
              <UiTextField :model-value="default_save_dir ?? ''" label="Default save directory" :invalid="!saveDirValid"
                placeholder="auto" @update:model-value="setSaveDir" />
            </UiRow>
            <UiRow label="Compression" title="For new recordings · zlib is lossless, but may drop frames with three 12-bit cameras at full rate">
              <UiSelect class="field" v-model="record_compression" label="Recording compression" :options="[{ value: 'none', label: 'None (raw)' }, { value: 'zlib', label: 'zlib (lossless)' }]" />
            </UiRow>
          </UiPanel>

          <UiPanel class="marker" title="Calibration marker" line>
            <UiRow label="Marker size" title="Applies live to open Extrinsic / Drift calibration windows.">
              <UiNumberField class="field" v-model="cal_marker_size_mm" label="Calibration marker size" unit="mm" :min="1" :max="1000" :step="1" :digits="1" />
            </UiRow>
            <UiRow label="Center marker" title="Size of the center marker, of the others. Applies live.">
              <UiNumberField class="field" v-model="cal_marker_ratio" label="Center marker" unit="×" :min="0.1" :max="2" :step="0.01" :digits="2" />
            </UiRow>
          </UiPanel>

          <UiPanel class="application" title="Application" line>
            <UiRow label="Anaglyph style" title="Left/right eye colors for the anaglyph 3D view. Applies live to Disparity Scope's Anaglyph view and the viewer's 3D mode.">
              <div class="anaglyph" role="group" aria-label="Anaglyph style">
                <UiButton v-for="card in anaglyphCardList" :key="card.style" class="swatch" :class="{ selected: card.selected }" :pressed="card.selected"
                  :aria-label="card.label" :title="`${card.label} · left ${card.leftColor}, right ${card.rightColor}`" @click="selectAnaglyph(card.style)">
                  <span :class="{ bright: card.leftColor.toLowerCase() === 'cyan' }" :style="{ backgroundColor: card.leftCss }">L</span><span :class="{ bright: card.rightColor.toLowerCase() === 'cyan' }" :style="{ backgroundColor: card.rightCss }">R</span>
                </UiButton>
              </div>
            </UiRow>
            <UiRow label="Auto-close" title="Close a projection window about 10 s after its last stream ends · off: it keeps the last pictures">
              <UiToggle :model-value="projection_auto_close ?? true" @update:model-value="projection_auto_close = $event" label="Auto-close empty projections" title="Close a projection window after its last stream ended" />
            </UiRow>
            <UiRow label="Profiler card" title="Where the pipeline-graph hover card sits. Applies live to an open Profiler.">
              <UiSelect class="field" v-model="profiler_hover_card" label="Profiler hover card" :options="[{ value: 'follow', label: 'Follow cursor' }, { value: 'corner', label: 'Snap to corner' }]" />
            </UiRow>
            <UiRow label="Scan laps" title="Who runs a settled scan · streamed: the app sends every lap · repeated: the controller repeats one">
              <UiSelect class="field" v-model="scan_laps" label="Scan laps" :options="[{ value: 'streamed', label: 'Streamed' }, { value: 'repeated', label: 'Repeated' }]" />
            </UiRow>
            <UiRow label="Check for updates" title="Ask GitHub once a day for the latest release · sends only the app's version, downloads nothing">
              <UiToggle :model-value="update_check ?? true" @update:model-value="update_check = $event" label="Check for updates" title="Ask GitHub once a day for the latest release" />
            </UiRow>
          </UiPanel>
        </div>

        <UiPanel class="column"><TeleCanvasSettings /></UiPanel>
      </section>

      <!-- Everything of one rig: its overrides and records on the left, the stores on the right. -->
      <section v-show="activeTab === 'device'" class="columns">
        <div class="column">
          <UiPanel title="Rig" line>
            <template #head>
              <UiSelect v-if="orderedTriples.length" class="triple" :model-value="selectedTripleKey ?? ''" title="Editing an unplugged rig saves to its stored config" label="Rig"
                :options="tripleOptions" @update:model-value="selectedTripleKey = $event" />
              <span v-else class="dim" title="No triples configured">—</span>
              <StateGlyph v-if="selectedTriple" :state="selectedTriple.connected ? 'ok' : 'idle'" :title="selectedTriple.connected ? 'Connected rig' : 'Not connected'" />
              <span v-if="selectedTripleKey" class="acts">
                <UiButton icon="file-export" variant="quiet" title="Export this rig's settings + records to a JSON file" aria-label="Export the rig" @click="exportDevice" />
                <UiButton icon="file-import" variant="quiet" title="Import a device-config JSON file into this rig" aria-label="Import into the rig" @click="importDevice" />
                <ConfirmPopover icon="reset" action="Reset the rig's settings" title="Reset this rig's settings to defaults — calibration records are kept" danger @confirm="doClearDevice" />
              </span>
            </template>
            <div v-if="selectedTripleKey" class="overrides">
              <UiRow label="Nickname" title="The rig's name in the rig picker and in Welcome · empty: the camera serials">
                <UiTextField :model-value="nicknameOf(selectedTripleKey)" label="Nickname" placeholder="optional" @update:model-value="setNickname(selectedTripleKey!, $event)" />
              </UiRow>
              <UiRow label="Zoom override" title="0 uses the calibration-measured magnification. Drives Disparity Scope's Auto match zoom at the next session start.">
                <UiNumberField class="field" :model-value="zoomOf(selectedTripleKey)" label="Zoom override" unit="×" :empty-value="0" placeholder="none"
                  :min="0" :max="100" :step="0.1" :digits="2" @update:model-value="setZoom(selectedTripleKey!, $event)" />
              </UiRow>
              <UiRow label="Baseline" title="Physical stereo baseline. Empty uses the app default. Sets Disparity Scope verge limits (next session) and calibration marker spacing (live).">
                <UiNumberField class="field" :model-value="baselineOf(selectedTripleKey)" label="Baseline" unit="mm" :empty-value="0" :placeholder="String(DEFAULT_BASELINE_MM)"
                  :min="0" :max="10000" :step="1" :digits="1" @update:model-value="setBaseline(selectedTripleKey!, $event)" />
              </UiRow>
              <UiRow label="Settle time" title="Trigger delay after a stream switch in Manual Control and Disparity Scope. Applies next session.">
                <UiNumberField class="field" :model-value="settleMsOf(selectedTripleKey)" label="Settle time" unit="ms" :empty-value="0" placeholder="none"
                  :min="0" :max="20" :step="0.1" :digits="3" @update:model-value="setSettleMs(selectedTripleKey!, $event)" />
              </UiRow>
            </div>
          </UiPanel>

          <UiPanel v-if="selectedTripleKey" title="Calibration records" line>
            <template #head>
              <span class="dim">{{ recordRows.length || "—" }}</span>
              <span class="acts">
                <UiButton icon="layers" variant="quiet" :disabled="!!aggregateBlocked"
                  :title="aggregateBlocked ?? 'Aggregate the selected records into a new record (sources are kept)'" @click="aggregateSelected">Aggregate{{ selectedCount >= 2 ? ` ${selectedCount}` : "" }}</UiButton>
                <UiButton icon="file-import" variant="quiet" title="Import a calibration record from a JSON file" aria-label="Import a record" @click="importRecordFile" />
              </span>
            </template>
            <div v-for="{ row, record } in recordRows" :key="row.id" class="entry ui-small">
              <UiToggle :model-value="selectedIds.has(row.id)" label="Select for aggregation" @update:model-value="toggleSelect(row.id)" />
              <span class="kind" :class="row.kind">{{ row.kind }}</span>
              <span class="name" @pointerenter="titleWhileCut">{{ contentText(row) }}</span>
              <UiCameraMark v-if="row.role && row.role in ROLE" class="role" :role="row.role as Role" /><span v-else class="role" />
              <span class="dim tag" :title="row.computed ? 'Computed from a solve of the whole rig, not captured' : undefined">{{ row.aggregated ? "aggregate" : row.label }}</span>
              <span class="dim time" title="Date of the calibration">{{ row.localeTime }}</span>
              <span class="acts">
                <UiButton icon="eye" variant="quiet" :pressed="overlayOn(record)" :disabled="row.kind !== 'extrinsic'" aria-label="Overlay"
                  :title="row.kind === 'extrinsic' ? 'Toggle live overlay on the calibration view' : 'Overlay is available for extrinsic records only'" @click="toggleOverlay(record)" />
                <UiButton icon="search" variant="quiet" :disabled="row.kind !== 'extrinsic'" aria-label="Inspect"
                  :title="row.kind === 'extrinsic' ? `Inspect (${row.computed ? 'computed' : 'observed'} vs projected)` : 'The visualizer is available for extrinsic records only'" @click="inspectRecord(record)" />
                <UiButton icon="file-export" variant="quiet" title="Export this record to a JSON file" aria-label="Export" @click="exportRecord(record)" />
                <ConfirmPopover icon="trash" :action="wouldOrphan(record) ? 'Discard the record' : 'Discard from this rig'" danger
                  :title="`Discard this record's association with this rig · ${wouldOrphan(record) ? 'the last one: the file moves to the OS trash (recoverable)' : 'the record stays for its other rigs'}`" @confirm="doDiscardRecord(record)" />
              </span>
            </div>
          </UiPanel>
        </div>

        <div class="column">
          <ControllerCalibration />

          <!-- Every stored document, also those of rigs that are not connected. -->
          <UiPanel title="Calibration data" line>
            <template #head>
              <span class="dim">{{ entries.length || (loading ? "" : "—") }}</span>
              <span class="acts"><UiButton icon="refresh" variant="quiet" title="Refresh calibration data" aria-label="Refresh" @click="refresh" /></span>
            </template>
            <template v-for="g in grouped" :key="g.category">
              <h4 class="text-subheading">{{ g.title }}</h4>
              <div v-for="e in g.items" :key="entryId(e)" class="entry ui-small">
                <StateGlyph v-if="e.category === 'triples' && e.key === connectedKey" state="ok" title="Connected rig" />
                <span class="name" :title="e.key">{{ e.label }}</span>
                <span class="dim">{{ e.detail }}</span>
                <span class="acts"><ConfirmPopover icon="trash" action="Delete permanently" danger
                  title="Delete this calibration data · permanent; a running app keeps its loaded copy until its next session" @confirm="doDelete(e)" /></span>
              </div>
            </template>
          </UiPanel>
        </div>
      </section>
    </div>

    <UiDialog title="Calibration record" :open="!!inspecting" @update:open="$event || (inspecting = null)">
      <div v-if="inspecting" class="viz-body">
        <CalibrationVisualizer v-if="inspectDataset" :dataset="inspectDataset" :computed="!!inspecting.inner.computed" />
      </div>
      <template #actions>
        <UiButton v-if="inspecting" icon="eye" :pressed="overlayOn(inspecting)" title="Toggle this record as a live overlay on the calibration view" @click="toggleOverlay(inspecting)">Overlay</UiButton>
      </template>
    </UiDialog>

    <!-- Another rig's file asks for this rig's name. -->
    <UiDialog title="Name this rig" :open="!!pendingDeviceImport" @update:open="$event || (pendingDeviceImport = null)">
      <UiTextField v-if="pendingDeviceImport" v-model="pendingDeviceImport.nickname" live label="Rig nickname" placeholder="Rig nickname"
        title="Imported from a different rig" @vue:mounted="({ el }: any) => (el as HTMLInputElement).focus()" @keyup.enter="confirmDeviceImport" />
      <template #actions>
        <UiButton @click="pendingDeviceImport = null">Cancel</UiButton>
        <UiButton variant="primary" @click="confirmDeviceImport">Import</UiButton>
      </template>
    </UiDialog>

    <div v-if="message" class="toast" role="status">{{ message }}</div>
  </div>
</template>

<style scoped>
.config-root { display: flex; flex-direction: column; block-size: 100%; }
.tab-content { flex: 1; min-block-size: 0; overflow-y: auto; }
/* Every field ends where its row does. */
.columns .column .field { flex: 1; inline-size: auto; }
.choices, .overrides { --w-label: var(--w-label-wide); --row-max: calc(var(--w-label) + var(--sp-4) + var(--w-slider)); }
.overrides { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, var(--w-label) + var(--w-slider)), 1fr)); gap: var(--sp-2) var(--sp-12); }
/* At the size it opens at, the choices stand in two columns over the TeleCanvas read-outs. */
@media (700px <= width < 900px) {
  .choices { display: grid; grid-template: auto 1fr / minmax(0, 1fr) minmax(0, 1fr); border-block-end: 1px solid var(--border); }
  .choices .marker, .choices .application { border-block-end: 0; }
  .choices .application { grid-area: 1 / 2 / span 2; border-inline-start: 1px solid var(--border); }
}
/* Below this a column is too narrow for the TeleCanvas read-outs. */
@media (min-width: 900px) {
  .columns { display: grid; grid-template-columns: repeat(2, minmax(0, calc(var(--w-slider) + var(--w-slider) + var(--sp-8)))); justify-content: center; min-block-size: 100%; }
  .columns:not(:has(.choices)) { grid-template-columns: repeat(2, minmax(0, var(--w-table-max))); }
  .column + .column { border-inline-start: 1px solid var(--border); }
}
.anaglyph { flex: 1; display: flex; gap: var(--sp-4); }
.anaglyph .swatch { flex: 1; overflow: hidden; padding: 0; }
.swatch :deep(.button-label) { flex: 1; display: flex; }
.swatch :deep(.button-label > span) { flex: 1; line-height: var(--h-caption); color: white; font-size: var(--fs-label); font-weight: var(--fw-strong); }
.swatch :deep(.button-label > .bright) { color: var(--bg-chrome); }
.swatch.selected { outline: 2px solid var(--accent-bright); }
/* Red once the row, or the buttons of a title, are pointed at. */
.entry:not(:hover, :focus-within), :not(.entry) > .acts:not(:hover, :focus-within) { --ui-danger: var(--text-muted); }
.acts { flex: none; display: flex; gap: var(--sp-2); margin-inline-start: auto; }
.dim { color: var(--text-muted); font-size: var(--fs-label); white-space: nowrap; }
h4 { margin-block-start: var(--sp-4); }
.entry { display: flex; align-items: center; gap: var(--sp-6); block-size: var(--h-control); white-space: nowrap; }
.entry + .entry { border-block-start: 1px solid var(--border); }
.name { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
.kind { flex: none; inline-size: 9ch; color: var(--text-muted); font-size: var(--fs-label); }
.kind.intrinsic { color: var(--accent-bright); }
.role { flex: none; inline-size: 2ch; }
.tag { flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; }
.time { flex: none; font-variant-numeric: tabular-nums; }
.viz-body { display: flex; inline-size: 72ch; max-inline-size: 100%; block-size: 60vh; }
.toast {
  position: fixed; z-index: 200; inset-block-end: var(--sp-12); inset-inline-start: 50%; transform: translateX(-50%);
  padding: var(--sp-6) var(--sp-12); border: 1px solid var(--border-strong); border-radius: var(--radius);
  background: var(--bg-elevated); color: var(--text-strong); box-shadow: 0 4px 16px var(--shadow);
}
</style>
