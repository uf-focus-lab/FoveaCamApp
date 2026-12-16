<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowReactive, shallowRef, watch } from 'vue';
import DemoFrame from './DemoFrame.vue';
import { variants } from './demo-variants';
import { activeDemo, generation, fitFloatingWindow, raise, stackingLayer, viewportBounds, type WindowState } from './demo-window-state';
import { parsePane, serializePane } from '../../../app/lib/projection/descriptor';
import { isDecoderInspectorLayout, resolveDecoderInspectorSize, type DecoderInspectorLayout } from '../../../app/lib/windows';
import { demoChromeHeight } from '../../../app/src/ui/window-chrome';

type Preview = { variant: keyof typeof variants; query?: Record<string, string>; toolbar?: boolean };
type SceneWindow = { title: string; width: number; height: number; subtitle?: string; chromeTitle?: string; preview?: Preview };
const props = defineProps<{
  variant?: keyof typeof variants;
  preview?: Preview;
  connected?: boolean;
  sceneTitle?: string;
  sceneSubtitle?: string;
  sceneChromeTitle?: string;
  sceneHeight?: number;
  resolveScene?: (id: string) => SceneWindow | undefined;
}>();
const demoId = Symbol();
type DemoPanel = InstanceType<typeof DemoFrame>;
const rootPanel = ref<DemoPanel>();
const keyChild = ref<string>();
const ownsFocus = computed(() => activeDemo.value === demoId);
const activation = computed(() => ownsFocus.value ? undefined : activeDemo.value ? 'obscured' : 'initial');
const variant = computed(() => {
  const key = props.preview?.variant ?? props.variant;
  return key ? variants[key] : undefined;
});
const title = computed(() => props.sceneTitle ?? variant.value?.title ?? '');
const standaloneInspector = computed(() => variant.value?.query.standaloneInspector === '1');
let rootInspectorLayout: DecoderInspectorLayout | undefined;
const rootGeneration = ref(generation());
function previewUrl(page: string, query: Record<string, string>, token: string) {
  return page + '?' + new URLSearchParams({ ...query, demoGeneration: token });
}
const rootUrl = computed(() => {
  const descriptor = variant.value;
  return descriptor && previewUrl(descriptor.page, { ...descriptor.query, ...props.preview?.query }, rootGeneration.value);
});
type Child = {
  kind: string;
  generation: string;
  title: string;
  subtitle?: string;
  chromeTitle?: string;
  contentKey?: string;
  src?: string;
  preview?: Preview;
  owner?: string;
  state: WindowState;
  snapshot: unknown;
  inspector?: true;
  layout?: DecoderInspectorLayout;
  frame?: HTMLIFrameElement;
  panel?: DemoPanel;
};
const children = shallowReactive(new Map<string, Child>());
const minimizedChildren = computed(() => Array.from(children.values()).filter(child => child.state.mode === 'minimized'));
const rootFrame = shallowRef<HTMLIFrameElement>();
const anchorStyle = computed(() => ({
  '--demo-frame-chrome': demoChromeHeight + 2 + 'px',
  '--demo-preferred-height': (props.sceneHeight ?? 854) + 'px',
  ...(rootState.inspector && { '--demo-inspector-height': rootState.inspector.maximumHeight + 'px' }),
}));

const inspectorFrame = { width: 2, height: 2 };
const initialInspectorSize = (height: number) => ({ snapshotId: 0, minimumWidth: 320, minimumHeight: 200, maximumHeight: height });
const rootState = reactive<WindowState>({
  mode: 'inline',
  restoreMode: 'inline',
  beforeMaximize: 'inline',
  position: { left: 0, top: 0, width: 0, height: 0 },
  layer: 0,
  ...(standaloneInspector.value ? { inspector: initialInspectorSize(640) } : {}),
});

function reflow() {
  if (rootState.position.width) {
    if (rootInspectorLayout) fitInspector(rootState, rootInspectorLayout);
    else rootState.position = fitFloatingWindow(rootState.position, rootState.inspector);
  }
  for (const child of children.values()) {
    if (child.layout) fitInspector(child.state, child.layout);
    else child.state.position = fitFloatingWindow(child.state.position, child.state.inspector);
  }
}

function fitInspector(state: WindowState, layout: DecoderInspectorLayout, seedWidth = false) {
  if (!state.inspector) return;
  const area = viewportBounds();
  const available = { width: area.right - area.left, height: area.bottom - area.top };
  const previous = state.inspector.snapshotId ? state.inspector : undefined;
  const { width, height, minimumWidth, fit } = resolveDecoderInspectorSize(layout, state.position, available, inspectorFrame, previous, seedWidth);
  state.inspector = { ...state.inspector, ...fit, minimumWidth };
  state.position = fitFloatingWindow({ ...state.position, width, height }, state.inspector);
}

function reset() {
  children.clear();
  keyChild.value = undefined;
  rootFrame.value = undefined;
  rootGeneration.value = generation();
  rootState.mode = 'inline';
  rootState.restoreMode = 'inline';
  rootState.beforeMaximize = 'inline';
  rootState.position = { left: 0, top: 0, width: 0, height: 0 };
  rootState.layer = 0;
  rootState.pinned = false;
  rootInspectorLayout = undefined;
  if (standaloneInspector.value) rootState.inspector = initialInspectorSize(640);
}

function activate() {
  if (ownsFocus.value) return;
  focusHandler?.();
  activeDemo.value = demoId;
  focusHandler = reset;
  focusRoot();
  nextTick(() => rootPanel.value?.focusWindow());
}

function close() {
  if (ownsFocus.value) {
    activeDemo.value = undefined;
    focusHandler = undefined;
  }
  reset();
}

function closeFromChrome() {
  close();
  nextTick(() => rootPanel.value?.focusActivation());
}

function focusRoot() {
  if (!ownsFocus.value) return;
  keyChild.value = undefined;
  rootState.layer = raise();
}

function focusChild(child: Child) {
  if (!ownsFocus.value) return;
  keyChild.value = child.generation;
  child.state.layer = raise();
}

function setRootFrame(frame: HTMLIFrameElement) {
  if (new URL(frame.src).searchParams.get('demoGeneration') === rootGeneration.value) {
    rootFrame.value = frame;
  }
}

function focusTopOwnedWindow() {
  let top: Child | undefined;
  for (const child of children.values()) {
    if (child.state.mode !== 'minimized' && (!top || stackingLayer(child.state) > stackingLayer(top.state))) top = child;
  }
  if (top) {
    top.panel?.focusWindow();
  } else if (rootState.mode !== 'minimized') {
    rootPanel.value?.focusWindow();
  } else {
    (minimizedChildren.value[0]?.panel ?? rootPanel.value)?.focusDock();
  }
}

function closeChild(child: Child) {
  removeChildTree(child.generation);
  nextTick(focusTopOwnedWindow);
}

function removeChildTree(token: string) {
  children.delete(token);
  for (const other of children.values()) if (other.owner === token) removeChildTree(other.generation);
}

function resetChild(child: Child) {
  children.set(child.generation, { ...child, contentKey: generation() });
}

function restartRootScene() {
  children.clear();
  rootGeneration.value = generation();
  nextTick(() => rootPanel.value?.focusWindow());
}

function focusAfterMinimize() {
  nextTick(focusTopOwnedWindow);
}

function setChildFrame(child: Child, frame: HTMLIFrameElement) {
  if (children.get(child.generation) !== child) return;
  if (new URL(frame.src).searchParams.get('demoGeneration') === child.generation) child.frame = frame;
}

function addChild(child: Omit<Child, 'state'>, bounds: { width: number; height: number }) {
  const offset = (children.size % 5) * 30;
  children.set(child.generation, {
    ...child,
    state: reactive({
      mode: 'floating',
      restoreMode: 'floating',
      beforeMaximize: 'floating',
      layer: raise(),
      ...(child.inspector ? { inspector: initialInspectorSize(bounds.height) } : {}),
      position: fitFloatingWindow({
        ...bounds,
        left: (document.documentElement.clientWidth - bounds.width) / 2 + offset,
        top: 65 + offset,
      }),
    }),
  });
}

function openScene(id: string, toggle = false, owner?: string, source?: { pane: string; fixtureApp?: string; fixtureRole?: string }) {
  if (!ownsFocus.value) return;
  const descriptor = props.resolveScene?.(id);
  if (!descriptor) return;
  const existing = source ? undefined : Array.from(children.values()).find(child => child.kind === id);
  if (existing) {
    if (toggle && existing.state.mode !== 'minimized') return closeChild(existing);
    if (existing.state.mode === 'minimized') existing.state.mode = existing.state.restoreMode;
    focusChild(existing);
    nextTick(() => existing.panel?.focusWindow());
    return;
  }
  const { title, subtitle, chromeTitle, preview } = descriptor;
  const token = generation();
  const variant = preview && variants[preview.variant];
  const src = preview && variant && previewUrl(variant.page, {
    ...variant.query, ...preview.query, ...(props.connected === false ? { missing: '1' } : {}),
    ...(source ? { pane: source.pane, fixtureApp: source.fixtureApp ?? '', fixtureRole: source.fixtureRole ?? '' } : {}),
  }, token);
  addChild({ kind: id, generation: token, title, subtitle, chromeTitle, src, preview, owner, snapshot: null }, descriptor);
  nextTick(focusTopOwnedWindow);
}

function initializeChild(event: MessageEvent, token: string, kind: unknown) {
  const child = children.get(token);
  const target = child?.frame?.contentWindow;
  if (!child || !target || event.source !== target || kind !== child.kind || !child.snapshot) return;
  target.postMessage({
    kind: 'fovea-demo:init-child',
    generation: child.generation,
    snapshot: child.snapshot,
  }, location.origin);
  child.snapshot = null;
}

function onMessage(event: MessageEvent) {
  if (event.origin !== location.origin) return;
  const data = event.data;
  const source = rootFrame.value?.contentWindow;
  const fromRoot = source && event.source === source && data?.generation === rootGeneration.value;
  if (fromRoot && standaloneInspector.value && data.kind === 'fovea-demo:fit-inspector') {
    const layout = data.layout;
    if (!isDecoderInspectorLayout(layout) || (rootInspectorLayout && layout.snapshotId < rootInspectorLayout.snapshotId)) return;
    if (rootState.mode === 'inline' || (rootState.mode === 'minimized' && rootState.restoreMode === 'inline')) {
      rootState.inspector = {
        snapshotId: layout.snapshotId,
        minimumWidth: layout.preferredWidth + inspectorFrame.width,
        minimumHeight: layout.minimumHeight + inspectorFrame.height,
        maximumHeight: layout.height + inspectorFrame.height,
      };
    } else fitInspector(rootState, layout);
    rootInspectorLayout = layout;
    return;
  }
  if (data?.kind === 'fovea-demo:camera-ready'
      && props.preview?.query?.window === 'welcome'
      && source && event.source === source && data.generation === rootGeneration.value) {
    publishCameraState();
    return;
  }
  if (!ownsFocus.value) return;
  if (data?.kind === 'fovea-demo:child-ready') {
    initializeChild(event, data.generation, data.child);
    return;
  }
  const owned = children.get(data?.generation);
  const fromChild = owned?.frame?.contentWindow && event.source === owned.frame.contentWindow;
  if (!fromRoot && !fromChild) return;
  if (data.kind === 'fovea-demo:fit-inspector' && fromChild && owned?.inspector) {
    const layout = data.layout;
    if (isDecoderInspectorLayout(layout) && (!owned.layout || layout.snapshotId >= owned.layout.snapshotId)) {
      fitInspector(owned.state, layout, owned.layout === undefined && owned.contentKey === undefined);
      owned.layout = layout;
    }
    return;
  }
  const parentPreview = fromRoot ? props.preview : owned?.preview;
  if (data.kind === 'fovea-demo:close-scene' && parentPreview) {
    if (fromChild && owned) closeChild(owned);
    else closeFromChrome();
    return;
  }
  if (data.kind === 'fovea-demo:open-scene' && parentPreview && typeof data.scene === 'string') {
    const pane = data.scene === 'projection' && typeof data.pane === 'string' ? parsePane(data.pane) : null;
    const projection = pane ? {
      pane: serializePane(pane),
      fixtureApp: typeof data.fixtureApp === 'string' ? data.fixtureApp : undefined,
      fixtureRole: ['L', 'C', 'R'].includes(data.fixtureRole) ? data.fixtureRole : undefined,
    } : undefined;
    openScene(data.scene, data.toggle === true, fromChild ? owned?.generation : undefined, projection);
    return;
  }
  if (data.kind !== 'fovea-demo:open-child') return;
  const parent = fromRoot ? variant.value : parentPreview && variants[parentPreview.variant];
  const descriptor = parent?.children.get(data.child);
  if (!parent || !descriptor || !data.snapshot || typeof data.snapshot !== 'object') return;
  const detail = descriptor.snapshotTitle?.(data.snapshot);
  const title = detail ? descriptor.title + ' · ' + detail : descriptor.title;
  const owner = fromChild ? owned?.generation : undefined;
  const existing = Array.from(children.values()).find(child => child.inspector && child.kind === data.child && child.owner === owner);
  if (existing) {
    if (existing.state.mode === 'minimized') existing.state.mode = existing.state.restoreMode;
    // The replacement iframe starts its own snapshot IDs. Keep the chosen
    // width and fit the full height when its first measurement arrives.
    if (existing.state.inspector) existing.state.inspector.snapshotId = 0;
    const inspector = { ...existing, title, snapshot: data.snapshot, contentKey: generation(), frame: undefined, layout: undefined };
    children.set(existing.generation, inspector);
    focusChild(inspector);
    nextTick(focusTopOwnedWindow);
    return;
  }
  const token = generation();
  addChild({
    kind: data.child,
    generation: token,
    title,
    src: previewUrl(parent.page, descriptor.query, token),
    snapshot: data.snapshot,
    owner,
    inspector: true,
  }, { width: 960, height: 720 });
}

function publishCameraState() {
  rootFrame.value?.contentWindow?.postMessage({
    kind: 'fovea-demo:camera-state', generation: rootGeneration.value, connected: props.connected === true,
  }, location.origin);
}
watch(() => props.connected, publishCameraState);

onMounted(() => {
  window.addEventListener('resize', reflow);
  window.addEventListener('message', onMessage);
});

onBeforeUnmount(() => {
  if (ownsFocus.value) close();
  window.removeEventListener('resize', reflow);
  window.removeEventListener('message', onMessage);
});
</script>

<script lang="ts">
// The active demo supplies its own reset, including when it belongs to another embed.
let focusHandler: (() => void) | undefined;
</script>

<template>
  <div class="demo-anchor" :class="{ 'inline-inspector': standaloneInspector }" :style="anchorStyle">
    <ClientOnly>
      <!-- Keep the root contents mounted across docked and floating layouts. -->
      <DemoFrame ref="rootPanel" :state="rootState" :activation="activation"
        :key-window="activation === 'initial' || (ownsFocus && !keyChild)"
        :title="title" :chrome-title="sceneChromeTitle ?? (sceneSubtitle ? 'FoveaCam Duo' : undefined)" :subtitle="sceneSubtitle"
        :home-button="!!sceneSubtitle" :src="rootUrl" :frame-key="rootGeneration"
        :managed-layer="children.size > 0"
        :overlay-toolbar="standaloneInspector || (props.preview ? !!props.preview.toolbar : undefined)"
        @activate="activate" @focus="focusRoot" @close="closeFromChrome"
        @minimized="focusAfterMinimize" @frame-element="setRootFrame">
        <template v-if="$slots.default && !rootUrl" #default>
          <slot :open-scene="openScene" />
        </template>
        <template v-if="$slots.chrome && !rootUrl" #chrome>
          <slot name="chrome" :open-scene="openScene" :reset="restartRootScene" :content-key="rootGeneration" />
        </template>
      </DemoFrame>
      <Teleport to="body">
        <DemoFrame v-for="child in children.values()" :key="child.generation"
          :key-window="keyChild === child.generation"
          :ref="el => { child.panel = (el as DemoPanel) ?? undefined; }" :state="child.state"
          :title="child.title" :chrome-title="child.chromeTitle ?? (child.subtitle ? 'FoveaCam Duo' : undefined)" :subtitle="child.subtitle"
          :home-button="!!child.subtitle" :src="child.src" :frame-key="child.contentKey ?? child.generation" child
          :dock-index="minimizedChildren.indexOf(child)"
          :overlay-toolbar="child.inspector || child.preview?.toolbar"
          @focus="focusChild(child)" @close="closeChild(child)"
          @minimized="focusAfterMinimize" @frame-element="setChildFrame(child, $event)">
          <template v-if="$slots.scene && !child.src" #default>
            <slot name="scene" :id="child.kind" :open-scene="openScene" />
          </template>
          <template v-if="$slots['scene-chrome'] && !child.src" #chrome>
            <slot name="scene-chrome" :id="child.kind" :open-scene="openScene"
              :reset="() => resetChild(child)" :content-key="child.contentKey ?? child.generation" />
          </template>
        </DemoFrame>
      </Teleport>
    </ClientOnly>
  </div>
</template>

<style scoped>
.demo-anchor {
  --demo-page-bars: calc(var(--vp-nav-height, 64px) + var(--vp-layout-top-height, 0px));
  position: relative;
  width: 100%;
  /* Apply the aspect ratio to the app area and budget the shell separately. */
  box-sizing: content-box;
  aspect-ratio: 16 / 9;
  padding-top: var(--demo-frame-chrome);
  max-height: max(0px, min(var(--demo-preferred-height), 100svh - var(--demo-page-bars) - 48px) - var(--demo-frame-chrome));
  margin: 24px 0;
  outline: none;
}
.demo-anchor.inline-inspector {
  aspect-ratio: auto;
  height: var(--demo-inspector-height, 640px);
  max-height: calc(100svh - var(--demo-page-bars) - 48px);
  padding-top: 0;
}
@media (max-width: 1279px) {
  .demo-anchor { --demo-page-bars: calc(var(--vp-nav-height, 64px) + var(--vp-layout-top-height, 0px) + 48px); }
}
</style>
