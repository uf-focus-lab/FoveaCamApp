// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { computed, ref, shallowRef, toRaw, watch, type Ref } from "vue";
import type { Session } from "@lib/orchestrator/client";
import { deepEqual } from "@lib/store-patch";
import { flushOnClose } from "@src/composables/liveInput";
import { steady } from "@src/composables/steady";
import { STEERING_TIMEOUT_MS, type SteeringInput, type MultiFoveaContract } from "./contract";
import { TOUR_HALTED } from "./planner/refusal";
import type { TargetDefinition } from "./planner/targets";

/** Spacing of tour edits while a drag keeps changing the roster. */
const EDIT_SPACING_MS = 40;

const snapshot = (targets: TargetDefinition[]) => structuredClone(toRaw(targets));

export function useRollingSync(
  session: Pick<Session<MultiFoveaContract>, "telemetry" | "call">,
  targets: Ref<TargetDefinition[]>,
) {
  const { telemetry } = session;
  const ready = computed(() => telemetry.ready && telemetry.rolling.available);
  const error = ref("");
  const held = ref(false);
  /** Start was pressed and not sent yet. */
  let pressed = false;
  let latest = snapshot(targets.value);
  const sending = shallowRef<TargetDefinition[]>();
  const awaiting = shallowRef<{ sent: TargetDefinition[]; previous: TargetDefinition[] }>();
  let revisions: Record<string, number> = {};
  let queued = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  flushOnClose(() => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    // The last edit leaves without its spacing. A tour that is not running is not started by closing.
    if (ready.value && telemetry.rolling.phase === "running" && (queued || !deepEqual(targets.value, latest)))
      void session.call("updateRolling", { targets: snapshot(targets.value) }).catch(() => {});
  });

  const applied = steady(() => telemetry.rolling.targets);
  function pending(target: TargetDefinition) {
    return [applied.value, sending.value, awaiting.value?.sent, awaiting.value?.previous].some(roster =>
      roster && !deepEqual(target, roster.find(t => t.id === target.id)));
  }

  // Keep one immutable request in flight and only the newest edit behind it.
  // A start can resolve before the running status reaches the renderer.
  // After a halt an edit starts nothing: only Start does.
  async function flush() {
    if (closed || !ready.value || sending.value || timer !== undefined || !queued) return;
    const before = telemetry.rolling;
    if (before.phase !== "running" && (before.phase !== "idle" || awaiting.value || held.value ||
      before.fault === TOUR_HALTED && !pressed)) return;
    if (before.phase === "running") {
      // Space continuous edits, without delaying the first change.
      timer = setTimeout(() => {
        timer = undefined;
        void flush();
      }, EDIT_SPACING_MS);
    }
    const sent = latest;
    const previous = awaiting.value?.sent ?? before.targets;
    sending.value = sent;
    queued = pressed = false;
    try {
      const result = await session.call(before.phase === "idle" ? "startRolling" : "updateRolling", { targets: sent });
      if (!result.ok) throw new Error(result.reason || "Not applied");
      const status = telemetry.rolling;
      if (closed || !ready.value || (before.phase === "running" && status.phase !== "running")) return;
      const { monoAssignments } = result;
      const applied = monoAssignments ? sent.map(target => {
        const eyes = Object.hasOwn(monoAssignments, target.id) && monoAssignments[target.id];
        return eyes ? { ...target, eyes } : target;
      }) : sent;
      awaiting.value = status !== before && status.phase === "running" && deepEqual(status.targets, applied)
        ? undefined : { sent: applied, previous };
      if (deepEqual(latest, sent) && deepEqual(targets.value, sent)) {
        queued = false;
        if (applied !== sent) {
          latest = applied;
          targets.value.forEach((target, i) => { target.eyes = applied[i].eyes; });
        }
      }
    } catch (e) {
      if (!queued) error.value = e instanceof Error ? e.message : String(e);
    } finally {
      sending.value = undefined;
      if (queued) void flush();
    }
  }

  function submit() {
    latest = snapshot(targets.value);
    error.value = "";
    queued = ready.value && telemetry.rolling.phase !== "stopping" && telemetry.rolling.phase !== "fault";
    void flush();
  }

  function adopt(roster: TargetDefinition[]) {
    latest = snapshot(roster);
    targets.value = snapshot(latest);
    error.value = "";
  }

  function revert() {
    adopt(awaiting.value?.sent ?? telemetry.rolling.targets);
  }

  function play() {
    held.value = false;
    pressed = true;
    submit();
  }

  async function stop() {
    held.value = true;
    queued = pressed = false;
    const result = await session.call("stopRolling", undefined);
    if (!result.ok) error.value = result.reason;
  }

  // The default watch flush batches multi-field changes (e.g. eye + vergence)
  // and both splices of a reorder into a single valid roster.
  watch(targets, () => {
    if (!deepEqual(targets.value, latest)) submit();
  }, { deep: true });

  watch([ready, () => telemetry.rolling.phase, () => telemetry.rolling.targets], ([available, phase], [wasAvailable, previous]) => {
    if (!available) {
      awaiting.value = undefined;
      revisions = {};
      queued = false;
      return;
    }
    if (previous === "running" && phase !== "running") queued = false;
    if (phase === "idle") {
      // Entering the workspace starts it once. A failed run or explicit
      // stop must not re-arm the controller on the next telemetry tick.
      if (previous !== "idle") awaiting.value = undefined;
      if (!wasAvailable) submit();
      else if (queued) void flush();
      return;
    }
    if (phase !== "running" && phase !== "starting") return;
    const status = telemetry.rolling;
    if (previous !== "running") revisions = {};
    if (status.targets.some(t => status.revisions[t.id] < revisions[t.id])) return;
    revisions = status.revisions;
    if (awaiting.value && deepEqual(status.targets, awaiting.value.sent)) awaiting.value = undefined;
    if (queued) return void flush();

    // Another client may already own a live roster. Never echo an adoption
    // back, or let an older status overwrite a pending or rejected edit.
    if (sending.value || awaiting.value || error.value || !deepEqual(targets.value, latest)) return;
    if (!deepEqual(status.targets, latest)) adopt(status.targets);
  }, { immediate: true });

  return { error, held, retry: submit, revert, pending, play, stop };
}

export function useRollingSteering(
  session: Pick<Session<MultiFoveaContract>, "call">,
  input: () => SteeringInput | undefined,
) {
  watch([() => input()?.id, () => input()?.revision], ([id, revision], _, cleanup) => {
    if (!id || revision == null) return;
    let busy = false;
    let last: SteeringInput["angle"] = null;
    let refresh = 0;
    function send() {
      const aim = input();
      if (busy || !aim?.angle) return;
      if (last?.x === aim.angle.x && last.y === aim.angle.y && performance.now() < refresh) return;
      last = aim.angle;
      refresh = performance.now() + STEERING_TIMEOUT_MS / 3;
      busy = true;
      void session.call("steerRolling", aim).catch(() => { last = null; }).finally(() => { busy = false; });
    }
    send();
    const timer = setInterval(send, 16);
    cleanup(() => {
      clearInterval(timer);
      void session.call("steerRolling", { id, revision, angle: null }).catch(() => {});
    });
  }, { flush: "post" });
}
