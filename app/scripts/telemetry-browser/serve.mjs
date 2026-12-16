import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const server = await createServer({
  root: fileURLToPath(new URL(".", import.meta.url)),
  configFile: false,
  server: { host: "127.0.0.1", port: 4173 },
});
await server.listen();
server.printUrls();
