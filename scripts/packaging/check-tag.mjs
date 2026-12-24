// node check-tag.mjs vX.Y.Z: fails unless the tag names app/package.json's version.
// Prints `version=` and `prerelease=` lines for $GITHUB_OUTPUT.
import { readFileSync } from 'node:fs';
const { version } = JSON.parse(readFileSync(new URL('../../app/package.json', import.meta.url), 'utf8'));
const [tag] = process.argv.slice(2);
if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(tag ?? '')) {
    console.error(`Expected a tag like v${version}, got "${tag ?? ''}"`);
    process.exit(1);
}
if (tag !== `v${version}`) {
    console.error(`Tag ${tag} does not match app/package.json version ${version}: set the version, commit, then tag that commit`);
    process.exit(1);
}
console.log(`version=${version}\nprerelease=${version.includes('-')}`);
