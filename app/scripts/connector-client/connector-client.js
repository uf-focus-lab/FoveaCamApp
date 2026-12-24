// Generated from client.ts by build.mjs. MIT license, Copyright (c) 2026 Yuxuan Zhang.
"use strict";
(() => {
  // lib/connector/types.ts
  var ConnectorError = class extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
      this.name = "ConnectorError";
    }
  };
  function connectorError(error) {
    if (error instanceof ConnectorError) return error;
    const { code, message } = error ?? {};
    return new ConnectorError(typeof code === "string" ? code : "failed", typeof message === "string" ? message : String(error));
  }

  // lib/connector/endpoint.ts
  var ConnectorEndpoint = class {
    constructor(post, handler) {
      this.post = post;
      this.handler = handler;
    }
    nextId = 0;
    outgoing = /* @__PURE__ */ new Map();
    incoming = /* @__PURE__ */ new Map();
    closed = null;
    /** Settles when the other end answers, also after an abort: `signal` only asks it to stop. */
    invoke(command, args, options = {}) {
      const { timeoutMs, signal, onProgress } = options;
      if (this.closed) return Promise.reject(this.closed);
      if (signal?.aborted) return Promise.reject(abortFault(signal));
      return new Promise((resolve, reject) => {
        const id = ++this.nextId;
        const abort = () => this.post({ type: "cancel", id });
        signal?.addEventListener("abort", abort, { once: true });
        this.outgoing.set(id, { resolve, reject, onProgress, settle: () => signal?.removeEventListener("abort", abort) });
        try {
          this.post({ type: "invoke", id, command, args, ...timeoutMs === void 0 ? {} : { timeoutMs } });
        } catch (error) {
          this.settle(id)?.reject(error);
        }
      });
    }
    /** Every `invoke` is answered by exactly one `result` or `error`, also after `cancel`. */
    receive(message) {
      if (this.closed) return;
      switch (message.type) {
        case "invoke":
          return void this.serve(message);
        case "cancel":
          return this.incoming.get(message.id)?.abort(new ConnectorError("cancelled", "The caller cancelled."));
        case "progress":
          return this.outgoing.get(message.id)?.onProgress?.(message.value);
        case "result":
          return this.settle(message.id)?.resolve(message.value);
        case "error":
          return this.settle(message.id)?.reject(connectorError(message));
      }
    }
    close(fault) {
      if (this.closed) return;
      this.closed = fault;
      for (const id of [...this.outgoing.keys()]) this.settle(id)?.reject(fault);
      for (const controller of this.incoming.values()) controller.abort(new ConnectorError("cancelled", "The caller left."));
      this.incoming.clear();
    }
    settle(id) {
      const call = this.outgoing.get(id);
      this.outgoing.delete(id);
      call?.settle();
      return call;
    }
    async serve(message) {
      const { id } = message;
      if (this.incoming.has(id)) return this.post({ type: "error", id: null, code: "bad_message", message: `Call ${id} is already running.` });
      const controller = new AbortController();
      this.incoming.set(id, controller);
      const reply = (answer) => {
        if (this.incoming.get(id) === controller) this.post(answer);
      };
      try {
        const value = await this.handler(message, {
          signal: controller.signal,
          progress: (value2) => reply({ type: "progress", id, value: value2 })
        });
        reply({ type: "result", id, value: value ?? null });
      } catch (error) {
        const { code, message: text } = connectorError(error);
        try {
          reply({ type: "error", id, code, message: text });
        } catch {
        }
      } finally {
        if (this.incoming.get(id) === controller) this.incoming.delete(id);
      }
    }
  };
  function abortFault(signal) {
    return signal.reason instanceof ConnectorError ? signal.reason : new ConnectorError("cancelled", "The call was cancelled.");
  }

  // lib/connector/log.ts
  function connectorJson(value) {
    return JSON.stringify(value ?? null, (_key, v) => typeof v === "bigint" ? { $bigint: String(v) } : v);
  }

  // scripts/connector-client/client.ts
  var FIRST_RETRY_MS = 500;
  var MAX_RETRY_MS = 5e3;
  var REPLACED = 4e3;
  var ConnectorClient = class {
    constructor(url, options) {
      this.url = url;
      this.options = options;
      this.open();
    }
    commands = /* @__PURE__ */ new Map();
    providers = /* @__PURE__ */ new Map();
    listeners = /* @__PURE__ */ new Map();
    socket = null;
    endpoint = null;
    retryMs = FIRST_RETRY_MS;
    retryTimer;
    stopped = false;
    get connected() {
      return this.endpoint !== null;
    }
    get peers() {
      return [...this.providers.values()];
    }
    /** Adds or replaces commands; `unavailable: "reason"` lists one that cannot be called now. */
    register(definitions) {
      for (const [name, definition] of Object.entries(definitions)) this.commands.set(name, definition);
      this.announce();
    }
    unregister(...names) {
      for (const name of names) this.commands.delete(name);
      this.announce();
    }
    /** Call `<provider>.<command>`; rejects with `{ code, message }`. */
    invoke(command, args, options) {
      return this.endpoint?.invoke(command, args, options) ?? Promise.reject(new ConnectorError("peer_gone", "Not connected."));
    }
    on(event, listener) {
      const set = this.listeners.get(event) ?? /* @__PURE__ */ new Set();
      this.listeners.set(event, set.add(listener));
      return () => set.delete(listener);
    }
    close() {
      this.stopped = true;
      clearTimeout(this.retryTimer);
      this.socket?.close();
    }
    open() {
      const socket = this.socket = new WebSocket(this.url);
      const post = (message) => socket.send(connectorJson(message));
      socket.onopen = () => {
        this.retryMs = FIRST_RETRY_MS;
        this.endpoint = new ConnectorEndpoint(post, ({ command, args }, context) => {
          const definition = this.commands.get(command);
          if (!definition) throw new ConnectorError("unknown_command", `No command ${command}.`);
          return definition.handler(args, context);
        });
        post({ type: "hello", ...this.options });
        this.announce();
        this.emit("open", void 0);
      };
      socket.onmessage = ({ data }) => this.receive(JSON.parse(data));
      socket.onclose = ({ code }) => {
        const replaced = code === REPLACED;
        const wasOpen = this.endpoint;
        this.endpoint = null;
        wasOpen?.close(new ConnectorError("peer_gone", "The connection closed."));
        this.providers.clear();
        if (wasOpen) {
          this.emit("commands", this.peers);
          this.emit("close", { replaced });
        }
        if (this.stopped || replaced) return;
        this.retryTimer = setTimeout(() => this.open(), this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
      };
    }
    receive(message) {
      if (message.type === "hello") return;
      if (message.type === "commands") {
        const { peer, list } = message;
        if (list.length) this.providers.set(peer, { peer, list });
        else this.providers.delete(peer);
        this.emit("commands", this.peers);
      } else if (message.type === "error" && message.id === null) {
        this.emit("fault", { code: message.code, message: message.message });
      } else {
        this.endpoint?.receive(message);
      }
    }
    announce() {
      if (!this.endpoint) return;
      const list = [...this.commands].map(([name, { description, args, result, unavailable = null, moves }]) => ({ name, description, args, result, unavailable, moves }));
      this.socket.send(connectorJson({ type: "commands", peer: this.options.name, list }));
    }
    emit(event, value) {
      for (const listener of this.listeners.get(event) ?? []) listener(value);
    }
  };
  var connect = (url, options) => new ConnectorClient(url, options);
  globalThis.FoveaConnector = { connect, ConnectorError };
})();
