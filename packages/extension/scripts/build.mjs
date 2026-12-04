import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const distDir = path.join(root, 'dist');
fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(path.join(distDir, 'src'), { recursive: true });

for (const file of ['manifest.json', 'style.css']) {
  fs.copyFileSync(path.join(root, file), path.join(distDir, file));
}
for (const file of ['index.js', 'client.js', 'stAdapter.js', 'probe.js']) {
  fs.copyFileSync(path.join(root, 'src', file), path.join(distDir, 'src', file));
}

console.log('[extension] built to', distDir);
