// Hardware-free OS boundary gate: a separate process retains the old SHM
// mapping while its publisher is replaced. This exercises the real Windows
// named mapping lifetime, rather than worker threads sharing an addon image.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pipe, __origin__, cleanup } from "core";

type Reader = {
  open(name: string): object;
  readInto(handle: object, data: ArrayBuffer, last: bigint):
    { seq: bigint } | { closed: true } | null;
  close(handle: object): void;
};
const require = createRequire(import.meta.url);
const readerPath = join(dirname(__origin__), `${basename(__origin__, ".node")}-shm-reader.node`);
const reader = require(readerPath) as Reader;

if (process.argv[2] === "--reader") {
  const handle = reader.open(process.argv[3]);
  const dest = new ArrayBuffer(16);
  const frame = reader.readInto(handle, dest, 0n);
  assert(frame && "seq" in frame);
  assert.deepEqual([...new Uint8Array(dest)], Array(16).fill(0x1a));
  const seq = frame.seq;
  process.on("message", (command) => {
    if (command === "check") {
      // Writer close/drop must not invalidate a view held in another process.
      const retained = reader.readInto(handle, dest, 0n);
      assert(retained && "seq" in retained && retained.seq === seq);
      assert.deepEqual([...new Uint8Array(dest)], Array(16).fill(0x1a));
      assert.deepEqual(reader.readInto(handle, dest, seq), { closed: true });
      process.send!({ phase: "checked" });
    } else if (command === "close") {
      reader.close(handle);
      cleanup();
      process.send!({ phase: "closed" }, () => process.disconnect());
    }
  });
  process.send!({ phase: "ready" });
} else {
  const P = Pipe as unknown as {
    advertise(spec: Record<string, unknown>): void;
    connect(id: string): { shmName: string };
    offerFrame(id: string, w: number, h: number, byte: number): void;
    close(id: string): void;
    drop(id: string): void;
  };
  const id = `platform-boundaries:${process.pid}`;
  const advertise = () => P.advertise({
    id, pixelFormat: "Mono8", dtype: "U8", width: 4, height: 4,
    channels: 1, stride: 4, bytesPerFrame: 16, ringDepth: 3,
  });
  advertise();
  const first = P.connect(id).shmName;
  P.offerFrame(id, 4, 4, 0x1a);
  const child = fork(fileURLToPath(import.meta.url), ["--reader", first], {
    stdio: ["inherit", "inherit", "inherit", "ipc"],
  });
  const message = (phase: string) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { finish(); reject(new Error(`child timeout: ${phase}`)); }, 10_000);
    const onExit = (code: number | null) => {
      finish(); reject(new Error(`reader exited before ${phase}: ${code}`));
    };
    const onMessage = (value: unknown) => {
      assert.deepEqual(value, { phase });
      finish(); resolve();
    };
    const finish = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
    };
    child.once("message", onMessage);
    child.once("exit", onExit);
  });
  try {
    await message("ready");
    P.close(id);
    P.drop(id);
    advertise();
    const second = P.connect(id).shmName;
    assert.notEqual(second, first, "replacement publisher needs a fresh name");
    P.offerFrame(id, 4, 4, 0x0a);
    const current = reader.open(second);
    const bytes = new ArrayBuffer(16);
    try {
      assert(reader.readInto(current, bytes, 0n));
      assert.deepEqual([...new Uint8Array(bytes)], Array(16).fill(0x0a));
    } finally { reader.close(current); }
    const checked = message("checked");
    child.send("check");
    await checked;
    if (process.platform === "win32") {
      // Windows retains the name until the final handle/view disappears.
      const old = reader.open(first);
      reader.close(old);
    } else {
      assert.throws(() => reader.open(first), /shm_open/);
    }
    const closed = message("closed");
    child.send("close");
    await closed;
    assert.throws(() => reader.open(first), /shm_open|OpenFileMapping/);
    console.log("cross-process SHM replacement and mapping cleanup passed");
  } finally {
    if (child.connected) child.kill();
    P.close(id);
    P.drop(id);
    cleanup();
  }
}
