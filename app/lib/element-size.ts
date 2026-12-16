/* ---------------------------------------------------------
 * Copyright (c) 2026 Yuxuan Zhang, web-dev@z-yx.cc
 * This source code is licensed under the MIT license.
 * You may find the full license in project root directory.
 * --------------------------------------------------------- */

import { onScopeDispose, ref, watch, type ShallowRef } from "vue";

/** Reactive border-box size of an element, as `getBoundingClientRect` reports it.
 *  A ResizeObserver refreshes it; `notify()` refreshes every instance after a
 *  change the observer cannot see (e.g. a CSS transform). */
export default class ElementSize {
  #width = ref(0);
  get width() {
    return this.#width.value;
  }

  #height = ref(0);
  get height() {
    return this.#height.value;
  }

  readonly #observer = new ResizeObserver(() => this.update());

  constructor(private el: Readonly<ShallowRef<Element | null>>) {
    watch(el, (next, previous) => {
      if (previous) this.#observer.unobserve(previous);
      if (next) this.#observer.observe(next);
      this.update();
    }, { immediate: true });
    ElementSize.instances.add(this);
    onScopeDispose(() => {
      this.#observer.disconnect();
      ElementSize.instances.delete(this);
    });
  }

  update() {
    if (this.el.value === null) return;
    const { width, height } = this.el.value.getBoundingClientRect();
    this.#width.value = width;
    this.#height.value = height;
  }

  private static readonly instances = new Set<ElementSize>();

  static notify() {
    for (const instance of ElementSize.instances) instance.update();
  }
}
