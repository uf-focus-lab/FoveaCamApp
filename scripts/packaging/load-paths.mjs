// Where a bundled binary makes the loader look, read from what lists it.
const SYSTEM = /^\/(usr\/lib|System\/Library)\//;

/** Absolute paths that are not the system's: the libraries, own name and run paths of `otool -l`, or the run paths of `readelf -d`. */
export function foreignPaths(listing, platform) {
    if (platform === 'linux')
        return [...listing.matchAll(/\((?:RPATH|RUNPATH)\).*?\[(.*?)\]/g)].flatMap(m => m[1].split(':')).filter(path => path && !path.startsWith('$ORIGIN'));
    return [...listing.matchAll(/^\s+(?:name|path) (\/.*?) \(offset/gm)].map(m => m[1]).filter(path => !SYSTEM.test(path));
}
