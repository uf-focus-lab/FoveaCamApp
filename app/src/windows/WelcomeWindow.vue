<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Welcome window — the launcher shown whenever no app window is open: one button
  per app (each opens via the main-process window manager) plus the rig as it
  stands (RigView). It holds NO hardware — what is connected comes from the
  persistent enumerate-only PROBE process, forwarded by main over the
  `probe:cameras` bridge event, the rest in main's `rig:status` — so entering an
  app never drains it.
  spec: docs/spec/application/windows.md#welcome
-->
<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { welcomeStatus } from "@lib/orchestrator/probe";
import { rigCards } from "@lib/rig-cards";
import { gapOf, lacking, missingParts } from "@lib/rig-needs";
import type { AppId, AppMeta } from "@lib/windows";
import { rigCameras } from "@lib/rig-status";
import { useProbeCameras } from "../composables/useProbeCameras";
import { useMainCopy } from "../composables/useMainCopy";
import RigView from "../rig-view/RigView.vue";
import StateGlyph from "../components/StateGlyph.vue";
import UiCameraMark from "../ui/UiCameraMark.vue";
import Store from "@lib/store";
import { connectedTripleHash } from "@lib/calibration-data";
import { resolveNickname } from "@lib/calibration-records";
import { launchableApps } from "./app-registry";
import TitleBar from "../components/TitleBar.vue";
import { FontAwesomeIcon as Icon } from "@fortawesome/vue-fontawesome";
import {
  faCameraAlt,
  faCameraRotate,
  faWaveSquare,
  faCircleHalfStroke,
  faCompass,
  faCubes,
  faFlagCheckered,
  faFolderOpen,
  faGears,
  faObjectGroup,
  faObjectUngroup,
  faRulerCombined,
  faSatelliteDish,
} from "./icons";

const titleBarHeight = ref(0);

// Live camera list from the enumerate-only probe (main → onProbeCameras). No
// orchestrator connection, no camera lease — just the plain enumerated list.
const probed = useProbeCameras();
const cameras = computed(() => probed.value ?? []);
const probing = computed(() => probed.value !== null);

const status = computed(() => welcomeStatus(cameras.value, probing.value));
const rig = useMainCopy(window.foveaBridge.onRigStatus, window.foveaBridge.getRigStatus);
const cards = computed(() => rigCards(probed.value, rig.value));
const missing = computed(() => missingParts(cards.value));
const gap = computed(() => (cameras.value.length ? gapOf(missing.value) : null));
const lack = computed<Record<string, string | null>>(() => Object.fromEntries(
  launchableApps.map(({ id }) => [id, lacking(id as AppId, missing.value, probed.value && cameras.value.length)])));
/** A missing part first, then what the app is for. */
const entryTitle = ({ id, about }: AppMeta) => [lack.value[id], about].filter(Boolean).join("\n");
/** Connected, but no part of the rig until Manage Cameras gives them a role of their own. */
const unassigned = computed(() => rigCameras(cameras.value).others);

// Per-triple NICKNAME (calibration-records-v2): when the connected rig forms a
// complete L/C/R triple that has a nickname, show it. The store is main-backed,
// so SUBSCRIBE to the triple doc (Store.open, not a one-shot read) — a Settings
// nickname edit while Welcome is open must reflect live, not wait for the next
// camera-list change.
const nicknameTriple = shallowRef<{ hash: string; doc: { nickname?: string } } | null>(null);
let nicknameRequest = 0;
watch(cameras, async (list) => {
  const request = ++nicknameRequest;
  const hash = await connectedTripleHash(list);
  const doc = hash ? await Store.open<{ nickname?: string }>(["triples", hash]) : null;
  if (request === nicknameRequest) nicknameTriple.value = hash && doc ? { hash, doc } : null;
}, { immediate: true });
const rigNickname = computed(() => {
  const triple = nicknameTriple.value;
  return triple ? resolveNickname(triple.hash, { [triple.hash]: triple.doc }) : null;
});

// Launcher entries — dev-only apps hidden in production builds.
const applications = launchableApps.filter((a) => a.group === "application");
const calibration = launchableApps.filter((a) => a.group === "calibration");
const utilities = launchableApps.filter((a) => a.group === "utility");

const iconOf: Record<string, object> = {
  "disparity-scope": faCircleHalfStroke,
  "multi-fovea": faObjectGroup,
  "manual-control": faCompass,
  "mirror-link": faSatelliteDish,
  "single-capture": faCameraAlt,
  playground: faObjectUngroup,
  "manage-cameras": faGears,
  "calibrate-intrinsic": faCameraAlt,
  "calibrate-extrinsic": faCameraRotate,
  "calibrate-distortion": faFlagCheckered,
  "calibrate-drift": faRulerCombined,
  "calibrate-rig": faCubes,
  "calibrate-dynamics": faWaveSquare,
};

function open(appId: string) {
  window.foveaBridge.openAppWindow(appId);
}
function openRecording() {
  window.foveaBridge.openRecording();
}
function openConfig() {
  window.foveaBridge.openConfigWindow();
}
</script>

<template>
  <div class="main" :style="{ top: titleBarHeight + 'px' }">
    <div class="preview-pane">
      <RigView :cards="cards">
        <template #fallback><img src="/FoveaCam Duo Mini.png" /></template>
      </RigView>
      <div class="status-row">
        <span class="lamp"><StateGlyph v-if="gap" state="warning" :title="gap.title" /><span v-else class="dot" :class="{ ok: cameras.length, waiting: !probing }"></span></span>
        <span v-if="gap" class="gap" :title="gap.title">{{ gap.found }} · <UiCameraMark v-for="role in gap.cameras" :key="role" :role="role" /><span v-if="gap.controller">no controller</span></span>
        <span v-else>{{ status }}</span>
        <span v-for="c in unassigned" :key="c.serial" class="unassigned" :title="`${c.vendor} ${c.model} · role ${c.role ?? 'not set'}`">
          <Icon :icon="faCameraAlt" /> {{ c.serial }}
        </span>
        <span v-if="rigNickname" class="rig-name">{{ rigNickname }}</span>
      </div>
    </div>
    <div class="modules">
      <div class="group">
        <h2 class="text-subheading">Applications</h2>
        <button
          v-for="a in applications"
          :key="a.id"
          :class="{ lacking: lack[a.id] }"
          :title="entryTitle(a)"
          :style="{ '--color': a.dev ? '#f6f' : 'var(--accent-bright)' }"
          @click="open(a.id)"
        >
          <Icon :icon="iconOf[a.id]" /> {{ a.title }}
        </button>
      </div>
      <div class="group">
        <h2 class="text-subheading">Calibration</h2>
        <button
          v-for="a in calibration"
          :key="a.id"
          :class="{ lacking: lack[a.id] }"
          :title="entryTitle(a)"
          style="--color: var(--warn)"
          @click="open(a.id)"
        >
          <Icon :icon="iconOf[a.id]" /> {{ a.title }}
        </button>
      </div>
      <div class="group">
        <h2 class="text-subheading">Utilities</h2>
        <button
          v-for="a in utilities"
          :key="a.id"
          :class="{ lacking: lack[a.id] }"
          :title="entryTitle(a)"
          style="--color: var(--warn)"
          @click="open(a.id)"
        >
          <Icon :icon="iconOf[a.id]" /> {{ a.title }}
        </button>
        <button style="--color: var(--text-muted)" title="Watch and export a recording (Cmd/Ctrl-O) · needs no hardware" @click="openRecording">
          <Icon :icon="faFolderOpen" /> Open Recording…
        </button>
        <button style="--color: var(--text-muted)" title="Files, markers and appearance · calibration data, controller and stored records" @click="openConfig">
          <Icon :icon="faGears" /> Settings
        </button>
      </div>
      <div style="flex-grow: 1"></div>
      <div class="footnote">Copyright © 2026 Yuxuan Zhang</div>
    </div>
  </div>
  <TitleBar title="FoveaCam Duo" @height="(h) => (titleBarHeight = h)" />
</template>

<style scoped lang="scss">
.main {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  flex-direction: row;
  overflow: hidden;
  * {
    user-select: none;
  }
}

.preview-pane {
  flex-grow: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  background-color: var(--bg-app);

  .status-row {
    display: flex;
    align-items: center;
    gap: var(--sp-6);
    color: var(--text-muted);
    padding: var(--sp-4) var(--sp-8);
    border-top: 1px solid var(--border);
    font-size: var(--fs-label);

    .lamp { display: grid; place-items: center; inline-size: 14px; block-size: var(--h-table-row); }
    .gap { display: inline-flex; align-items: center; gap: var(--sp-4); color: var(--warn); font-variant-numeric: tabular-nums; }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--danger);
      &.ok {
        background: var(--ok);
      }
      &.waiting {
        background: var(--text-faint);
      }
    }
    .unassigned { font-variant-numeric: tabular-nums; }
    .rig-name { margin-left: auto; color: var(--accent-bright); font-weight: var(--fw-strong); }
  }
}

.modules {
  background-color: var(--bg-panel-alt);
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
  flex: none;
  min-width: 30ch;
  border-left: 1px solid var(--border);
  overflow-y: auto;
  --color: white;

  .group { display: flex; flex-direction: column; gap: var(--sp-2); padding: var(--sp-4) 0; }
  .group:not(:first-child) { border-top: 1px solid var(--border); }
  h2 { padding-inline: var(--sp-8); line-height: var(--h-row); }

  button {
    display: flex;
    align-items: center;
    gap: var(--sp-6);
    block-size: var(--h-control);
    padding: 0 var(--sp-8) 0 var(--sp-6);
    border: 0;
    border-inline-start: 2px solid transparent;
    background: none;
    color: var(--color);
    font: inherit;
    filter: saturate(0.6);
    cursor: pointer;
  }
  button.lacking { opacity: .5; }
  button > :deep(svg) { inline-size: 16px; }
  button:is(:hover, :focus-visible) { filter: none; opacity: 1; border-color: var(--color); background: var(--tint-1); }
  button:focus-visible { outline: 2px solid var(--accent-bright); outline-offset: -2px; }
  button:active { background: var(--tint-2); }

  .footnote {
    color: var(--text-faint);
    font-size: var(--fs-label);
    text-align: center;
    padding: var(--sp-6) 0;
  }
}
</style>
