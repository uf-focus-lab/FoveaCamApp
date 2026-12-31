<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Per-app window shell: one app per window, identity derived from the entry URL
  and passed in as a prop; hosts the title-bar chrome (RecordButton / capture
  overlay / RemoteCanvas / profiler / Controller). "Back to Home" closes this
  window, letting the main-process welcome rule respawn the launcher.
  spec: docs/spec/application/windows.md#window-manager
-->
<script setup lang="ts">
import { computed, defineAsyncComponent, onUnmounted, provide, ref, watch } from "vue";
import TitleBar from "../components/TitleBar.vue";
import Controller from "../components/Controller.vue";
import CalibrationState from "../components/CalibrationState.vue";
import Loading from "../components/Loading.vue";
import ErrorBoundary from "../components/ErrorBoundary.vue";
import SessionStatus from "../components/SessionStatus.vue";
import ProgressMonitor from "../components/ProgressMonitor.vue";
import CrashReport from "../components/CrashReport.vue";
import { CRASH_BAR_HEIGHT, crashShown, sessionDown } from "../components/crash-bar";
import { guardDeadSession } from "../components/dead-session";
import "../components/dead-session.css";
import { overlay } from "../components/overlay";
import ErrorTray from "../components/ErrorTray.vue";
import CameraRows from "../components/CameraRows.vue";
import CameraReadout from "../components/CameraReadout.vue";
import { CAMERA_READOUT, CAMERA_ROWS } from "../components/tile-menu";
import { reportToTray, useSessionStatus } from "@lib/orchestrator/client";
import { inTray } from "@lib/orchestrator/command-failure";
import TeleCanvasPusher from "../components/telecanvas/Pusher.vue";
import { FontAwesomeIcon as Icon } from "@fortawesome/vue-fontawesome";
import { faArrowRotateLeft, faBug, faCamera, faTelevision, faChartLine } from "./icons";
import { current_capture } from "../capture";
import { quickCaptureShortcut } from "@lib/quick-capture-shortcut";
import RecordButton from "../record/RecordButton.vue";
import { appRegistry } from "./app-registry";

const props = defineProps<{ appId: string }>();

const meta = appRegistry[props.appId];
const moduleComponent = meta ? defineAsyncComponent(meta.loader) : null;
const session = meta?.session ?? null;
if (!meta?.offline) {
  provide(CAMERA_ROWS, CameraRows);
  provide(CAMERA_READOUT, CameraReadout);
}
/** One row for each failure: a refused command has its own, from the session client. */
function reportFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!inTray(error)) reportToTray(session ?? props.appId, message);
  return message;
}
const resetting = ref(false);

async function resetSubApp() {
  resetting.value = true;
  try {
    await window.foveaBridge.resetSubApp();
  } catch (error) {
    reportFailure(error);
  } finally {
    resetting.value = false;
  }
}

const titleBarHeight = ref(0);
const errorRow = ref(0);
const barBottom = computed(() => titleBarHeight.value + errorRow.value);
const pageTop = computed(() => barBottom.value + (crashShown.value ? CRASH_BAR_HEIGHT : 0));
const page = ref<HTMLElement | null>(null);
guardDeadSession(page, sessionDown);
watch(sessionDown, (down) => { if (down) overlay.value = null; });
const noCapture = computed(() => sessionDown.value ? "Orchestrator stopped" : current_capture.value ? current_capture.value.unavailable : "Capture is not available in this app");
const captureTooltip = computed(() => noCapture.value || "Capture stills and open them to save (Cmd/Ctrl-S); save at once (Cmd/Ctrl-Shift-S)");

// Spin-up progress overlay: observe the hosted session's
// status generically. While the session reports an in-flight
// progress list AND the user hasn't dismissed it, cover the blank app area with
// the reusable ProgressMonitor. The dismiss RESETS whenever a NEW spin-up begins
// (progress transitions null → non-null), so dismissing a stale run never
// suppresses the next activation's overlay.
const sessionStatus = session ? useSessionStatus(session) : null;
// The hardware-clear WAIT ("waiting for
// previous session to release hardware…") rides the process-wide `system`
// session, not the app's own — observe it too so a switch that defers
// acquisition shows WHY spin-up pauses. The app session's own progress (graph
// build) takes precedence; the system wait fills in when the app has none yet.
const systemStatus = useSessionStatus("system");
const activeProgress = computed(
  () => sessionStatus?.progress ?? systemStatus.progress ?? null,
);
const progressDismissed = ref(false);
watch(
  () => activeProgress.value,
  (progress, prev) => {
    if (progress !== null && (prev === null || prev === undefined))
      progressDismissed.value = false;
  },
);
const showProgress = computed(
  () => !!activeProgress.value && !progressDismissed.value,
);

function openProfiler() {
  window.foveaBridge.openProfilerWindow();
}

// Module debug sub-window toggle (catalog-declared via AppMeta.debugWindow):
// open-or-close semantics, off the page body.
function toggleDebug() {
  if (meta?.session) window.foveaBridge.toggleDebugWindow(meta.session);
}

// TeleCanvas moved out of the title-bar overlay into its own window (standalone
// dual-mode module): the TV icon now OPENS that window instead of flipping an
// in-window overlay. The push itself stays here (TeleCanvasPusher, mounted
// below) so this app window keeps pushing its projection in both modes.
function openTeleCanvas() {
  window.foveaBridge.openTeleCanvasWindow();
}

// Capture preview lives in its own `debug`-class window: the camera icon
// TOGGLES that window (open-or-close). Gated on a
// live capture context (only manual-control constructs one) and the app's
// session name (the window resolves its module component from it).
async function toggleCapture() {
  if (noCapture.value || !session) return;
  const capture = current_capture.value;
  if (capture?.usesPreviewSource) {
    try {
      // capture() copies the displayed pixels synchronously before its first
      // asynchronous command. Repeated shortcuts refresh and focus the window.
      await capture.capture();
      window.foveaBridge.openDebugWindow(session, "capture");
    } catch (error) {
      reportFailure(error);
    }
    return;
  }
  window.foveaBridge.toggleDebugWindow(session, "capture");
}

// "Back to Home": in the multi-window world home is the welcome window —
// closing this window makes the main-process welcome rule respawn it.
function backToHome() {
  window.close();
}

const quickSaving = ref(false);
const captureNotice = ref("");
const captureFailed = ref(false);
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
function showCaptureNotice(message: string, failed = false) {
  clearTimeout(noticeTimer);
  captureNotice.value = message;
  captureFailed.value = failed;
  if (!failed) noticeTimer = setTimeout(() => (captureNotice.value = ""), 10000);
}
async function quickSaveCapture() {
  if (quickSaving.value) return;
  const capture = current_capture.value;
  if (!capture || noCapture.value) {
    showCaptureNotice(noCapture.value!, true);
    return;
  }
  quickSaving.value = true;
  showCaptureNotice("Saving capture…");
  try {
    const path = await capture.quickSave();
    showCaptureNotice(`Capture saved: ${path}`);
  } catch (error) {
    showCaptureNotice(`Capture could not be saved: ${reportFailure(error)}`, true);
  } finally {
    quickSaving.value = false;
  }
}
function onCaptureKeydown(e: KeyboardEvent) {
  if (quickCaptureShortcut(e, () => void quickSaveCapture())) return;
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey &&
      e.key.toLowerCase() === "s") {
    e.preventDefault();
    if (!e.repeat) void toggleCapture();
  }
}
window.addEventListener("keydown", onCaptureKeydown, true);
onUnmounted(() => {
  window.removeEventListener("keydown", onCaptureKeydown, true);
  clearTimeout(noticeTimer);
});

</script>

<template>
  <CrashReport :top="barBottom" />
  <div ref="page" class="main" :class="{ 'dead-session': sessionDown }" :aria-disabled="sessionDown || undefined" :style="{ top: pageTop + 'px', '--page-height': `calc(100vh - ${pageTop}px)` }">
    <div v-if="captureNotice" class="capture-notice" :class="{ failed: captureFailed }"
      role="status" aria-live="polite" @click="captureNotice = ''">
      {{ captureNotice }}
    </div>
    <ErrorBoundary v-if="moduleComponent">
      <suspense>
        <component :is="moduleComponent" />
        <template #fallback>
          <Loading />
        </template>
      </suspense>
    </ErrorBoundary>
    <div v-else class="unknown-app">Unknown app: {{ appId }}</div>
    <ProgressMonitor
      v-if="showProgress"
      :items="activeProgress!"
      :error="sessionStatus?.progress ? sessionStatus.error : null"
      @close="progressDismissed = true"
    />
    <!-- Always-on TeleCanvas push (renders nothing; async config → Suspense). -->
    <Suspense v-if="!meta?.offline"><TeleCanvasPusher /></Suspense>
  </div>
  <TitleBar
    title="FoveaCam Duo"
    :subtitle="meta?.title ?? appId"
    home-button
    @height="(h) => (titleBarHeight = h)"
    @back-to-home="backToHome"
  >
    <template #notice><SessionStatus v-model:row="errorRow" :name="meta?.session" :down="sessionDown" /></template>
    <template #own>
      <button
        v-if="meta?.preferences"
        type="button"
        class="icon-button reset"
        :title="`Reset to defaults: ${meta.preferences.names}`"
        aria-label="Reset Sub-app"
        :disabled="resetting || quickSaving || sessionDown"
        @click="resetSubApp"
      >
        <Icon :icon="faArrowRotateLeft" />
      </button>
      <!-- Module debug sub-window toggle (catalog-declared, off the page body):
           open-or-close via toggleDebugWindow. -->
      <button
        v-if="meta?.debugWindow && meta.session"
        type="button"
        class="icon-button"
        :title="meta.debugWindow"
        @click="toggleDebug"
      >
        <Icon :icon="faBug" />
      </button>
    </template>
    <RecordButton v-if="!meta?.offline" />
    <button
      v-if="!meta?.offline"
      type="button"
      class="icon-button"
      :title="captureTooltip"
      aria-label="Capture preview"
      :disabled="!!noCapture"
      @click="toggleCapture"
    >
      <Icon :icon="faCamera" />
    </button>
    <button v-if="!meta?.offline" type="button" class="icon-button" title="Open TeleCanvas window" @click="openTeleCanvas">
      <Icon :icon="faTelevision" />
    </button>
    <button v-if="!meta?.offline" type="button" class="icon-button" title="Open profiler window" @click="openProfiler">
      <Icon :icon="faChartLine" />
    </button>
    <!-- Dismissible error tray: process-wide reports,
         command rejections, and recorder truncations, not console-only. -->
    <ErrorTray />
    <CalibrationState v-if="!meta?.offline" />
    <Controller v-if="!meta?.offline" />
  </TitleBar>
</template>

<style scoped lang="scss">
.capture-notice {
  position: fixed;
  z-index: 1000;
  bottom: var(--sp-12);
  left: var(--sp-12);
  right: var(--sp-12);
  padding: var(--sp-8) var(--sp-12);
  background: var(--bg, #202428);
  color: var(--text);
  border: 1px solid var(--border-muted);
  border-radius: var(--radius);
  overflow-wrap: anywhere;
  cursor: pointer;
  &.failed { border-color: var(--danger); }
}

.main {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  overflow: auto;
  * {
    user-select: none;
  }
}

.unknown-app {
  color: var(--text-muted);
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  font-size: var(--fs-title);
}

.icon-button {
  display: inline-grid;
  place-items: center;
  flex: none;
  inline-size: var(--h-control);
  block-size: var(--h-control);
  background: none;
  border: none;
  padding: 0;
  margin: 0;
  cursor: pointer;
  color: inherit;
  border-radius: var(--radius);
  outline: 1px solid transparent;

  &:enabled:hover {
    background: var(--tint-1);
  }

  &:enabled:hover:not(:focus-visible) {
    outline: 1px solid var(--border-muted);
  }

  &:focus-visible {
    outline: 2px solid var(--accent-bright);
    outline-offset: 1px;
  }

  > :deep(svg) {
    display: block;
    inline-size: auto;
    block-size: 14px;
  }

  &:disabled {
    cursor: not-allowed;
    opacity: 0.5;
  }
  // It opens nothing: apart from those that do.
  &.reset { margin-inline-end: var(--sp-12); }
}
</style>
