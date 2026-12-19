// Builds a release folder with the three files Obsidian and BRAT install from a
// GitHub release: main.js, manifest.json and styles.css. Run `npm run package`
// after `npm run build`. It never touches git.
import { copyFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
if (manifest.version !== pkg.version) {
    console.error(`manifest.json (${manifest.version}) and package.json (${pkg.version}) disagree. Run npm version first.`);
    process.exit(1);
}
if (!existsSync('main.js')) {
    console.error('main.js is missing. Run npm run build first.');
    process.exit(1);
}

const out = join('release', manifest.version);
mkdirSync(out, { recursive: true });
for (const file of ['main.js', 'manifest.json', 'styles.css']) {
    copyFileSync(file, join(out, file));
}
console.log(`Release files for ${manifest.id} ${manifest.version} are in ${out}/`);
