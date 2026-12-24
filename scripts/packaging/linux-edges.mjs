import { realpathSync } from 'node:fs';
import { sep } from 'node:path';

// The same list as native-deps.py's system_library.
const SYSTEM = /^(linux-vdso|ld-linux|ld64|lib(c|m|mvec|dl|pthread|rt|resolv|util|anl|nss_[a-z]+)\.so|lib(glib|gobject|gio|gmodule|gthread)-2\.0\.so)/;

/** The lines of `ldd` output whose direct (`needed`), non-system library is missing or
 *  outside `folder`. ldd prints an RPATH unresolved, `..` included. */
export function escapedEdges(ldd, needed, folder, realpath = realpathSync) {
    const inside = realpath(folder) + sep;
    return ldd.split('\n').filter(line => {
        if (line.includes('not found')) return true;
        const [, name, file] = line.match(/^\s*(\S+) => (\/\S+)/) ?? [];
        return name && needed.includes(name) && !SYSTEM.test(name) && !realpath(file).startsWith(inside);
    }).map(line => line.trim());
}
