#!/usr/bin/env python3
"""Pinned lean Aravis/OpenCV source builds for macOS and Linux (manylinux) runners.
System GLib/libusb/zlib/toolchains are provider packages; record exact versions
and preserve their corresponding sources before distributing a public release.
usage: build-deps.py PREFIX [MODULE...]: OpenCV modules beyond the shipped ones, for tests.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import urllib.request

prefix = Path(sys.argv[1]).resolve()
work = prefix.parent / 'native-build'
sources = prefix / 'sources'
sources.mkdir(parents=True, exist_ok=True)
work.mkdir(parents=True, exist_ok=True)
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
        urllib.request.urlretrieve(url, archive)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != sha:
        raise RuntimeError('Checksum mismatch: ' + str(archive))
    if not (work / name).exists():
        with tarfile.open(archive) as tar:
            tar.extractall(work, filter='data')

aravis = work / 'aravis-0.8.35'
run('meson', 'setup', '--wipe' if (work / 'aravis-build').exists() else '--buildtype=release', work / 'aravis-build', aravis,
    '--prefix=' + str(prefix), '--libdir=lib', '-Dviewer=disabled', '-Dgst-plugin=disabled', '-Dintrospection=disabled', '-Ddocumentation=disabled', '-Dtests=false', '-Dusb=enabled')
run('meson', 'compile', '-C', work / 'aravis-build')
run('meson', 'install', '-C', work / 'aravis-build')
run('cmake', '-S', work / 'opencv-4.13.0', '-B', work / 'opencv-build', '-G', 'Ninja',
    '-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_INSTALL_PREFIX=' + str(prefix), '-DCMAKE_INSTALL_LIBDIR=lib',
    '-DOPENCV_EXTRA_MODULES_PATH=' + str(work / 'opencv_contrib-4.13.0/modules'),
    '-DBUILD_LIST=' + ','.join(['core', 'imgproc', 'aruco', 'tracking', 'ximgproc', *sys.argv[2:]]), '-DBUILD_SHARED_LIBS=ON',
    '-DBUILD_TESTS=OFF', '-DBUILD_PERF_TESTS=OFF', '-DBUILD_EXAMPLES=OFF', '-DBUILD_opencv_apps=OFF',
    '-DBUILD_opencv_python3=OFF', '-DBUILD_JAVA=OFF', '-DWITH_FFMPEG=OFF', '-DWITH_GSTREAMER=OFF',
    '-DWITH_QT=OFF', '-DWITH_GTK=OFF', '-DWITH_VTK=OFF', '-DWITH_OPENEXR=OFF', '-DWITH_OPENCL=OFF',
    '-DWITH_IPP=OFF', '-DWITH_ITT=OFF', '-DOPENCV_DOWNLOAD_PATH=' + str(work / 'downloads'))
run('cmake', '--build', work / 'opencv-build', '--parallel', str(min(os.cpu_count() or 2, 4)))
run('cmake', '--install', work / 'opencv-build')
notices = prefix / 'share/licenses'
for name in packages:
    for file in (work / name).iterdir():
        if file.is_file() and any(x in file.name.lower() for x in ('license', 'copying', 'notice', 'authors')):
            (notices / name).mkdir(parents=True, exist_ok=True)
            shutil.copy2(file, notices / name / file.name)
(prefix / 'sources/provenance.json').write_text(json.dumps(packages, indent=2) + '\n')
print('Native dependencies installed at', prefix)
