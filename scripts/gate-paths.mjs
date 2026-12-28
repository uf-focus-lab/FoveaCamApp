/** What the native tier of gate.mjs depends on. app/test/gate.test.ts finds what is missing here. */
export const NATIVE = [
  "core", "lib", "firmware", "test",
  "scripts/packaging/build-deps.py", "scripts/target-detect.py", "scripts/ci-skip.json",
  "app/lib/target-pattern.ts", "app/lib/exposure-record.ts", "app/lib/util/time.ts", "docs/schema",
  "package.json", "package-lock.json",
];
