import { expect, it, vi } from "vitest";
import { connectorSaveDirectory } from "@orchestrator/save-directory";

const { read } = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@orchestrator/store-hub", () => ({ read }));
vi.mock("@lib/util/fs", () => ({ resolveDefaultSavePath: async (name: string, dir: string) => `${dir}/${name}` }));

it("looks the folder up again after a failed lookup, then keeps it", async () => {
  const next = connectorSaveDirectory("app");
  read.mockRejectedValueOnce(new Error("store unavailable"));
  await expect(next()).rejects.toThrow("store unavailable");
  read.mockResolvedValue({ default_save_dir: "/data" });
  const path = await next();
  expect(path).toMatch(/^\/data\/.*\.app\.connector\/0002$/);
  expect((await next()).slice(0, -4)).toBe(path.slice(0, -4));
  expect(read).toHaveBeenCalledTimes(2);
});
