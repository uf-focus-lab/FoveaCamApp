# Local macOS app builds

After each successful local production build of FoveaCam, package and verify the macOS app, then replace `/Applications/FoveaCam.app` with that bundle and verify the installed copy. The user has authorized this replacement as part of each local build. If FoveaCam is running, send the app a normal quit request under this standing authorization (no additional user confirmation is needed) and wait for it to exit. Stage the bundle on the same volume and retain a rollback copy until verification passes. Preserve settings, calibrations, and recordings outside the bundle.

This workflow applies to local production desktop builds only. Docs previews and remote CI have their own workflows.
