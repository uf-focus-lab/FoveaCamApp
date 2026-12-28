# Local macOS app builds

After each successful local production build of FoveaCam, package and verify the macOS app, then replace `/Applications/FoveaCam.app` with that bundle and verify the installed copy. The user has authorized this replacement as part of each local build. If FoveaCam is running, send the app a normal quit request under this standing authorization (no additional user confirmation is needed) and wait for it to exit. Stage the bundle on the same volume and retain a rollback copy until verification passes. Preserve settings, calibrations, and recordings outside the bundle.

This workflow applies to local production desktop builds only. Docs previews and remote CI have their own workflows.

Stage in a private directory created with Python's `tempfile.mkdtemp(dir="/private/tmp", prefix="FoveaCam-install-")` and name the old bundle `previous.rollback`. After replacement always run `npm run package:verify -- --installed --prune-rollbacks`. This checks the installed copy against the packaged app and retains the two newest rollback builds. On verification failure restore the prior app.

# Releases

Only the owner releases. Set `version` in `app/package.json`, commit, tag that commit `vX.Y.Z` and push the tag; `.github/workflows/release.yml` builds, verifies and publishes every bundle. Never create or push a tag yourself. Follow `docs/spec/arch/releasing.md`.

# Temporary rig data

Run automated rig tests with `python3 scripts/rig-artifacts.py run COMMAND [ARGS...]`. Direct test recordings, frame dumps and scratch data to the absolute directory in `FOVEACAM_TEST_OUTPUT`. Finish recording and analysis before the command exits. The directory is deleted on success or failure. Keep only concise reports and requested deliverables outside it. For interactive tests remove your own dumps immediately after use. Never prune user recordings, calibration files, or handoff fixtures.

# Native builds

Run `npm run native:deps` when a build asks for it (a new machine, compiler, SDK, Meson or GLib, or a changed `scripts/packaging/build-deps.py`): it builds the pinned Aravis and OpenCV that developer, test and release cores link. Then build the core addons with `node scripts/make.cjs build` from `core/`. The addons link with undefined symbols allowed (macOS `dynamic_lookup`), so a source file missing from a build links cleanly and crashes at its first call. Two guards stop that:

- Every CMake glob of sources is `CONFIGURE_DEPENDS`, so a new `.cpp` under `lib/` or `core/src/` re-runs the configure step on the next incremental build.
- `core/scripts/undefined-guard.cmake` runs after each addon links and fails the build, deleting the addon, when `nm -u` lists an unresolved `Motion::` or `convert<` symbol. Extend its pattern when another shared library joins the addon.

`make.cjs` replaces each addon in `core/dist/.bin` with a fresh file instead of overwriting it in place: macOS kills a process that loads a signed binary rewritten in place.

# Gate

`node scripts/gate.mjs TIER...` is the one definition of the gate; every job of `ci.yml` runs its stages.

- `commit`, before every commit: boundaries, types, unit tests, shaders, pyfcap where pytest is installed. About 2 minutes.
- `native`, when the native code changed (`scripts/gate-paths.mjs`): core, host and firmware builds, `nm`, host tests, the core tests that keep no wall-clock pace. When the motion code changed too (`MOTION` there), it also flies every scenario of `motion-virtual`, about 2.5 minutes; CI skips that stage and says so. "Changed" is against the merge base with `--base`: name the parent branch (`--base origin/arch/next`), not your own pushed one, which holds the change already.
- `nightly`, before an install: both, the tests of `scripts/*.py`, and every hardware-free core test in three rounds.

What belongs in the suite:

- A suite test calls one small unit, a function or a class or one native brick, through its own interface.
- App-level behaviour is no suite test: check it on the running app through the Agent API, from `acceptance/`.
- A new behaviour gets a unit test of the function that decides it; when a session's closure decides, move the decision out first.
- Named exceptions, which are whole things on purpose: `motion-virtual` and its subset `motion-joint` (the planner and the firmware on one virtual clock), `app/test/surface-gl.test.ts` (shaders on a graphics processor), and the tests of two tools, `gate` and `core-test-runner`.
- Exception until MirrorLink is split: `app/test/mirror-link-session.test.ts` runs the whole session. Its units then: `startScanNow` (refusal order, cancelling, unwinding), `updateScanNow` (which eyes turn, which plan flies, replay, kept windows, re-arming, revision), `validateTiming` (reasons per mode), `exposeEye` (open slots, replacing), the vergence deadline as a timer object. Add no case to it.

Read the last line: it names every stage as run or skipped, with the reason. Exit 0 is a pass, 1 a failure, 2 not started, 3 nothing run, which proves nothing. A result counts with its printed load. Logs: `.dist/gate/`.
It holds `/private/tmp/fovea-quiet.lock` throughout and `fovea-build.lock` while it compiles, and does not start beside another holder: wait, never remove another's lock.
Timed core tests belong on `scripts/ci-skip.json`. Lab tools outside every tier: `app/test/*-soak.ts` (`vitest run -c vitest.soak.config.ts` from `app/`), and `scripts/study_*.py`, whole solves for a change of the script they name. A core test that opens real devices has a `// rig:` line and runs only with `--rig`; the gate never passes it.
