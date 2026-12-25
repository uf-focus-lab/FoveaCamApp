// The packaged app's import check covers exactly the modules core hands out.
// spec: docs/spec/arch/packaging.md#package-contents-and-verification

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const root = join(__dirname, "../..");

it("the packaging smoke loads every module core exports, and no other", () => {
  const { exports } = JSON.parse(readFileSync(join(root, "core/package.json"), "utf8")) as { exports: Record<string, object> };
  const runtime = Object.entries(exports).filter(([name, how]) => name !== "." && "require" in how).map(([name]) => name.slice(2));
  const smoke = readFileSync(join(root, "scripts/packaging/smoke.cjs"), "utf8");
  const loaded = smoke.match(/for \(const name of (\[[^\]]*\])\) \{\s*assert\.ok\(load\('core\/' \+ name\)/)?.[1];
  expect(JSON.parse(loaded!.replaceAll("'", '"')).sort()).toEqual(runtime.sort());
});
