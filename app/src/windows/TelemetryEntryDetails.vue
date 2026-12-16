<script setup lang="ts">
import type { TelemetryEntry } from "@lib/telemetry/types";

defineProps<{ entry: TelemetryEntry }>();

function formatTimestamp(timestamp: number) {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString() : timestamp + " ms since Unix epoch";
}
</script>

<template>
  <div class="entry-details">
    <dl class="telemetry-properties">
      <dt>Entry</dt><dd class="mono">#{{ entry.seq }}</dd>
      <dt>Received</dt><dd class="mono">{{ formatTimestamp(entry.receivedAt) }}</dd>
      <template v-if="entry.publishedAt !== undefined">
        <dt>Published</dt><dd class="mono">{{ formatTimestamp(entry.publishedAt) }}</dd>
      </template>
      <dt>Publisher</dt><dd>{{ entry.source.transport.toUpperCase() }}<template v-if="entry.source.peer"> · <code>{{ entry.source.peer }}</code></template></dd>
      <template v-if="entry.source.clientName">
        <dt>Client</dt><dd>{{ entry.source.clientName }}</dd>
      </template>
      <template v-if="entry.source.clientId">
        <dt>Fingerprint</dt><dd class="mono">{{ entry.source.clientId }}</dd>
      </template>
      <template v-if="entry.source.origin">
        <dt>Origin</dt><dd class="mono">{{ entry.source.origin }}</dd>
      </template>
      <template v-if="entry.source.connectionId">
        <dt>Connection</dt><dd class="mono">{{ entry.source.connectionId }}</dd>
      </template>
      <template v-if="entry.source.instanceId">
        <dt>Instance</dt><dd class="mono">{{ entry.source.instanceId }}</dd>
      </template>
    </dl>
    <h3>Payload</h3>
    <pre>{{ JSON.stringify(entry.payload, null, 2) }}</pre>
    <template v-if="entry.metadata !== undefined">
      <h3>Metadata</h3>
      <pre>{{ JSON.stringify(entry.metadata, null, 2) }}</pre>
    </template>
  </div>
</template>
