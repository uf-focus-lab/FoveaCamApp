#!/usr/bin/env python3
"""Pinned lean Aravis/OpenCV source builds for macOS and Linux (manylinux) runners.
System GLib/libusb/zlib/toolchains are provider packages; record exact versions
and preserve their corresponding sources before distributing a public release.
usage: build-deps.py PREFIX. Developers run it through npm run native:deps.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import urllib.request

prefix = Path(sys.argv[1]).resolve()
work = prefix.parent / 'native-build'
sources = prefix / 'sources'
provenance = sources / 'provenance.json'
sources.mkdir(parents=True, exist_ok=True)
work.mkdir(parents=True, exist_ok=True)
# A shell's own flags are no part of the recipe.
for name in ('CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'OBJCFLAGS', 'LDFLAGS', 'CPATH', 'LIBRARY_PATH', 'CMAKE_PREFIX_PATH'):
    os.environ.pop(name, None)
# The mark of a finished prefix: gone until this run has finished too.
provenance.unlink(missing_ok=True)
recipe = subprocess.check_output(['node', str(Path(__file__).resolve().parents[2] / 'core/scripts/env.cjs'), '--recipe'], text=True).strip()
packages = {
 'aravis-0.8.35': ('https://github.com/AravisProject/aravis/releases/download/0.8.35/aravis-0.8.35.tar.xz', '8089af991fc3a2644ab04b2ddf82623cd663d80c7ebbdefa93ddbc17ea702ddb', 'LGPL-2.1-or-later'),
 'opencv-4.13.0': ('https://github.com/opencv/opencv/archive/refs/tags/4.13.0.tar.gz', '1d40ca017ea51c533cf9fd5cbde5b5fe7ae248291ddf2af99d4c17cf8e13017d', 'Apache-2.0'),
 'opencv_contrib-4.13.0': ('https://github.com/opencv/opencv_contrib/archive/refs/tags/4.13.0.tar.gz', '1e0077a4fd2960a7d2f4c9e49d6ba7bb891cac2d1be36d7e8e47aa97a9d1039b', 'Apache-2.0'),
}

def run(*args):
    subprocess.run(list(map(str, args)), check=True)

for name, (url, sha, _) in packages.items():
    archive = sources / (name + ('.tar.xz' if url.endswith('.xz') else '.tar.gz'))
    if not archive.exists():
        part = archive.with_name(archive.name + '.part')
        urllib.request.urlretrieve(url, part)
        part.replace(archive)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != sha:
        raise RuntimeError('Checksum mismatch: ' + str(archive))
    # Unpacked every time, so what is compiled is what was checked.
    shutil.rmtree(work / name, ignore_errors=True)
    with tarfile.open(archive) as tar:
        tar.extractall(work, filter='data')
for name in ('aravis-build', 'opencv-build'):
    shutil.rmtree(work / name, ignore_errors=True)

aravis = work / 'aravis-0.8.35'
run('meson', 'setup', '--buildtype=release', work / 'aravis-build', aravis,
    '--prefix=' + str(prefix), '--libdir=lib', '-Dviewer=disabled', '-Dgst-plugin=disabled', '-Dintrospection=disabled', '-Ddocumentation=disabled', '-Dtests=false', '-Dusb=enabled')
run('meson', 'compile', '-C', work / 'aravis-build')
run('meson', 'install', '-C', work / 'aravis-build')
run('cmake', '-S', work / 'opencv-4.13.0', '-B', work / 'opencv-build', '-G', 'Ninja',
    '-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_INSTALL_PREFIX=' + str(prefix), '-DCMAKE_INSTALL_LIBDIR=lib',
    '-DOPENCV_EXTRA_MODULES_PATH=' + str(work / 'opencv_contrib-4.13.0/modules'),
    '-DBUILD_LIST=core,imgproc,aruco,tracking,ximgproc', '-DBUILD_SHARED_LIBS=ON',
    '-DBUILD_TESTS=OFF', '-DBUILD_PERF_TESTS=OFF', '-DBUILD_EXAMPLES=OFF', '-DBUILD_opencv_apps=OFF',
    '-DBUILD_opencv_python3=OFF', '-DBUILD_JAVA=OFF', '-DWITH_FFMPEG=OFF', '-DWITH_GSTREAMER=OFF',
    '-DWITH_QT=OFF', '-DWITH_GTK=OFF', '-DWITH_VTK=OFF', '-DWITH_OPENEXR=OFF', '-DWITH_AVIF=OFF', '-DWITH_OPENCL=OFF',
    # Nothing the machine happens to have: its own copies are built, and Accelerate is macOS's.
    '-DOPENCV_FORCE_3RDPARTY_BUILD=ON', '-DWITH_EIGEN=OFF', '-DWITH_JPEGXL=OFF', '-DWITH_VA=OFF',
    '-DWITH_LAPACK=' + ('ON' if sys.platform == 'darwin' else 'OFF'),
    '-DWITH_IPP=OFF', '-DWITH_ITT=OFF', '-DOPENCV_DOWNLOAD_PATH=' + str(work / 'downloads'))
run('cmake', '--build', work / 'opencv-build', '--parallel', str(min(os.cpu_count() or 2, 4)))
run('cmake', '--install', work / 'opencv-build')
notices = prefix / 'share/licenses'
TERMS = re.compile(r'licen[sc]e|copying|notice|authors|patents|copyright', re.I)

def keep_terms(source, name):
    """The licence files of `source`, at its top or in a folder named for them."""
    found = [file for pattern in ('*', '*/*') for file in source.glob(pattern) if file.is_file()
             and TERMS.search(file.name if file.parent == source else file.parent.name)]
    if not found:
        raise RuntimeError('No licence found for ' + name)
    for file in found:
        target = notices / name / file.relative_to(source)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(file, target)

for name in packages:
    keep_terms(work / name, name)
# Compiled into OpenCV's libraries; OpenCV installs only some of their terms.
compiled = {file.relative_to(work / 'opencv-build').parts for file in (work / 'opencv-build').rglob('*.o')}
for name in sorted({parts[1] for parts in compiled if parts[0] == '3rdparty'}):
    keep_terms(work / 'opencv-4.13.0/3rdparty' / name, name)
hals = {parts[1] for parts in compiled if parts[0] == 'hal'}
if 'kleidicv' in hals:
    keep_terms(next((work / 'opencv-build/3rdparty/kleidicv').glob('kleidicv-*/')), 'kleidicv')
if 'carotene' in hals:
    # Its terms are the comment that opens each of its files.
    text = (work / 'opencv-4.13.0/hal/carotene/include/carotene/functions.hpp').read_text()
    (notices / 'carotene').mkdir(parents=True, exist_ok=True)
    (notices / 'carotene/LICENSE').write_text(text[:text.index('*/') + 2] + '\n')
if hals - {'kleidicv', 'carotene'}:
    raise RuntimeError('Whose terms? ' + ', '.join(sorted(hals)))
provenance.write_text(json.dumps({'recipe': recipe, 'packages': packages}, indent=2) + '\n')
print('Native dependencies installed at', prefix)
