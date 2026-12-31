<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Shared capture-preview window body: the capture previews + SaveControls,
  parameterized by session name. A `debug`-class
  window (`kind: "capture"`) the camera icon toggles, mounted full-window by
  DebugWindow.

  The window is a viewer over ANY capturable app's session (the debugger
  pattern): it only reads the server-held capture resources (via the minimal `captureContract`
  — the WS telemetry stream carries every field regardless) and forwards save.
  `current_capture` is a per-window global, so constructing a `Capture` facade
  here does not collide with the app window's.

  The `session` prop is baked per-app by `debug-registry.ts` (the DebugWindow
  shell mounts this component without passing props, so the registry loader
  wraps it with the session name).
-->
<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { useSession } from "@lib/orchestrator/client";
import { isEmpty } from "@lib/util";
import type { FramePayload } from "@lib/orchestrator/protocol";
import { captureContract } from "./contract";
import Capture from "./index";
import StateGlyph from "@src/components/StateGlyph.vue";
import UiButton from "@src/ui/UiButton.vue";
import "@src/ui/native-controls.css";
import SaveControls from "./SaveControls.vue";
import PreviewMeta from "./preview-meta/index.vue";
import PreviewImage from "./preview-image/index.vue";
import { inOrder } from "./meta-line";

const props = defineProps<{ session: string }>();

// Observes the app's session through the minimal capture contract: this window
// only pulls held resources + forwards save.
const session = useSession(captureContract, props.session);

// The renderer-side save-path/save facade (SavePath UI + current_capture
// registration). Capture DRIVING lives in the app window — this window is a
// VIEWER that pulls the node's held resources.
const cap = new Capture(session, props.session);

// ── DATA-SOURCE SEAM ───────────────────────────────────────────────────────
// Preview = the capture node's ACTUAL held resources: the resource list +
// metadata ride `telemetry.capture_meta` (the node's manifest), and each IMAGE
// is PULLED on demand via `getCapturePreview` (the node downconverts its real
// full-depth resource to 8-bit BGRA). Re-pulled whenever a capture/raster run
// republishes `capture_meta`.
function* entries() {
  const meta = session.telemetry.capture_meta;
  for (const name of Object.keys(meta)) yield { name, meta: meta[name] as any };
}

/** Its data stands under its tile. */
const pictured = (name: string) => [previews.value[name] ?? null].flat().some(image => !isEmpty(image));
const hasMeta = (m: unknown): boolean =>
  Array.isArray(m) ? m.some((x) => !isEmpty(x)) : !isEmpty(m);
const meta_entries = computed(() =>
  [...entries()]
    .filter(({ name, meta }) => hasMeta(meta) && !pictured(name))
    .map(({ name, meta }) => [name, meta] as const),
);

// Pulled previews, keyed by resource name (an array for a raster/indexed
// resource, a single payload otherwise). Repopulated on every `capture_meta`
// change by querying the node — the byte-source of what will be saved.
type Preview = FramePayload | null;
const previews = shallowRef<Record<string, Preview | Preview[]>>({});
let previewRefresh = 0;

async function refreshPreviews(): Promise<void> {
  const refresh = ++previewRefresh;
  const meta = session.telemetry.capture_meta;
  const next: Record<string, Preview | Preview[]> = {};
  await Promise.all(
    Object.keys(meta).map(async (name) => {
      const m = meta[name];
      if (Array.isArray(m)) {
        next[name] = await Promise.all(
          m.map((_, i) => cap.getPreview(name, i)),
        );
      } else {
        next[name] = await cap.getPreview(name);
      }
    }),
  );
  if (refresh === previewRefresh) previews.value = next;
}
watch(() => session.telemetry.capture_meta, () => void refreshPreviews(), {
  deep: true,
  immediate: true,
});

// Flattened tiles: an indexed (raster) resource fans out to one tile per
// set-point in ASCENDING set-point order, each titled to match its on-disk
// path (`left/03`, same pad rule as capture-node save()). The three cameras come
// first, left to right, then the other groups newest first.
const image_entries = computed(() =>
  inOrder([...entries()], ({ name }) => name)
    .map(({ name, meta }) => [name, previews.value[name] ?? null, meta] as const)
    .filter(([, image]) => !isEmpty(image))
    .flatMap(([name, image, meta]) => {
      if (!Array.isArray(image)) return [{ key: name, title: name, image, meta }];
      const pad = Math.max(2, image.length.toString().length);
      return image.flatMap((payload, i) =>
        isEmpty(payload)
          ? []
          : [
              {
                key: `${name}:${i}`,
                title: `${name}/${i.toString().padStart(pad, "0")}`,
                image: payload,
                meta: meta?.[i],
              },
            ],
      );
    }),
);
/** The usual shot: the wide picture and its two foveas. */
const trio = computed(() => image_entries.value.length === 3 && image_entries.value.some(({ title }) => title === "center"));
// ── END DATA-SOURCE SEAM ───────────────────────────────────────────────────

const data_ready = computed(() => Object.keys(session.telemetry.capture_meta).length > 0);
const png16 = computed(() => Object.values(session.telemetry.capture_meta).flat().some(meta =>
  meta !== null && typeof meta === "object" && "png_bit_depth" in meta && meta.png_bit_depth === 16,
));

// In-window capture trigger: apps without bespoke capture-driving UI
// (every app but manual-control) get a basic single-shot trigger here, so the
// camera icon → preview window is a complete capture→preview→save loop. The
// server refuses (typed error) while a recording is active — surfaced inline.
const captureBusy = computed(() => session.telemetry.captureBusy === true);
const capture_error = ref<string | null>(null);
async function triggerCapture() {
  if (props.session === "mirror-link") return;
  if (captureBusy.value) return;
  capture_error.value = null;
  try {
    await cap.capture(); // fresh single-shot (unindexed)
  } catch (e) {
    capture_error.value = e instanceof Error ? e.message : String(e);
  }
}

const save_state = ref<Promise<void> | null>(null);
const discarding = ref(false);

function close() {
  window.close();
}

async function discard() {
  if (save_state.value !== null || discarding.value) return;
  discarding.value = true;
  try {
    await cap.discard();
    close();
  } catch (error) {
    capture_error.value = error instanceof Error ? error.message : String(error);
  } finally {
    discarding.value = false;
  }
}

function save(directory: string, sequence: string, img_format: string) {
  if (save_state.value !== null || discarding.value) return;
  capture_error.value = null;
  const p = cap.saveAs(directory, sequence, img_format);
  save_state.value = p;
  void p.then(close, (error: unknown) => {
    capture_error.value = error instanceof Error ? error.message : String(error);
    save_state.value = null;
  });
}
</script>

<template>
  <div class="container ui-controls native-controls">
    <SaveControls
      :capture="cap"
      @save="save"
      @exit="discard"
      :data_ready="data_ready"
      :png16="png16"
      :saving="save_state !== null"
      :locked="discarding"
    >
      <UiButton v-if="props.session !== 'mirror-link'" icon="camera" :pending="captureBusy" :disabled="save_state !== null" title="Capture a shot" @click="triggerCapture">Capture</UiButton>
      <StateGlyph v-else state="idle" title="Press Ctrl/Cmd-S in MirrorLink to capture the displayed preview" />
      <template v-if="capture_error" #fault>
        <span class="fault" role="alert" :title="capture_error"><StateGlyph state="fault" /><span>{{ capture_error }}</span></span>
      </template>
    </SaveControls>
    <div class="content">
      <div class="tiles" :class="{ trio }">
        <PreviewImage v-for="tile of image_entries" :key="tile.key" :class="{ large: trio && tile.title === 'center' }" :name="tile.title" :image="tile.image" :meta="tile.meta" />
        <!-- What was held without a picture. -->
        <PreviewMeta v-for="[name, meta] of meta_entries" :key="name" class="data" :name="name" :meta="meta" />
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.container {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  background-color: var(--bg-chrome);
}
.fault {
  flex: 0 1 auto;
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  min-inline-size: 0;
  max-inline-size: 40%;
  color: var(--danger-text);
  white-space: nowrap;
  & > :first-child { flex: none; }
  & > span:last-child { overflow: hidden; text-overflow: ellipsis; }
  @media (max-width: 700px) { flex-basis: 100%; max-inline-size: none; }
}

// The TILE (preview-image/index.vue) owns its own box, clipping and the explicit
// size it hands FrameView: this only lays the tracks out, three at most. `min(…, 100%)` keeps a narrow window from clipping a tile.
.content {
  flex: 1;
  min-block-size: 0;
  margin: var(--sp-8);
  overflow-x: hidden;
  overflow-y: auto;
  container-type: size;
}
.tiles {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(max(min(var(--w-slider), 100%), (100% - 2 * var(--sp-8)) / 3), 1fr));
  gap: var(--sp-8);
  align-content: start;
  align-items: start;
}
// The wide picture as high as the window, the two foveas over each other beside it: each is larger than in a row of three.
@container (max-aspect-ratio: 9 / 4) {
  .trio {
    --around: calc(var(--h-caption) + var(--sp-2) + var(--h-table-row));
    grid-template-columns: minmax(0, calc((100cqh - var(--around)) * 4 / 3)) minmax(var(--w-picture-min), calc((50cqh - var(--around) - var(--sp-4)) * 4 / 3));
    :deep(.large) { grid-area: 1 / 1 / span 2 / auto; }
  }
}
.data { grid-column: 1 / -1; }
</style>
