const { execFileSync } = require("child_process");
const { createHash } = require("crypto");
const { existsSync, readFileSync } = require("fs");
const { homedir } = require("os");
const { join, resolve } = require("path");

const RECIPE = resolve(__dirname, "../../scripts/packaging/build-deps.py");

function said(command, ...args) {
    try {
        return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
        return "none";
    }
}

let known;
/** What shapes the pinned build: its script, the compiler, the SDK, Meson, and the GLib that Aravis builds against. */
function recipe() {
    return (known ??= createHash("sha256").update(JSON.stringify([
        readFileSync(RECIPE, "utf8"), process.platform, process.arch,
        said(process.env.CC || "cc", "--version"),
        process.platform === "darwin" ? said("xcrun", "--show-sdk-build-version") : "",
        said("meson", "--version"), said(process.env.PKG_CONFIG || "pkg-config", "--modversion", "glib-2.0"),
    ])).digest("hex").slice(0, 12));
}

/** Where the pinned Aravis and OpenCV are installed: one folder per recipe, shared by every checkout. */
function nativePrefix() {
    if (process.env.FOVEA_NATIVE_PREFIX) return resolve(process.env.FOVEA_NATIVE_PREFIX);
    return join(homedir(), ".cache/foveacam/native", `${recipe()}-${process.platform}-${process.arch}`, "prefix");
}

/** Why the prefix cannot be linked, or null. build-deps.py writes its provenance last. */
function nativePrefixFault() {
    const file = join(nativePrefix(), "sources/provenance.json");
    if (!existsSync(file)) return "is not built";
    const built = JSON.parse(readFileSync(file, "utf8")).recipe;
    return built === recipe() ? null : `was built by recipe ${built ?? "unknown"}, not ${recipe()}`;
}

/** What a build needs in its environment to link the pinned libraries. Windows names its own through vcpkg. */
function nativeEnv() {
    if (process.platform === "win32") return {};
    const prefix = nativePrefix(), fault = nativePrefixFault();
    if (fault) throw new Error(`The pinned Aravis and OpenCV: ${prefix} ${fault}. Run: npm run native:deps`);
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
    recipe,
    nativePrefix,
    nativePrefixFault,
    nativeEnv,
    getElectronVersion,
};

// As a program: the same, one NAME=VALUE a line, for a build that is not JavaScript's; or the recipe alone.
if (require.main === module) {
    if (process.argv[2] === "--recipe") console.log(recipe());
    else for (const [name, value] of Object.entries(nativeEnv())) console.log(`${name}=${value}`);
}
