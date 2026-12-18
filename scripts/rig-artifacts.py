"""Manage disposable rig output and verified macOS installer backups only."""
import fcntl
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
SCRATCH = ROOT / '.worker-logs' / '.rig-scratch'
STAGING = Path('/private/tmp')


def private_dir(path):
    return (path.is_dir() and path.resolve() == path and
            path.stat().st_uid == os.getuid() and not path.stat().st_mode & 0o022)


def run_test(command):
    if not command:
        raise SystemExit('Expected a rig test command')
    SCRATCH.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not private_dir(SCRATCH):
        raise SystemExit('Unsafe rig scratch directory')
    # Recover interrupted test runs. An active test holds the lock even if
    # its output has been idle for a day.
    for old in SCRATCH.glob('run-*'):
        marker = old / '.rig-lock'
        if not private_dir(old) or not marker.is_file() or marker.is_symlink():
            continue
        if time.time() - old.stat().st_mtime < 86400:
            continue
        try:
            with marker.open('r+') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                shutil.rmtree(old)
        except (FileNotFoundError, BlockingIOError):
            continue
    with tempfile.TemporaryDirectory(prefix='run-', dir=SCRATCH) as output:
        with (Path(output) / '.rig-lock').open('x') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            result = subprocess.run(command, env={**os.environ, 'FOVEACAM_TEST_OUTPUT': output},
                                    pass_fds=(lock.fileno(),))
            return result.returncode


def app_bundle(path):
    info = path / 'Contents/Info.plist'
    if not private_dir(path) or not info.is_file() or info.resolve() != info:
        return False
    try:
        data = plistlib.loads(info.read_bytes())
    except (OSError, ValueError, plistlib.InvalidFileException):
        return False
    return (data.get('CFBundleIdentifier') == 'cc.z-yx.foveacam-duo'
            and data.get('CFBundleExecutable') == 'FoveaCam Duo'
            and (path / 'Contents/Resources/app.asar').is_file())


def backups():
    result = []
    for d in STAGING.glob('FoveaCam-install-*'):
        if not re.fullmatch(r'FoveaCam-install-[a-z0-9_]{8}', d.name) or not private_dir(d):
            continue
        old = d / 'previous.rollback'
        if list(d.iterdir()) == [old] and app_bundle(old):
            result.append(old)
    return sorted(result, key=lambda p: p.parent.stat().st_mtime_ns, reverse=True)


def prune_rollbacks():
    # Called only after installed-package verification. Never glob a user's
    # recording directory or delete staged, failed, or incomplete installs.
    if not app_bundle(Path('/Applications/FoveaCam.app')):
        raise SystemExit('Missing expected installed FoveaCam')
    active = subprocess.check_output(['/usr/sbin/lsof', '-nP', '-Fn', '-u', str(os.getuid())])
    candidates = backups()
    for old in candidates[2:]:
        if os.fsencode(old) in active or not app_bundle(old):
            continue
        shutil.rmtree(old)
        old.parent.rmdir()
    print(f'FoveaCam rollbacks retained: {len(backups())} of {len(candidates)}')


if __name__ == '__main__':
    if sys.argv[1:] == ['prune-rollbacks'] and sys.platform == 'darwin':
        prune_rollbacks()
    elif sys.argv[1:2] == ['run']:
        sys.exit(run_test(sys.argv[2:]))
    else:
        sys.exit('Usage: python3 scripts/rig-artifacts.py run COMMAND [ARGS...]')
