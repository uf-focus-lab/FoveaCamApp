<script setup lang="ts">
// The shared window chrome: used by every window class (welcome / app /
// profiler). Fullscreen handling lives here —
// main forwards each window's `enter/leave-full-screen` via
// `foveaBridge.onFullscreenChange`, and the chrome adjusts the
// traffic-light inset + drag regions on BOTH transitions.
import { computed, inject, onMounted, onUnmounted, ref, watch } from "vue";
import { demoChromeHeight, demoChromeMode } from "../ui/window-chrome";
import WindowChrome from "../ui/WindowChrome.vue";
import AgentSettingsPanel from "./AgentSettingsPanel.vue";
import { overlay } from "./Overlay.vue";

const props = defineProps<{
  title: string;
  subtitle?: string | null;
  /** Opt-in: the title acts as a "back to home" button (app windows only).
   *  Default OFF — the title is then part of the draggable chrome, so the
   *  bar stays usable for OS window management. */
  homeButton?: boolean;
  hideAgent?: boolean;
}>();

const emit = defineEmits<{
  (e: "back-to-home"): void;
  (e: "height", height: number): void;
}>();

watch(
  () => ({ ...props }),
  ({ title, subtitle }) => {
    if (subtitle) title += ` - ${subtitle}`;
    document.title = title;
  },
  { immediate: true },
);

function getRect(): Partial<DOMRect> {
  return (
    (navigator as any).windowControlsOverlay?.getTitlebarAreaRect?.() ??
    ({} as Partial<DOMRect>)
  );
}

const demoChrome = inject(demoChromeMode, undefined);
const rect = ref<Partial<DOMRect>>(getRect());
const fullscreen = ref(false);
const agentPanelOpen = ref(false);
const agentEnabled = ref(false);
let disposeAgentStatus: (() => void) | undefined;

// Base bar height when the Window Controls Overlay reports nothing usable.
const BASE_HEIGHT = 40;

// Keep the bar VISIBLE in full screen (VSCode-style). On macOS full screen
// `getTitlebarAreaRect()` reports `height: 0`, which `?? 40` would not catch
// (only null/undefined), collapsing the bar to 0px — so guard with
// `|| BASE_HEIGHT`. Full screen → fixed base height, full-width (no
// traffic-light reserve). Windowed → overlay height (`|| BASE_HEIGHT` so a
// transient 0 during the transition falls back) plus its top offset.
const height = computed(() => {
  if (demoChrome === "content") return 0;
  if (demoChrome === "toolbar") return demoChromeHeight;
  return fullscreen.value ? BASE_HEIGHT : (rect.value?.height || BASE_HEIGHT) + (rect.value?.top ?? 0);
});

watch(height, (h) => emit("height", h), { immediate: true });

// Traffic-light inset: zero while fullscreen (macOS hides the controls), the
// overlay rect's left edge otherwise. Derived from `fullscreen` explicitly —
// not just from the rect — so entering fullscreen can't leave a stale inset
// even if the overlay geometry callback lags the transition.
const leftInset = computed(() =>
  fullscreen.value ? 0 : (rect.value.left ?? 0),
);

function style(): Record<string, string> {
  if (demoChrome) return { height: height.value + "px", fontSize: demoChromeHeight * 0.4 + "px" };
  // Full screen: fixed base height, full-width, no top reserve (same guard as
  // the `height` computed). Windowed: overlay geometry, with `|| BASE`
  // so a transient 0 during the transition doesn't collapse the bar.
  if (fullscreen.value) {
    return {
      height: BASE_HEIGHT + "px",
      paddingTop: "0px",
      fontSize: BASE_HEIGHT * 0.4 + "px",
    };
  }
  const { height: h = BASE_HEIGHT, top = 0 } = rect.value;
  const base = h || BASE_HEIGHT;
  return {
    height: base + top + "px",
    paddingTop: top + "px",
    fontSize: base * 0.4 + "px",
  };
}

function onResize() {
  rect.value = getRect();
}

// `resize` alone is insufficient: it fires DURING the fullscreen transition,
// when `getTitlebarAreaRect()` still reports transitional geometry, and nothing
// recomputes after it settles. Recompute on the overlay's own `geometrychange`
// event (the authoritative signal) AND on both forwarded fullscreen
// transitions, with settle-delayed retries for the macOS transition animation.
function refreshSoon() {
  onResize();
  requestAnimationFrame(onResize);
  setTimeout(onResize, 150);
  setTimeout(onResize, 500); // macOS fullscreen animation settles late
}

onMounted(() => {
  window.foveaBridge?.getAgentStatus().then(s => { agentEnabled.value = s.enabled; });
  disposeAgentStatus = window.foveaBridge?.onAgentStatus(s => { agentEnabled.value = s.enabled; });
  window.addEventListener("resize", onResize);
  (navigator as any).windowControlsOverlay?.addEventListener?.(
    "geometrychange",
    onResize,
  );
  window.foveaBridge?.onFullscreenChange?.((fs: boolean) => {
    fullscreen.value = fs;
    refreshSoon();
  });
});
onUnmounted(() => {
  disposeAgentStatus?.();
  window.removeEventListener("resize", onResize);
  (navigator as any).windowControlsOverlay?.removeEventListener?.(
    "geometrychange",
    onResize,
  );
});
</script>

<template>
  <WindowChrome
    v-if="demoChrome !== 'content'"
    class="title-bar"
    :native="!demoChrome"
    :style="style()"
    :title="demoChrome ? '' : title"
    :subtitle="demoChrome ? undefined : subtitle"
    :left-inset="demoChrome ? 0 : leftInset"
    :home-button="!demoChrome && props.homeButton"
    @back-to-home="emit('back-to-home')"
  >
    <button v-if="!hideAgent" class="agent-toggle" :class="{ enabled: agentEnabled }" title="Agent API settings" aria-label="Agent API settings" :aria-expanded="agentPanelOpen" @click="agentPanelOpen = !agentPanelOpen">Agent {{ agentEnabled ? '●' : '○' }}</button>
    <slot />
    <template #overlay>
      <AgentSettingsPanel v-if="agentPanelOpen" @close="agentPanelOpen = false" />
      <div class="overlay" v-show="overlay?.overlay">
        <component :is="overlay?.overlay" @exit="overlay = null"></component>
      </div>
    </template>
  </WindowChrome>
</template>

<style lang="scss" scoped>
.title-bar {
  position: fixed;
  top: 0;
  left: 0;
  width: 100%;

  .agent-toggle { font: inherit; font-size: 12px; color: var(--text-dim); background: transparent; border: 1px solid var(--border); border-radius: 4px; padding: 3px 7px; cursor: pointer; &.enabled { color: var(--accent); } }

  .overlay {
    position: absolute;
    top: 100%;
    left: 0;
    right: 0;
    height: calc(100vh - 100%);
    pointer-events: none;
    & > * {
      pointer-events: all;
    }
    display: flex;
    justify-content: center;
    align-items: center;
    flex-direction: column;
  }
}
</style>
