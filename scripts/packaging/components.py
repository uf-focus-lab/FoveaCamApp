"""Which third-party component a bundled library comes from: name, version, licence and
the exact source. `sources` stays empty when the provider records none; the release's
SOURCES.txt then lists the component as unresolved. docs/spec/arch/releasing.md#sources
"""
import json
from pathlib import Path
import re
import shutil
import subprocess

HERE = Path(__file__).resolve().parent
MSVC_RUNTIME = re.compile(r'(vcruntime|msvcp|concrt|vcomp|vccorlib)\d+\w*\.dll', re.I)
# OpenCV modules built from the separate opencv_contrib archive.
CONTRIB = re.compile(r'^libopencv_(aruco|tracking|ximgproc)\b')


def component(name, version, license, sources=(), recipe=None):
    return {'name': name, 'version': version, 'license': license, 'sources': list(sources), 'recipe': recipe}


def source(url, checksum=None):
    return {'url': url, 'checksum': checksum}


def spdx_sources(packages):
    """Source archives and patches an SPDX document names, with their checksums."""
    found = []
    for package in packages:
        url = package.get('downloadLocation', '')
        if '://' not in url:
            continue
        sums = [f"{c['algorithm'].lower()}:{c['checksumValue']}" for c in package.get('checksums', []) if c.get('checksumValue')]
        found.append(source(url, sums[0] if sums else None))
    return found


def homebrew(keg):
    name, version = keg.parent.name, keg.name
    document, formula = keg / 'sbom.spdx.json', keg / '.brew' / f'{name}.rb'
    recipe = f'licenses/{name}-{version}/{name}.rb' if formula.is_file() else None
    if not document.is_file():
        return component(name, version, None, recipe=recipe)
    packages = [p for p in json.loads(document.read_text())['packages'] if re.match(r'SPDXRef-(Archive|Patch)-', p['SPDXID'])]
    sources = spdx_sources(packages)
    revision = formula.is_file() and re.search(r'^\s+revision: "([0-9a-f]{40})"', formula.read_text(), re.M)
    if revision and sources and not sources[0]['checksum']:
        sources[0]['checksum'] = 'git:' + revision.group(1)
    return component(name, version, packages[0].get('licenseConcluded') if packages else None, sources, recipe)


def pinned(file, prefix):
    """Built by build-deps.py from its checksummed archives."""
    packages = json.loads((prefix / 'sources/provenance.json').read_text())['packages']
    names = ['aravis'] if file.name.startswith('libaravis') else ['opencv'] + ['opencv_contrib'] * bool(CONTRIB.match(file.name))
    return [component(name, version, license, [source(url, 'sha256:' + sha)], 'scripts/packaging/build-deps.py')
            for key, (url, sha, license) in packages.items()
            for name, version in [key.rsplit('-', 1)] if name in names]


def rpm(file):
    fields = '%{NAME}\n%{VERSION}-%{RELEASE}\n%{LICENSE}\n%{SOURCERPM}'
    name, version, license, archive = subprocess.check_output(['rpm', '-qf', '--qf', fields, str(file)], text=True).split('\n')
    release = dict(re.findall(r'^(\w+)="?([^"\n]*)"?$', Path('/etc/os-release').read_text(), re.M))
    sources = []
    if release.get('ID') == 'almalinux':
        major = release['VERSION_ID'].split('.')[0]
        sources = [source(f'https://repo.almalinux.org/vault/{major}/BaseOS/Source/Packages/{archive}')]
    return component(name, version, license, sources)


def dpkg(file):
    owner = subprocess.check_output(['dpkg-query', '-S', str(file)], text=True).split(': ', 1)[0].split(',')[0]
    return component(owner.split(':')[0], subprocess.check_output(['dpkg-query', '-W', '-f', '${Version}', owner], text=True), None)


def vcpkg(file, installed):
    """The port whose file list names this DLL."""
    baseline = json.loads((HERE / 'windows/vcpkg.json').read_text())['builtin-baseline']
    for listing in sorted((installed / 'vcpkg/info').glob('*.list')):
        entry = next((line for line in listing.read_text().splitlines() if line.lower().endswith('/bin/' + file.name.lower())), None)
        if not entry:
            continue
        port, version = listing.name.split('_')[:2]
        document = installed / entry.split('/')[0] / 'share' / port / 'vcpkg.spdx.json'
        packages = json.loads(document.read_text())['packages'] if document.is_file() else []
        license = next((p.get('licenseConcluded') for p in packages if p['SPDXID'] == 'SPDXRef-port'), None)
        return component(port, version, license, spdx_sources(p for p in packages if 'resource' in p['SPDXID']),
                         f'https://github.com/microsoft/vcpkg/tree/{baseline}/ports/{port}')
    return None


def npm(stage):
    lock = json.loads((stage / 'package-lock.json').read_text())['packages']
    return {path: component(path.rsplit('node_modules/', 1)[1], entry['version'], entry.get('license'),
                            [source(entry['resolved'], entry.get('integrity'))] if entry.get('resolved') else [])
            for path, entry in lock.items() if path}


def downloaded_ffmpeg(target):
    build = json.loads((HERE / 'ffmpeg-assets.json').read_text())
    asset = next(a for a in build['assets'] if a['target'] == target)
    record = component('FFmpeg', build['version'], build['license'], [source(build['source'], 'git:' + build['commit'])], build['recipe'])
    return {**record, 'binary': {'url': asset['url'], 'checksum': 'sha256:' + asset['sha256']}}


def electron():
    version = json.loads((HERE.parents[1] / 'node_modules/electron/package.json').read_text())['version']
    return component('Electron', version, 'MIT, and the terms in LICENSES.chromium.html',
                     [source(f'https://github.com/electron/electron/tree/v{version}')])


def owners(file, installed=None, prefix=None):
    """Every component `file`, a provider's library, was built from."""
    if '/Cellar/' in file.as_posix():
        return [homebrew(next(p for p in file.parents if p.parent.parent.name == 'Cellar'))]
    if prefix and prefix in file.parents:
        return pinned(file, prefix)
    if MSVC_RUNTIME.fullmatch(file.name):
        return [component('Microsoft Visual C++ runtime', None, 'Microsoft redistributable; no source is published')]
    if installed and (found := vcpkg(file, installed)):
        return [found]
    try:
        if shutil.which('dpkg-query'):
            return [dpkg(file)]
        if shutil.which('rpm'):
            return [rpm(file)]
    except subprocess.CalledProcessError:
        pass
    return [component(file.name, None, None)]
