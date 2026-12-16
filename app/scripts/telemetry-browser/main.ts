import { connectTelemetryBrowser, type BrowserTelemetryClient } from "../../lib/telemetry/browser-client";

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const connection = element<HTMLFormElement>("connection");
const endpoint = element<HTMLTextAreaElement>("endpoint");
const name = element<HTMLInputElement>("client-name");
const topic = element<HTMLInputElement>("topic");
const payload = element<HTMLTextAreaElement>("payload");
const connect = element<HTMLButtonElement>("connect");
const cancel = element<HTMLButtonElement>("cancel");
const publish = element<HTMLButtonElement>("publish");
const read = element<HTMLButtonElement>("read");
const watch = element<HTMLButtonElement>("watch");
const connectionStatus = element<HTMLOutputElement>("connection-status");
const identity = element<HTMLDivElement>("identity");
const fingerprint = element<HTMLElement>("fingerprint");
const activity = element<HTMLPreElement>("activity");

let client: BrowserTelemetryClient | undefined;
let pending: AbortController | undefined;
let socket: WebSocket | undefined;
let opening: AbortController | undefined;
const recent: string[] = [];
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function addActivity(text: string) {
  recent.unshift(text.slice(0, 12_000));
  if (recent.length > 8) recent.pop();
  activity.textContent = recent.join("\n\n");
}

function updateButtons() {
  connect.disabled = !!pending;
  cancel.hidden = !pending;
  publish.disabled = read.disabled = watch.disabled = !client;
  watch.textContent = opening || socket ? "Stop watching" : "Watch";
  watch.setAttribute("aria-pressed", String(!!socket));
}

function stopWatching() {
  opening?.abort();
  opening = undefined;
  const active = socket;
  socket = undefined;
  active?.close();
  updateButtons();
}

connection.addEventListener("submit", async event => {
  event.preventDefault();
  if (pending) return;
  stopWatching();
  client = undefined;
  identity.hidden = true;
  pending = new AbortController();
  updateButtons();
  connectionStatus.textContent = "Connecting…";
  try {
    const descriptor = JSON.parse(endpoint.value);
    if (typeof descriptor?.httpUrl !== "string" || typeof descriptor?.serverId !== "string") {
      throw new Error("Paste the connection details copied from FoveaCam Telemetry.");
    }
    client = await connectTelemetryBrowser(descriptor, {
      name: name.value,
      signal: pending.signal,
      onPairingPending: value => {
        fingerprint.textContent = value;
        identity.hidden = false;
        connectionStatus.textContent = "Compare the fingerprint and approve in FoveaCam → Telemetry → Clients.";
      },
    });
    connectionStatus.textContent = client.trustLan ? "Connected with Trust LAN" : "Connected as a paired client";
    identity.hidden = !client.fingerprint;
    fingerprint.textContent = client.fingerprint;
  } catch (error) {
    connectionStatus.textContent = pending.signal.aborted ? "Connection canceled" : message(error);
  } finally {
    pending = undefined;
    updateButtons();
  }
});
cancel.addEventListener("click", () => pending?.abort());

async function exchange(method: "GET" | "POST") {
  if (!client) return;
  try {
    const signal = AbortSignal.timeout(10_000);
    const response = method === "POST" ? await client.fetchTopic(topic.value, {
      method, signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ payload: JSON.parse(payload.value) }),
    }) : await client.fetchTopic(topic.value, { signal }, new URLSearchParams({ view: "latest" }));
    const text = await response.text();
    addActivity(`${method} ${response.status}\n${text}`);
  } catch (error) {
    addActivity(message(error));
  }
}
publish.addEventListener("click", () => void exchange("POST"));
read.addEventListener("click", () => void exchange("GET"));
watch.addEventListener("click", async () => {
  if (opening || socket) {
    stopWatching();
    return;
  }
  if (!client) return;
  const request = new AbortController();
  opening = request;
  updateButtons();
  try {
    const active = await client.openTopic(topic.value, request.signal);
    if (request.signal.aborted) {
      active.close();
      return;
    }
    socket = active;
    active.addEventListener("message", event => addActivity("WS " + event.data.trim()));
    active.addEventListener("close", event => {
      if (socket !== active) return;
      socket = undefined;
      addActivity("WebSocket closed" + (event.reason ? " — " + event.reason : ""));
      updateButtons();
    });
    active.send(JSON.stringify({ op: "subscribe" }) + "\n");
  } catch (error) {
    if (!request.signal.aborted) addActivity(message(error));
  } finally {
    if (opening === request) opening = undefined;
    updateButtons();
  }
});
