<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import type { Mat } from 'core/Vision';
import FrameView from '@src/components/FrameView.vue';
import StreamView from '@src/components/StreamView.vue';
import type { StreamPayload } from '@lib/orchestrator/client';

const still = shallowRef<Mat | null>(null);
const stream = shallowRef<StreamPayload | null>(null);
const invert = ref(false);
const mountError = ref('');
let timer: ReturnType<typeof setInterval> | undefined;
let active = true;

async function raster(name: string) {
  const image = new Image();
  image.src = '/__internal-assets/ui-redesign/scene-' + name + '.webp';
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d')!;
  context.drawImage(image, 0, 0);
  return {
    data: new Uint8Array(context.getImageData(0, 0, canvas.width, canvas.height).data),
    shape: [canvas.height, canvas.width],
    channels: 4,
  };
}

onMounted(async () => {
  try {
    const [photo, live] = await Promise.all([raster('left'), raster('wide')]);
    if (!active) return;
    still.value = Object.assign(photo.data, { shape: photo.shape, channels: photo.channels }) as unknown as Mat;
    const feed: StreamPayload = {
      shape: live.shape, channels: live.channels, data: live.data.buffer,
    };
    stream.value = feed;
    timer = setInterval(() => { stream.value = { ...feed }; }, 250);
  } catch {
    mountError.value = 'The sample frames could not be loaded.';
  }
});

onBeforeUnmount(() => {
  active = false;
  clearInterval(timer);
});
</script>

<template>
  <section class="frame-samples">
    <label class="sample-setting"><input v-model="invert" type="checkbox"> Invert brightness</label>
    <div class="frame-sample-grid">
      <FrameView title="FrameView" footnote="Captured sample" :mat="still" theme="cyan"
        :overlay="{ Source: 'Captured sample' }" width="100%" height="145px" :invert="invert" />
      <StreamView title="StreamView" footnote="Sample feed" :payload="stream" theme="orange"
        :overlay="{ Source: 'Sample feed' }" width="100%" height="145px" :invert="invert" />
    </div>
    <p v-if="mountError" role="status">{{ mountError }}</p>
  </section>
</template>

<style scoped>
.frame-samples { box-sizing: border-box; width: 100%; padding: 8px 12px 6px; }
.sample-setting { display: flex; align-items: center; gap: 4px; margin-block-end: 2px; font-size: .8em; }
.frame-sample-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
</style>
