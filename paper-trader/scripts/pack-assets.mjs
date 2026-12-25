import { readdir, readFile, writeFile } from 'node:fs/promises';

const assets = {};

async function add(dir, urlFor) {
  for (const name of (await readdir(dir)).sort()) {
    if (!/\.(html|js|css)$/.test(name)) continue;
    assets[urlFor(name)] = await readFile(`${dir}/${name}`, 'utf8');
  }
}

await add('site', (name) => (name === 'index.html' ? '/' : `/${name}`));
await add('engine', (name) => `/engine/${name}`);
assets['/index.html'] = assets['/'];

await writeFile('assets.js', `export const ASSETS = ${JSON.stringify(assets)};\n`);
console.log(`pack-assets: ${Object.keys(assets).length} files`);
