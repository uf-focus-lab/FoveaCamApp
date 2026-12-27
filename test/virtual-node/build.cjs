const { resolve } = require("path");
const { BuildSystem } = require("cmake-js");
const { findOpenCVOptions } = require("../../core/scripts/env.cjs");
const directory = __dirname;
new BuildSystem({
    directory, out: resolve(directory, "build"), target: "core_virtual",
    runtime: "node", runtimeVersion: process.versions.node, arch: process.arch,
    cMakeOptions: findOpenCVOptions(),
}).build().catch((error) => { console.error(error); process.exitCode = 1; });
