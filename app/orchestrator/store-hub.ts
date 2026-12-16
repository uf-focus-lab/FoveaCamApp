// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The orchestrator's and probe's config-store client: MAIN's authority over parentPort.
// Without a parentPort (unit tests) it serves itself from a local authority.
// spec: docs/spec/orchestration/store.md#store-hub

import {
  createStoreClient,
  isStoreServerMessage,
  messageTransport,
  type StoreTransport,
} from "@lib/store-client";
import { createStoreAuthority, serveStoreClient, type StoreChangeSink } from "@lib/store-authority";
import * as fs from "./store.js";

type ParentPort = {
  postMessage(message: unknown): void;
  on(event: "message", listener: (e: { data: unknown }) => void): void;
};

function localTransport(): StoreTransport {
  let changed: StoreChangeSink = () => {};
  const server = serveStoreClient(createStoreAuthority(fs), (...change) => changed(...change));
  return { ...server, onChanged: (sink) => void (changed = sink) };
}

const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;
const client = createStoreClient(
  parentPort
    ? messageTransport({
        post: (msg) => parentPort.postMessage(msg),
        onMessage: (cb) =>
          parentPort.on("message", ({ data }) => isStoreServerMessage(data) && cb(data)),
      })
    : localTransport(),
);

export const { read, write, update, clear, list, subscribe, subscribeDirectory } = client;
/** Cumulative write/update/clear counts for this process (perf substrate). */
export const writeCounts = client.counts;
