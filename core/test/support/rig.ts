// The first import of every test whose header has a `// rig:` line. Those open real
// devices, so without --rig the process ends here, before anything is opened.
import { basename } from "node:path";

if (!process.argv.includes("--rig")) {
  console.error(`${basename(process.argv[1] ?? "")} opens real devices. Nothing was opened. Pass --rig to run it on the rig.`);
  process.exit(2);
}
