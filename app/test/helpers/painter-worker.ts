// Renders and detects the pictures of a simulated rig off the main thread.

import { parentPort } from "node:worker_threads";
import { paint, type PictureJob } from "./simulated-rig";

parentPort?.on("message", async ({ id, job }: { id: number; job: PictureJob }) => {
  try {
    parentPort!.postMessage({ id, found: await paint(job) });
  } catch (error) {
    parentPort!.postMessage({ id, error: String(error) });
  }
});
