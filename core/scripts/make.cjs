const { BuildSystem } = require("cmake-js");
const { existsSync, rmSync, mkdirSync, copyFileSync, readFileSync } = require("fs");
const { resolve } = require("path");
const { execFileSync } = require("child_process");
const { nativeEnv, getElectronVersion } = require("./env.cjs");

// `virtual` builds the core that runs in virtual time (test/virtual-core), for Node alone.
const isVirtual = process.argv[2] === "virtual";
const cmd = isVirtual ? "build" : process.argv[2];
const arch = process.arch;

const bin = resolve("dist", ".bin");
if (["build", "rebuild", "install"].includes(cmd))
    mkdirSync(bin, { recursive: true });

/** CMake keeps every library it once found: a build tree of other libraries starts over. */
function dropForeignTree(out) {
    const cache = resolve(out, "CMakeCache.txt");
    if (!process.env.OpenCV_DIR || !existsSync(cache)) return;
    const found = /^OpenCV_DIR:[A-Z]+=(.*)$/m.exec(readFileSync(cache, "utf8"))?.[1];
    if (found !== process.env.OpenCV_DIR) rmSync(out, { recursive: true, force: true });
}

async function make(runtime, version, arch, options = {}) {
    const prefix = [...(isVirtual ? ["virtual"] : []), runtime, version, arch].join("-");
    dropForeignTree(resolve("build", prefix));
    const buildSystem = new BuildSystem({
        ...(isVirtual ? { directory: resolve("../test/virtual-core"), target: "core_virtual" } : {}),
        out: resolve("build", prefix),
        runtime: runtime,
        runtimeVersion: version,
        arch: arch,
        cMakeOptions: {
            CMAKE_COLOR_DIAGNOSTICS: process.stdout.isTTY ? "ON" : "OFF",
            ...(process.env.OpenCV_DIR ? { OpenCV_DIR: process.env.OpenCV_DIR } : {}),
            ...(process.env.PKG_CONFIG ? { PKG_CONFIG_EXECUTABLE: process.env.PKG_CONFIG } : {}),
            ...(process.env.CMAKE_TOOLCHAIN_FILE ? { CMAKE_TOOLCHAIN_FILE: process.env.CMAKE_TOOLCHAIN_FILE } : {}),
            ...(process.env.VCPKG_TARGET_TRIPLET ? { VCPKG_TARGET_TRIPLET: process.env.VCPKG_TARGET_TRIPLET } : {}),
            ...(process.env.VCPKG_INSTALLED_DIR ? { VCPKG_INSTALLED_DIR: process.env.VCPKG_INSTALLED_DIR } : {}),
            ...(process.env.CMAKE_PREFIX_PATH ? { CMAKE_PREFIX_PATH: process.env.CMAKE_PREFIX_PATH } : {}),
            ...options,
        },
    });
    if (typeof buildSystem[cmd] !== "function")
        throw new Error(`Unknown command: ${cmd}`);
    console.log(`[${cmd.toUpperCase()}] ${prefix}`);
    await buildSystem[cmd]();
    const src = resolve("build", prefix, "Release", isVirtual ? "core_virtual.node" : "core.node");
    const dst = resolve(bin, `${prefix}.node`);
    const readerSrc = resolve("build", prefix, "Release", "fovea_shm_reader.node");
    const readerDst = resolve(bin, `${prefix}-shm-reader.node`);
    if (["build", "rebuild", "install"].includes(cmd)) {
        // A fresh file, not an overwrite: macOS kills a process that loads a
        // signed binary rewritten in place.
        for (const [from, to] of isVirtual ? [[src, dst]] : [[src, dst], [readerSrc, readerDst]]) {
            rmSync(to, { force: true });
            copyFileSync(from, to);
        }
    }
    if (cmd === "clean" && existsSync(dst)) rmSync(dst);
    if (cmd === "clean" && existsSync(readerDst)) rmSync(readerDst);
}

async function main() {
    if (cmd !== "clean") Object.assign(process.env, nativeEnv());
    // Create Node.js command
    {
        const runtime = "node";
        const version = process.versions.node;
        await make(runtime, version, arch);
        if (isVirtual) return;
    }
    // An installed Electron runtime is required for app releases. Build failures
    // must fail the command, rather than silently preserving an old addon.
    const electronPackage = resolve(__dirname, "../../node_modules/electron/package.json");
    if (existsSync(electronPackage)) {
        await make("electron", getElectronVersion(), arch, { CXX_FLAGS: "-DV8_MEMORY_CAGE" });
    }
    // The importable modules and the node kinds' types are read from the addon just built.
    if (["build", "rebuild", "install"].includes(cmd))
        execFileSync(process.execPath, [resolve(__dirname, "code-gen.cjs")], { stdio: "inherit" });
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
