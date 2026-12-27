const { createHash } = require("crypto");
const { existsSync, readFileSync } = require("fs");
const { homedir } = require("os");
const { join, resolve } = require("path");

const RECIPE = resolve(__dirname, "../../scripts/packaging/build-deps.py");

/** Where the pinned Aravis and OpenCV are installed: one folder per recipe, shared by every checkout. */
function nativePrefix() {
    if (process.env.FOVEA_NATIVE_PREFIX) return resolve(process.env.FOVEA_NATIVE_PREFIX);
    const recipe = createHash("sha256").update(readFileSync(RECIPE)).digest("hex").slice(0, 12);
    return join(homedir(), ".cache/foveacam/native", `${recipe}-${process.platform}-${process.arch}`, "prefix");
}

/** build-deps.py writes its provenance last, so an interrupted build does not count. */
const nativePrefixReady = () => existsSync(join(nativePrefix(), "sources/provenance.json"));

/** What a build needs in its environment to link the pinned libraries. Windows names its own through vcpkg. */
function nativeEnv() {
    if (process.platform === "win32") return {};
    if (!nativePrefixReady())
        throw new Error(`The pinned Aravis and OpenCV are not built (${nativePrefix()}). Run: npm run native:deps`);
    const prefix = nativePrefix();
    return {
        FOVEA_NATIVE_PREFIX: prefix,
        FOVEA_NATIVE_NOTICE_DIRS: process.env.FOVEA_NATIVE_NOTICE_DIRS || join(prefix, "share/licenses"),
        OpenCV_DIR: join(prefix, "lib/cmake/opencv4"),
        PKG_CONFIG_PATH: [join(prefix, "lib/pkgconfig"), process.env.PKG_CONFIG_PATH].filter(Boolean).join(":"),
    };
}

function getElectronVersion() {
    // Read the pinned package version without executing npx.cmd (which is a
    // Windows batch file) or depending on a downloaded development executable.
    return require("electron/package.json").version;
}

module.exports = {
    nativePrefix,
    nativePrefixReady,
    nativeEnv,
    getElectronVersion,
};

// As a program: the same, one NAME=VALUE a line, for a build that is not JavaScript's.
if (require.main === module)
    for (const [name, value] of Object.entries(nativeEnv())) console.log(`${name}=${value}`);
