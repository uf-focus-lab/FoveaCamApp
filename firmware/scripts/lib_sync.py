# ------------------------------------------------------
# Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
# This source code is licensed under the MIT license.
# You may find the full license in project root directory.
# -------------------------------------------------------
#
# Build pre-action: PlatformIO installs lib_deps = file://../lib as a copy in
# .pio/libdeps/<env>/lib and never refreshes it. Before every build this
# brings that copy to the content of ../lib, so no build compiles against
# stale shared headers.

import filecmp
import os
import shutil

Import("env")  # noqa: F821

# Written by PlatformIO into the copy; not in ../lib.
INSTALLER_FILES = {".piopm", "library.json"}


def files(root):
    found = set()
    for folder, dirs, names in os.walk(root):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for name in names:
            path = os.path.relpath(os.path.join(folder, name), root)
            if path not in INSTALLER_FILES:
                found.add(path)
    return found


def sync(source, copy):
    wanted, held = files(source), files(copy)
    changed = 0
    for path in held - wanted:
        os.remove(os.path.join(copy, path))
        changed += 1
    for path in wanted:
        src, dst = os.path.join(source, path), os.path.join(copy, path)
        if path in held and filecmp.cmp(src, dst, shallow=False):
            continue
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy2(src, dst)
        changed += 1
    return changed


project = env.subst("$PROJECT_DIR")  # noqa: F821
source = os.path.normpath(os.path.join(project, "..", "lib"))
copy = os.path.join(env.subst("$PROJECT_LIBDEPS_DIR"), env.subst("$PIOENV"), "lib")  # noqa: F821
if os.path.isdir(copy):
    changed = sync(source, copy)
    if changed:
        print(f"lib_sync: refreshed {changed} file(s) of {copy} from {source}")
