# Local macOS app builds

After each successful local production build of FoveaCam, package and verify the macOS app, then replace `/Applications/FoveaCam.app` with that bundle and verify the installed copy. The user has authorized this replacement as part of each local build. If FoveaCam is running, send the app a normal quit request under this standing authorization (no additional user confirmation is needed) and wait for it to exit. Stage the bundle on the same volume and retain a rollback copy until verification passes. Preserve settings, calibrations, and recordings outside the bundle.

This workflow applies to local production desktop builds only. Docs previews and remote CI have their own workflows.

Stage in a private directory created with Python's `tempfile.mkdtemp(dir="/private/tmp", prefix="FoveaCam-install-")` and name the old bundle `previous.rollback`. After replacement always run `npm run package:verify -- --installed --prune-rollbacks`. This checks the installed copy against the packaged app and retains the two newest rollback builds. On verification failure restore the prior app.

# Temporary rig data

Run automated rig tests with `python3 scripts/rig-artifacts.py run COMMAND [ARGS...]`. Direct test recordings, frame dumps and scratch data to the absolute directory in `FOVEACAM_TEST_OUTPUT`. Finish recording and analysis before the command exits. The directory is deleted on success or failure. Keep only concise reports and requested deliverables outside it. For interactive tests remove your own dumps immediately after use. Never prune user recordings, calibration files, or handoff fixtures.
