<!-- -------------------------------------------------
Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<script setup lang="ts">
import { ref, onErrorCaptured, shallowRef } from "vue";
import { inTray } from "@lib/orchestrator/command-failure";
const error = shallowRef<Error | null>(null);
const errorInfo = ref<string>("");
// Capture errors from child components
onErrorCaptured((err: Error, instance, info) => {
    // The page of a refused command stays where the error tray shows the refusal, unless the command was part of its setup.
    if (inTray(err) && instance?.$.isMounted) return false;
    console.error("Error captured by ErrorBoundary:", err);
    console.error("Error info:", info);
    console.error("Component instance:", instance);
    error.value = err;
    errorInfo.value = info;
    // Return false to prevent the error from propagating further
    return false;
});
function reset() {
    error.value = null;
    errorInfo.value = "";
}
</script>

<template>
    <div v-if="error" class="error-boundary">
        <div class="error-container">
            <div class="error-icon">
                <svg viewBox="0 0 24 24" width="64" height="64">
                    <circle
                        cx="12"
                        cy="12"
                        r="10"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                    />
                    <path
                        d="M12 7v6M12 17h.01"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                    />
                </svg>
            </div>
            <h1>Error: {{ error.message }}</h1>
            <div class="error-details">
                <div class="detail-section">
                    <h3>Error Details</h3>
                    <pre>{{ error.stack || error.message }}</pre>
                </div>
                <div v-if="errorInfo" class="detail-section">
                    <h3>Component Info</h3>
                    <pre>{{ errorInfo }}</pre>
                </div>
            </div>
            <div class="error-actions">
                <button class="primary" @click="reset">Try Again</button>
            </div>
        </div>
    </div>
    <slot v-else></slot>
</template>

<style scoped lang="scss">
/* One app-native error identity: app dark surfaces, --danger family,
   --font-mono. No fade-in on the surface itself — a crash must be instantly
   legible and layout-stable. */
.error-boundary {
    width: 100%;
    height: 100%;
    display: flex;
    justify-content: center;
    align-items: center;
    background-color: var(--bg-app);
    padding: var(--sp-12);
    overflow: auto;
    font-family: var(--font-mono);
}

.error-container {
    max-width: 80ch;
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    color: var(--text-strong);
}

.error-icon {
    color: var(--danger-strong);
    margin-bottom: var(--sp-12);
}

h1 {
    font-size: var(--fs-title);
    font-weight: 500;
    color: var(--text-strong);
    margin: 0 0 var(--sp-12) 0;
    text-align: center;
}

.error-actions {
    display: flex;
    gap: var(--sp-12);
    margin-bottom: var(--sp-12);
    flex-wrap: wrap;
    justify-content: center;

    button {
        padding: var(--sp-8) var(--sp-12);
        border: none;
        border-radius: var(--radius);
        font-size: var(--fs-body);
        font-family: inherit;
        cursor: pointer;

        &.primary {
            background-color: var(--accent);
            color: var(--text);

            &:hover {
                background-color: var(--accent-bright);
            }

            &:active {
                transform: scale(0.98);
            }
        }
    }
}

.error-details {
    width: 100%;
    margin-top: var(--sp-12);
}

.detail-section {
    margin-bottom: var(--sp-12);
    max-height: 40vh;
    overflow: auto;

    h3 {
        color: var(--text-muted);
        font-size: var(--fs-label);
        font-weight: 500;
        text-transform: uppercase;
        margin: 0 0 var(--sp-6) 0;
        letter-spacing: 0.05em;
    }

    pre {
        background-color: var(--bg-panel-alt);
        color: var(--danger-text);
        padding: var(--sp-12);
        border-radius: var(--radius);
        overflow-x: auto;
        font-size: var(--fs-label);
        line-height: 1.5;
        margin: 0;
        font-family: var(--font-mono);
        white-space: pre-wrap;
        word-break: break-word;
    }
}
</style>
