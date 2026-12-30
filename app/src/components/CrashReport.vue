<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Orchestrator crash banner. Mounted in the windows associated with the
  orchestrated task (app window + its owned
  debug sub-window). Renders off the reactive `orchestratorDown` report exposed
  by the orchestrator client, which is set ONLY in windows that actually held a
  channel — so owner-scoping falls out for free. A `clean` report is recorded
  but hidden (a graceful shutdown is not a user-facing failure).

  DELIBERATELY MINIMAL + neutral-styled; all styles live here (no scattered hex
  elsewhere). A bar of `CRASH_BAR_HEIGHT` between the title bar and the content,
  so it covers neither; Diagnostics unfolds over the content. "Reopen app" asks main to replace the app window and its dead
  instance with fresh ones.
-->
<script setup lang="ts">
import { computed, ref } from "vue";
import { orchestratorDown } from "@lib/orchestrator/client";
import StateGlyph from "./StateGlyph.vue";
import { CRASH_BAR_HEIGHT, crashShown } from "./crash-bar";

defineProps<{ top: number }>();

const report = computed(() => orchestratorDown.value);

const headline = computed(() => {
  const r = report.value;
  if (!r) return "";
  const code = r.code ?? "unknown";
  const verb = r.reason === "killed" ? "stopped" : "crashed";
  return `Orchestrator ${verb} (code ${code})`;
});

// Crash diagnostics: present only on a non-clean exit that captured output / a
// minidump.
const lastLines = computed(() => report.value?.lastLines ?? []);
const logText = computed(() => lastLines.value.join("\n"));
const logPath = computed(() => report.value?.logPath ?? "");
const dumpPath = computed(() => report.value?.dumpPath ?? "");
const hasDiagnostics = computed(
  () => lastLines.value.length > 0 || !!logPath.value || !!dumpPath.value,
);

/** Basename for a compact, path-safe label (full path is the button title). */
function baseName(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function reveal(p: string): void {
  if (p) window.foveaBridge.revealCrashFile(p);
}

const reopening = ref(false);
const reopenError = ref("");
async function reopen(): Promise<void> {
  reopening.value = true;
  reopenError.value = "";
  try {
    await window.foveaBridge.restartApp();
  } catch (error) {
    reopenError.value = error instanceof Error ? error.message : String(error);
    reopening.value = false;
  }
}
</script>

<template>
  <div v-if="crashShown" class="crash-report" role="alert" :style="{ top: top + 'px', '--bar': CRASH_BAR_HEIGHT + 'px' }">
    <div class="crash-head">
      <div class="crash-body">
        <StateGlyph state="fault" aria-hidden="true" />
        <span class="crash-text" :title="headline">{{ headline }}</span>
      </div>
      <button
        class="crash-reopen"
        :class="{ failed: reopenError }"
        type="button"
        :disabled="reopening"
        :title="reopenError || undefined"
        @click="reopen"
      >Reopen app</button>
    </div>

    <!-- Diagnostics: collapsed by default; the log tail scrolls WITHIN its own
         fixed-height box so expanding never grows the banner unbounded. -->
    <details v-if="hasDiagnostics" class="crash-diag">
      <summary class="crash-diag-summary">Diagnostics</summary>
      <div class="crash-diag-body">
        <pre v-if="lastLines.length" class="crash-log"><code>{{ logText }}</code></pre>
        <div v-if="logPath || dumpPath" class="crash-paths">
          <div v-if="logPath" class="crash-path-row">
            <span class="crash-path-label">Log</span>
            <button
              class="crash-reveal"
              type="button"
              :title="logPath"
              @click="reveal(logPath)"
            >
              {{ baseName(logPath) }} · Reveal in Finder
            </button>
          </div>
          <div v-if="dumpPath" class="crash-path-row">
            <span class="crash-path-label">Dump</span>
            <button
              class="crash-reveal"
              type="button"
              :title="dumpPath"
              @click="reveal(dumpPath)"
            >
              {{ baseName(dumpPath) }} · Reveal in Finder
            </button>
          </div>
        </div>
      </div>
    </details>
  </div>
</template>

<style scoped lang="scss">
/* One app error identity: --danger family, --font-mono; instantly visible, no fade-in. */
.crash-report {
  position: fixed;
  z-index: 900;
  left: 0;
  right: 0;
  box-sizing: border-box;
  height: var(--bar);
  display: flex;
  align-items: center;
  gap: var(--sp-12);
  padding: 0 var(--sp-12);
  background: var(--danger-bg);
  border-bottom: 1px solid var(--danger-strong);
  color: var(--danger-text);
  font-family: var(--font-mono);
  font-size: var(--fs-title);
  line-height: 1.4;
}

.crash-head {
  display: contents;
}

.crash-body {
  display: flex;
  align-items: center;
  gap: var(--sp-8);
  min-width: 0;
  flex: 1 1 auto;
}

.crash-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.crash-reopen {
  flex: none;
  order: 1;
  cursor: pointer;
  padding: var(--sp-2) var(--sp-8);
  border-radius: var(--radius);
  border: 1px solid var(--danger-strong);
  background: transparent;
  color: var(--danger-text);
  font: inherit;

  &:hover:not(:disabled) {
    background: var(--tint-1);
  }

  &:disabled {
    cursor: progress;
    opacity: 0.6;
  }

  &.failed {
    border-style: dashed;

    &::before {
      content: "⚠ ";
    }
  }
}

/* Collapsed by default. The log tail scrolls within its own height. */
.crash-diag {
  flex: none;
}

.crash-diag-summary {
  cursor: pointer;
  list-style: none;
  user-select: none;
  font-size: var(--fs-body);
  opacity: 0.85;

  &::-webkit-details-marker {
    display: none;
  }

  &::before {
    content: "▸";
    display: inline-block;
    width: 12px;
  }

  .crash-diag[open] &::before {
    content: "▾";
  }
}

.crash-diag-body {
  display: flex;
  flex-direction: column;
  gap: var(--sp-8);
  position: absolute;
  top: 100%;
  right: 0;
  box-sizing: border-box;
  width: min(3 * var(--w-decoder), 100vw);
  padding: var(--sp-8) var(--sp-12);
  background: var(--danger-bg);
  border: 1px solid var(--danger-strong);
  border-top: none;
  border-radius: 0 0 var(--sp-12) var(--sp-12);
  box-shadow: 0 6px 24px var(--shadow);
}

.crash-log {
  margin: 0;
  max-height: calc(10 * var(--h-row));
  overflow: auto;
  /* Keep wheel/trackpad momentum inside the log tail — never chain-scroll the
     app behind this fixed banner (layout stability; no prior idiom exists). */
  overscroll-behavior: contain;
  padding: var(--sp-8) var(--sp-8);
  border-radius: var(--radius);
  background: var(--tint-1);
  border: 1px solid var(--danger-strong);
  font-family: var(--font-mono);
  font-size: var(--fs-body);
  line-height: 1.5;
  white-space: pre;
  tab-size: 2;

  code {
    font: inherit;
    color: inherit;
  }
}

.crash-paths {
  display: flex;
  flex-direction: column;
  gap: var(--sp-6);
}

.crash-path-row {
  display: flex;
  align-items: center;
  gap: var(--sp-8);
  min-width: 0;
}

.crash-path-label {
  flex: none;
  width: 5ch;
  font-size: var(--fs-label);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  opacity: 0.7;
}

.crash-reveal {
  flex: 1 1 auto;
  min-width: 0;
  cursor: pointer;
  text-align: left;
  padding: var(--sp-4) var(--sp-8);
  border-radius: var(--radius);
  border: 1px solid var(--danger-strong);
  background: transparent;
  color: var(--danger-text);
  font-family: var(--font-mono);
  font-size: var(--fs-body);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;

  &:hover {
    background: var(--tint-1);
  }
}
</style>
