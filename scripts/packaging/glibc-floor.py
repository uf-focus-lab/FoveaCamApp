#!/usr/bin/env python3
"""Fail when a binary under DIR needs a newer glibc or libstdc++ than the Linux floor.

Reads each ELF file's version-needs table, which is what the dynamic loader checks
before it runs anything. A weak need never stops a load, so it is ignored.
"""
import os
from pathlib import Path
import re
import subprocess
import sys

# AlmaLinux 8 / manylinux_2_28: glibc 2.28, libstdc++ from GCC 8.
FLOOR = {'GLIBC': (2, 28), 'GLIBCXX': (3, 4, 25), 'CXXABI': (1, 3, 11)}
# The one exception. The pinned FFmpeg links glibc's resolver statically, so it needs nine
# private symbols of the system's libc. It is linked BIND_NOW: a glibc without them stops
# `ffmpeg -version`, which the linux-clean job runs on each distribution.
PRIVATE_ALLOWED = ('native', 'ffmpeg', 'ffmpeg')
NEED = re.compile(r'Name: (GLIBC|GLIBCXX|CXXABI)_(\S+)\s+Flags: (.*?)\s+Version:')


def needs(file):
    readelf = os.environ.get('READELF', 'readelf')
    output = subprocess.run([readelf, '-V', '-W', str(file)], check=True, capture_output=True, text=True).stdout
    return {(family, version) for family, version, flags in NEED.findall(output) if 'WEAK' not in flags}


def number(version):
    """A tuple to compare, or None for a private or feature tag no floor can promise."""
    return tuple(map(int, version.split('.'))) if re.fullmatch(r'[\d.]+', version) else None


def is_elf(file):
    with file.open('rb') as stream:
        return stream.read(4) == b'\x7fELF'


files = [p for root in sys.argv[1:] for p in sorted(Path(root).rglob('*')) if p.is_file() and not p.is_symlink() and is_elf(p)]
if not files:
    sys.exit('No ELF files in ' + ' '.join(sys.argv[1:]))
highest = {}
above = []
for file in files:
    for family, version in needs(file):
        value = number(version)
        if (family, version) == ('GLIBC', 'PRIVATE') and file.parts[-3:] == PRIVATE_ALLOWED:
            print(f'GLIBC_PRIVATE allowed: {file}')
            continue
        if value is None or value > FLOOR[family]:
            above.append(f'{file}: {family}_{version}')
        if value:
            highest[family] = max(highest.get(family, ((), None)), (value, str(file)))
for family, (value, file) in sorted(highest.items()):
    print(f'{family} {".".join(map(str, value))} (floor {".".join(map(str, FLOOR[family]))}) {file}')
if above:
    sys.exit('Above the floor:\n  ' + '\n  '.join(sorted(above)))
print(f'{len(files)} binaries run on the floor')
