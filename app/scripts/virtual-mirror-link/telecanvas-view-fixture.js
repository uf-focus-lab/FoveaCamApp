import { content } from '@src/components/telecanvas/registry';
import { watchEffect } from 'vue';

// The fixture mirrors the source-owned SVG without starting a WebSocket.
export function mountView(element, { width, height }) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', [width / -2, height / -2, width, height].join(' '));
  svg.style.width = '100%';
  svg.style.height = '100%';
  element.append(svg);
  const stop = watchEffect(() => { svg.innerHTML = content.value; });
  return { update() {}, unmount() { stop(); svg.remove(); } };
}

export class TeleCanvasClient {
  async push() {}
}
