// Rasterizes the project logo (frontend/public/logo.svg) into a 128x128 PNG
// at vsc_extension/media/icon.png, which is what the VSIX ships as the
// extension icon. Run via `npm run icon`.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url))); // vsc_extension/
const svgPath = join(root, '..', 'frontend', 'public', 'logo.svg');
const outDir = join(root, 'media');
const outPath = join(outDir, 'icon.png');

let sharp;
try {
  sharp = (await import('sharp')).default;
} catch {
  console.error('sharp is not installed. Run: npm install -D sharp');
  process.exit(1);
}

const svg = readFileSync(svgPath);
const info = await sharp(svg, { density: 300 })
  .resize(128, 128)
  .png()
  .toFile(outPath);
console.log(`Wrote ${outPath} (${info.width}x${info.height})`);