<script setup>
import { withBase } from 'vitepress';
import { data as downloads } from '../downloads.data.js';

const platformNames = { macos: 'macOS', linux: 'Linux', windows: 'Windows' };
const formatNames = { zip: 'ZIP', dmg: 'DMG', exe: 'Installer', 'tar.gz': 'TAR.GZ' };

function architecture(item) {
  if (item.platform === 'macos' && item.arch === 'arm64') return 'Apple silicon';
  return item.arch === 'arm64' ? 'ARM64' : 'x64';
}
</script>

<template>
  <div v-if="downloads.length" class="desktop-downloads">
    <article v-for="item in downloads" :key="item.file" class="desktop-download">
      <div class="desktop-download-summary">
        <div>
          <h2>{{ platformNames[item.platform] }} <span>{{ architecture(item) }}</span></h2>
          <p class="package-details">
            v{{ item.version }} · {{ formatNames[item.format] }} ·
            {{ (item.bytes / (1024 * 1024)).toFixed(1) }} MiB · Built {{ item.builtAt }}
          </p>
        </div>
        <a class="download-button" :href="withBase(item.url)" :download="item.file"
          :aria-label="`Download ${platformNames[item.platform]} for ${architecture(item)} as ${formatNames[item.format]}`">
          Download {{ formatNames[item.format] }}
        </a>
      </div>
      <details>
        <summary>SHA-256 checksum</summary>
        <p><code>{{ item.sha256 }}</code></p>
        <a :href="withBase(item.checksumUrl)" download>Download checksum file</a>
      </details>
      <p v-if="item.platform === 'macos'" class="package-note">
        macOS may ask you to approve preview builds before opening.
      </p>
    </article>
  </div>
  <p v-else>There are no desktop packages in this site build.</p>
</template>

<style scoped>
.desktop-downloads {
  display: grid;
  gap: 16px;
  margin: 24px 0;
}
.desktop-download {
  padding: 22px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  background: var(--vp-c-bg-soft);
}
.desktop-download-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.desktop-download h2 {
  border: 0;
  margin: 0;
  padding: 0;
  font-size: 20px;
  line-height: 1.4;
}
.desktop-download h2 span {
  margin-inline-start: 6px;
  color: var(--vp-c-text-2);
  font-size: 14px;
  font-weight: 500;
}
.package-details,
.package-note {
  margin: 4px 0 0;
  color: var(--vp-c-text-2);
  font-size: 14px;
  line-height: 1.6;
}
.desktop-download .download-button {
  padding: 8px 16px;
  border-radius: 20px;
  background: var(--vp-button-brand-bg);
  color: var(--vp-button-brand-text);
  font-size: 14px;
  font-weight: 600;
  text-decoration: none;
}
.desktop-download .download-button:hover {
  background: var(--vp-button-brand-hover-bg);
  color: var(--vp-button-brand-hover-text);
}
.desktop-download details {
  margin-top: 12px;
  font-size: 14px;
}
.desktop-download details summary {
  cursor: pointer;
}
.desktop-download details code {
  overflow-wrap: anywhere;
}
.package-note {
  margin-top: 12px;
}
</style>
