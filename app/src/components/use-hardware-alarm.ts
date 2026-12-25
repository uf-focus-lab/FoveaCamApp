// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { onUnmounted, shallowRef, type ShallowRef } from "vue";
import type { HardwareAlarm } from "@lib/hardware-alarm";

/** Main's standing word that the rig could not be confirmed disarmed. */
export function useHardwareAlarm(): Readonly<ShallowRef<HardwareAlarm | null>> {
  const alarm = shallowRef<HardwareAlarm | null>(null);
  const bridge = window.foveaBridge;
  let pushed = false;
  onUnmounted(bridge.onHardwareAlarm(next => { pushed = true; alarm.value = next; }));
  void bridge.getHardwareAlarm().then(first => { if (!pushed) alarm.value = first; });
  return alarm;
}
