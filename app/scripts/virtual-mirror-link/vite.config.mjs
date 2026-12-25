import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import svgLoader from "@zhangyx1998/svg-loader";
import { syntheticInputs } from "./synthetic-inputs.mjs";

const app = fileURLToPath(new URL("../../", import.meta.url));
const initializeCaptureState = {
  name: "virtual-capture-initial-state",
  enforce: "pre",
  transform(source, id) {
    if (id.endsWith("/windows/app-registry.ts")) {
      return source.replaceAll("import.meta.env.DEV", "true");
    }
    if (id.endsWith("/modules/playground/index.vue")) {
      return source.replace('from "@lib/marker.js"', 'from "@lib/projection-geom"')
        .replace('from "core/Vision"', 'from "../../scripts/virtual-mirror-link/marker-fixture.js"');
    }
    if (id.endsWith("/windows/ViewerWindow.vue")) {
      // Strip Vue proxies at the fixture transport boundary.
      return source.replace("port?.postMessage(cmd);", "port?.postMessage(JSON.parse(JSON.stringify(cmd)));");
    }
    if (id.endsWith("/windows/WelcomeWindow.vue")) {
      return source.replace('src="/FoveaCam Duo Mini.png"', 'src="../../public/FoveaCam Duo Mini.png"');
    }
    if (id.endsWith("/modules/mirror-link/CheckerView.vue")) {
      const mean = "const meanPsf = computed(() => measurePsf.value?.(null));";
      if (!source.includes(mean)) throw new Error("Frozen PSF capture seam changed");
      return source.replace(mean, `const meanPsf = computed(() => {
  const value = measurePsf.value?.(null);
  const sparsify = window.virtualCapture.sparsifyMeanPsf;
  return sparsify ? sparsify(value) : value;
});`);
    }
    if (!id.endsWith("/modules/mirror-link/index.vue")) return null;
    const replacements = [
      ["const drawer_height = ref(0);", `const virtualCapture = window.virtualCapture;
const drawer_height = ref(virtualCapture.initial.drawerHeight);`],
      ["<Drawer v-model=\"drawer_height\"", `<Drawer :toggle="virtualCapture.initial.drawerHeight > 0" v-model="drawer_height"`],
      ["const sampleGridL = ref(false), sampleGridR = ref(false);",
       'const sampleGridL = ref(virtualCapture.initial.sampleGrid.L), sampleGridR = ref(virtualCapture.initial.sampleGrid.R); virtualCapture.read = () => ({ drawerHeight: drawer_height.value, sampleGrid: { L: sampleGridL.value, R: sampleGridR.value } });'],
    ];
    for (const [from, to] of replacements) {
      if (!source.includes(from)) throw new Error("Mirror Link capture state seam changed: " + from);
      source = source.replace(from, to);
    }
    return source;
  },
};
export default {
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "./",
  publicDir: false,
  build: { target: "esnext" },
  plugins: [
    initializeCaptureState,
    syntheticInputs,
    svgLoader(),
    vue(),
  ],
  resolve: {
    dedupe: ["vue"],
    alias: {
      "./surface.worker.ts?worker&inline": fileURLToPath(new URL("./surface.worker.js", import.meta.url)) + "?worker&inline",
      "@src/components/PosView.vue": app + "src/components/PosPad.vue",
      "@": app + "src",
      "@lib": app + "lib",
      "@src": app + "src",
      "@modules": app + "modules",
      "@orchestrator": app + "orchestrator",
      "telecanvas/view": fileURLToPath(new URL("./telecanvas-view-fixture.js", import.meta.url)),
    },
  },
};
