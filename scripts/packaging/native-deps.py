#!/usr/bin/env python3
"""Collect the actual dynamic dependency closure of every shipped Node addon.

Rewrites staged files only, never the developer's native installation. System
ABI libraries remain supplied by the target OS. The JSON report records inputs,
hashes, final edges, and license locations for release review.
"""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import components

stage = Path(sys.argv[1]).resolve()
system = platform.system()
arch = {'aarch64': 'arm64', 'AMD64': 'x64', 'x86_64': 'x64'}.get(platform.machine(), platform.machine())
node_platform = {'Darwin': 'darwin', 'Linux': 'linux', 'Windows': 'win32'}[system]
libdir = stage / 'node_modules/core/dist/.bin/native'
resources = stage / 'native-resources'
libdir.mkdir(parents=True, exist_ok=True)
(resources / 'licenses').mkdir(parents=True, exist_ok=True)

def run(*args):
    return subprocess.check_output(list(map(str, args)), text=True, stderr=subprocess.STDOUT).strip()

def projected(p):
    relative = p.relative_to(stage)
    if relative.parts[0] == 'native-resources':
        return Path('native', *relative.parts[1:])
    return Path('app.asar.unpacked') / relative

def digest(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()

# node-gyp-build selects one matching prebuild; remove foreign binaries so the
# closure scan cannot accidentally mix OSes/architectures.
for prebuilds in stage.rglob('prebuilds'):
    if prebuilds.is_dir():
        for entry in prebuilds.iterdir():
            if entry.is_dir() and (not entry.name.startswith(node_platform + '-') or arch not in entry.name.split('-', 1)[1].split('+')):
                shutil.rmtree(entry)

# Linux packages target glibc (floor: glibc-floor.py). Musl prebuilds in
# the same npm package are incompatible and must not enter the linker scan.
if system == 'Linux':
    for binary in stage.rglob('*.musl.node'):
        binary.unlink()

roots = sorted(stage.rglob('*.node'))
if not roots:
    raise RuntimeError('No native addons in package')
records = {}
source_for = {}
queue = [(p, p) for p in roots]
ffmpeg = resources / 'ffmpeg' / ('ffmpeg.exe' if system == 'Windows' else 'ffmpeg')
provenance = json.loads((resources / 'ffmpeg/provenance.json').read_text())
queue.append((Path(provenance.get('source', str(ffmpeg))).resolve(), ffmpeg))
license_roots = set()

def system_library(name):
    if system == 'Darwin':
        return name.startswith(('/System/Library/', '/usr/lib/'))
    if system == 'Linux':
        # GLib too: Electron itself links the system one, and a second copy in the
        # same process would have its own GObject type system. Keep verify.mjs in step.
        return bool(re.match(r'^(linux-vdso|ld-linux|ld64|lib(c|m|mvec|dl|pthread|rt|resolv|util|anl|nss_[a-z]+)\.so|lib(glib|gobject|gio|gmodule|gthread)-2\.0\.so)', Path(name).name))
    return name.lower() in WINDOWS_SYSTEM or name.lower().startswith(('api-ms-win-', 'ext-ms-win-'))

WINDOWS_SYSTEM = set('kernel32.dll user32.dll advapi32.dll shell32.dll ole32.dll oleaut32.dll uuid.dll ws2_32.dll bcrypt.dll ntdll.dll msvcrt.dll ucrtbase.dll version.dll setupapi.dll cfgmgr32.dll rpcrt4.dll shlwapi.dll gdi32.dll comdlg32.dll winmm.dll imm32.dll crypt32.dll secur32.dll dnsapi.dll iphlpapi.dll normaliz.dll powrprof.dll propsys.dll dwmapi.dll'.split())

# Everything Windows itself keeps there stays there, except the redistributable C++ runtime.
SYSTEM32 = Path(os.environ.get('SystemRoot', 'C:/Windows'), 'System32').resolve()

def run_paths(file):
    return re.findall(r'path (.*?) \(offset', run('otool', '-arch', 'arm64' if arch == 'arm64' else 'x86_64', '-l', file))

def dependencies(source):
    if system == 'Darwin':
        lines = run('otool', '-arch', 'arm64' if arch == 'arm64' else 'x86_64', '-L', source).splitlines()[1:]
        names = [s.strip().split(' (compatibility')[0] for s in lines]
        # A dylib's first entry is its own install name, unlike a .node bundle.
        ids = run('otool', '-arch', 'arm64' if arch == 'arm64' else 'x86_64', '-D', source).splitlines()[1:]
        if ids and names and names[0] == ids[0].strip():
            names = names[1:]
        rpaths = run_paths(source)
        result = []
        for name in names:
            if system_library(name):
                continue
            candidates = [Path(name)]
            if name.startswith('@loader_path/'):
                candidates = [source.parent / name[len('@loader_path/'):]]
            elif name.startswith('@rpath/'):
                tail = name[len('@rpath/'):]
                candidates = [Path(r.replace('@loader_path', str(source.parent))) / tail for r in rpaths]
                candidates.append(source.parent / tail)
            found = next((p.resolve() for p in candidates if p.exists()), None)
            if not found:
                raise RuntimeError(f'Unresolved dependency {name} in {source}')
            result.append((name, found))
        return result
    if system == 'Linux':
        # Direct edges only: ldd also lists what the system libraries load.
        needed = set(re.findall(r'\(NEEDED\).*?\[(.+?)\]', run('readelf', '-d', source)))
        if not needed:
            return []
        output = run('ldd', source)
        if 'not found' in output:
            raise RuntimeError(f'Unresolved dependencies for {source}:\n{output}')
        return [(m.group(1), Path(m.group(2)).resolve()) for line in output.splitlines()
                if (m := re.match(r'\s*(\S+) => (/\S+)', line)) and m.group(1) in needed and not system_library(m.group(1))]
    output = run('dumpbin', '/dependents', source)
    result = []
    search = [source.parent] + [Path(p) for p in os.environ.get('PATH', '').split(os.pathsep) if p]
    if os.environ.get('VCPKG_ROOT'):
        triplet = os.environ.get('VCPKG_TARGET_TRIPLET', 'x64-windows')
        search.insert(0, Path(os.environ['VCPKG_ROOT']) / 'installed' / triplet / 'bin')
    if os.environ.get('VCPKG_INSTALLED_DIR'):
        search.insert(0, Path(os.environ['VCPKG_INSTALLED_DIR']) / os.environ.get('VCPKG_TARGET_TRIPLET', 'x64-windows') / 'bin')
    for name in re.findall(r'^\s+([\w.+-]+\.dll)\s*$', output, re.M | re.I):
        if system_library(name):
            continue
        found = next((p / name for p in search if (p / name).exists()), None)
        if found and found.resolve().parent == SYSTEM32 and not components.MSVC_RUNTIME.fullmatch(name):
            continue
        if not found:
            raise RuntimeError(f'Unresolved DLL {name} in {source}; provide matching MSVC runtime/vcpkg bin on PATH')
        result.append((name, found.resolve()))
    return result

installed = Path(os.environ['VCPKG_INSTALLED_DIR']) if os.environ.get('VCPKG_INSTALLED_DIR') else None
prefix = Path(os.environ['FOVEA_NATIVE_PREFIX']).resolve() if os.environ.get('FOVEA_NATIVE_PREFIX') else None
used = [*components.npm(stage).values(), components.electron()]

while queue:
    source, dest = queue.pop(0)
    key = str(source.resolve())
    if key in records:
        continue
    if system == 'Darwin':
        run('lipo', '-verify_arch', 'arm64' if arch == 'arm64' else 'x86_64', source)
    elif system == 'Linux':
        machine = run('readelf', '-h', source)
        expected = 'AArch64' if arch == 'arm64' else 'Advanced Micro Devices X86-64'
        if expected not in machine:
            raise RuntimeError(f'Wrong native architecture: {source}')
    elif system == 'Windows':
        if not re.search(r'8664 machine', run('dumpbin', '/headers', source), re.I):
            raise RuntimeError(f'Wrong native architecture (expected x64): {source}')
    edges = dependencies(source)
    records[key] = {'source': key, 'sha256': digest(source), 'bundled': dest.relative_to(stage).as_posix(), 'dependencies': []}
    source_for[dest] = source
    # Addons under the stage are npm packages, already listed, or this project's own core.
    if source == ffmpeg:
        used.append(components.downloaded_ffmpeg(f'{node_platform}-{arch}'))
    elif stage not in source.parents:
        used += components.owners(source.resolve(), installed, prefix)
    # Homebrew's keg contains license files and package receipts. Debian has
    # copyright notices under /usr/share/doc/<binary-package>/copyright, RPM
    # distributions license files under /usr/share/licenses/<package>.
    if '/Cellar/' in key:
        keg = Path(key.split('/Cellar/')[0] + '/Cellar/' + '/'.join(key.split('/Cellar/')[1].split('/')[:2]))
        license_roots.add(keg)
    elif system == 'Linux' and shutil.which('rpm') and not shutil.which('dpkg-query'):
        try:
            license_roots.add(Path('/usr/share/licenses') / run('rpm', '-qf', '--qf', '%{NAME}', source))
        except subprocess.CalledProcessError:
            pass
    elif system == 'Linux':
        try:
            owner = run('dpkg-query', '-S', source).split(': ', 1)[0].split(':')[0]
            license_roots.add(Path('/usr/share/doc') / owner)
        except subprocess.CalledProcessError:
            pass
    for name, dependency in edges:
        target = libdir / dependency.name
        previous = source_for.get(target)
        if previous and previous.resolve() != dependency and digest(previous) != digest(dependency):
            raise RuntimeError(f'Conflicting runtime library basename {dependency.name}: {previous}, {dependency}')
        if not target.exists():
            shutil.copy2(dependency, target)
            target.chmod(target.stat().st_mode | 0o200)
        source_for[target] = dependency
        queue.append((dependency, target))
        records[key]['dependencies'].append({'name': name, 'bundled': target.relative_to(stage).as_posix()})
        if system == 'Darwin':
            relative = os.path.relpath(projected(target), projected(dest).parent)
            subprocess.run(['install_name_tool', '-change', name, '@loader_path/' + relative, str(dest)], check=True, stdout=subprocess.DEVNULL)
        elif system == 'Linux':
            subprocess.run(['patchelf', '--replace-needed', name, target.name, str(dest)], check=True)
    if system == 'Darwin' and (dest.suffix == '.dylib' or dest.suffix == '.node'):
        subprocess.run(['install_name_tool', '-id', '@rpath/' + dest.name, str(dest)], check=True, stdout=subprocess.DEVNULL)
    if system == 'Darwin':
        # Every edge is relative to its own file by now.
        for rpath in run_paths(dest):
            subprocess.run(['install_name_tool', '-delete_rpath', rpath, str(dest)], check=True, stdout=subprocess.DEVNULL)
    if system == 'Linux' and not edges and re.search(r'\((RPATH|RUNPATH)\)', run('readelf', '-d', dest)):
        subprocess.run(['patchelf', '--remove-rpath', str(dest)], check=True)
    if system == 'Linux' and edges:
        relative = os.path.relpath(projected(libdir), projected(dest).parent)
        subprocess.run(['patchelf', '--set-rpath', '$ORIGIN' + ('/' + relative if relative != '.' else ''), str(dest)], check=True)

# Preserve native license notices, original build receipts, and any explicit
# source/runtime data root provided by the reproducible provisioning step.
license_roots.update(Path(p) for p in os.environ.get('FOVEA_NATIVE_NOTICE_DIRS', '').split(os.pathsep) if p)
for source in sorted(license_roots):
    if not source.is_dir():
        continue
    target = resources / 'licenses' / (source.parent.name + '-' + source.name)
    for p in source.rglob('*'):
        if p.is_file() and (re.search(r'license|copying|copyright|notice|authors|install_receipt', p.name, re.I) or source.name == 'licenses'):
            dest = target / p.relative_to(source)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(p, dest)
    for formula in source.glob('.brew/*.rb'):
        target.mkdir(parents=True, exist_ok=True)
        shutil.copy2(formula, target / formula.name)
# Aravis GenICam XML and schemas in supported upstream builds are compiled as
# GLib resources. Copy external runtime trees too if the provider installs any.
if prefix:
    for name in ('aravis-0.8', 'genicam'):
        source = prefix / 'share' / name
        if source.is_dir():
            shutil.copytree(source, resources / 'share' / name, dirs_exist_ok=True)
if system == 'Darwin':
    for dest in source_for:
        subprocess.run(['codesign', '--force', '--sign', '-', str(dest)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
if system == 'Windows':
    # Windows searches the containing addon directory, so mirror the shared DLL
    # closure beside every addon (without modifying any global PATH at runtime).
    for addon in roots:
        for dll in libdir.glob('*.dll'):
            shutil.copy2(dll, addon.parent / dll.name)
manifest = {'platform': node_platform, 'arch': arch, 'libraries': list(records.values()), 'components': list({(c['name'], c['version']): c for c in used}.values()), 'systemLibraries': 'OS ABI libraries only; see native-deps.py allowlist'}
(stage / 'native-manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
print(f'Bundled {len(records)} native binaries; report: {stage / "native-manifest.json"}')
