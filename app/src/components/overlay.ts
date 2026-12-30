// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { shallowRef, type Component } from "vue";

/** The component that stands over the window's page; Escape closes it. */
export const overlay = shallowRef<{ overlay: Component } | null>(null);

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && overlay.value !== null) overlay.value = null;
});
