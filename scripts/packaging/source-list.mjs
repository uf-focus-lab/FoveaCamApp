/** SOURCES.txt: every third-party component of every bundle, with its source. `manifests`
 *  is target → native manifest; `archives` is checksum → attached file name. */
export function sourceList(version, manifests, archives) {
    const merged = new Map();
    for (const [target, { components }] of Object.entries(manifests))
        for (const item of components) {
            // The same version may come from different sources on different targets.
            const key = JSON.stringify([item.name, item.version, item.sources, item.recipe]);
            const entry = merged.get(key) ?? { ...item, targets: [], binaries: [] };
            entry.targets.push(target);
            if (item.binary) entry.binaries.push(item.binary);
            merged.set(key, entry);
        }
    const list = [...merged.values()].sort((a, b) => a.name.localeCompare(b.name, 'en') || a.targets[0].localeCompare(b.targets[0], 'en'));
    const block = item => [
        `${item.name} ${item.version ?? ''}`.trimEnd() + ` (${item.targets.join(', ')})`,
        `  Licence: ${item.license ?? 'see the notices archive'}`,
        ...item.sources.flatMap(({ url, checksum }) => [
            `  Source: ${url}`,
            ...(checksum ? [`    ${checksum}`] : []),
            ...(archives.has(checksum) ? [`    attached: ${archives.get(checksum)}`] : []),
        ]),
        ...(item.recipe ? [`  Build recipe: ${item.recipe}`] : []),
        ...item.binaries.flatMap(({ url, checksum }) => [`  Binary: ${url}`, `    ${checksum}`]),
    ].join('\n');
    const unresolved = list.filter(item => !item.sources.length);
    const text = [
        `Source code of the third-party components in FoveaCam Duo ${version}`,
        'A recipe under licenses/ is in the third-party-notices archive, in the folder of its\ntarget; one under scripts/ is in the FoveaCam Duo repository at this release\'s tag.',
        ...list.filter(item => item.sources.length).map(block),
        ...(unresolved.length ? ['No source recorded:', ...unresolved.map(block)] : []),
    ].join('\n\n') + '\n';
    return { text, unresolved: unresolved.map(item => item.name) };
}
