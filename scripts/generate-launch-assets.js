#!/usr/bin/env node
/**
 * Generates the launch-screen marks from the existing Bounty crosshair.
 *
 *   node scripts/generate-launch-assets.js          write the PNGs
 *   node scripts/generate-launch-assets.js --check  fail if they are stale
 *
 * Source: assets/images/bounty-icon.png (the white crosshair the old splash
 * and the notification icon use). Nothing is redrawn: the mark's own alpha
 * channel is cropped to its bounds, resampled to the launch size and filled
 * with one colour per scheme.
 *
 * Outputs (one file each, used by BOTH the native splash in app.json and the
 * in-app launch screen in components/launch/launch-screen.tsx, so the two are
 * the same pixels):
 *   assets/images/splash-mark.png       light scheme: white on brand green
 *   assets/images/splash-mark-dark.png  dark scheme:  green on graphite
 *
 * Size: LAUNCH_MARK_SIZE (lib/launch/launch-palette.ts) at 4x, the densest
 * Android bucket (xxxhdpi), so no platform has to upscale it.
 */
const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = path.join(ROOT, 'assets/images/bounty-icon.png');

// Keep in sync with lib/launch/launch-palette.ts (a contract test checks it).
const MARK_SIZE_PT = 104;
const OUTPUT_PX = MARK_SIZE_PT * 4;
const OUTPUTS = [
  { file: 'assets/images/splash-mark.png', color: '#FFFFFF' },
  { file: 'assets/images/splash-mark-dark.png', color: '#1FAE49' },
];

function hexToRgb(hex) {
  const v = hex.replace('#', '');
  return [0, 2, 4].map(i => parseInt(v.slice(i, i + 2), 16));
}

function readAlpha(png) {
  const { width, height, data } = png;
  const alpha = new Float64Array(width * height);
  for (let i = 0; i < width * height; i++) alpha[i] = data[i * 4 + 3];
  return { width, height, alpha };
}

function alphaBounds({ width, height, alpha }) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (alpha[y * width + x] > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) throw new Error('source mark has no opaque pixels');
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function crop({ width, alpha }, b) {
  const out = new Float64Array(b.w * b.h);
  for (let y = 0; y < b.h; y++) {
    for (let x = 0; x < b.w; x++) out[y * b.w + x] = alpha[(b.y + y) * width + (b.x + x)];
  }
  return { width: b.w, height: b.h, alpha: out };
}

// Separable Lanczos-3 resample of a single channel.
function lanczos(x) {
  if (x === 0) return 1;
  if (x <= -3 || x >= 3) return 0;
  const px = Math.PI * x;
  return (3 * Math.sin(px) * Math.sin(px / 3)) / (px * px);
}

function resample1d(src, srcLen, dstLen, stride, count, get, set) {
  const scale = srcLen / dstLen;
  const support = 3 * Math.max(1, scale);
  const filterScale = Math.max(1, scale);
  for (let i = 0; i < dstLen; i++) {
    const center = (i + 0.5) * scale - 0.5;
    const start = Math.max(0, Math.floor(center - support));
    const end = Math.min(srcLen - 1, Math.ceil(center + support));
    const weights = [];
    let total = 0;
    for (let j = start; j <= end; j++) {
      const w = lanczos((j - center) / filterScale);
      weights.push(w);
      total += w;
    }
    for (let k = 0; k < count; k++) {
      let acc = 0;
      for (let j = start; j <= end; j++) acc += get(src, j, k) * weights[j - start];
      set(i, k, acc / total);
    }
  }
}

function resize({ width, height, alpha }, size) {
  // Horizontal pass: width -> size, per row.
  const tmp = new Float64Array(size * height);
  resample1d(
    alpha,
    width,
    size,
    1,
    height,
    (src, j, row) => src[row * width + j],
    (i, row, v) => {
      tmp[row * size + i] = v;
    }
  );
  // Vertical pass: height -> size, per column.
  const out = new Float64Array(size * size);
  resample1d(
    tmp,
    height,
    size,
    size,
    size,
    (src, j, col) => src[j * size + col],
    (i, col, v) => {
      out[i * size + col] = v;
    }
  );
  return out;
}

function render(alpha, size, color) {
  const [r, g, b] = hexToRgb(color);
  const png = new PNG({ width: size, height: size, colorType: 6 });
  for (let i = 0; i < size * size; i++) {
    const a = Math.max(0, Math.min(255, Math.round(alpha[i])));
    png.data[i * 4] = r;
    png.data[i * 4 + 1] = g;
    png.data[i * 4 + 2] = b;
    png.data[i * 4 + 3] = a;
  }
  return PNG.sync.write(png, { colorType: 6 });
}

function build() {
  const source = readAlpha(PNG.sync.read(fs.readFileSync(SOURCE)));
  const bounds = alphaBounds(source);
  if (bounds.w !== bounds.h) {
    throw new Error(`expected a square mark, got ${bounds.w}x${bounds.h}`);
  }
  const alpha = resize(crop(source, bounds), OUTPUT_PX);
  return OUTPUTS.map(({ file, color }) => ({ file, buffer: render(alpha, OUTPUT_PX, color) }));
}

function main() {
  const check = process.argv.includes('--check');
  const outputs = build();
  let stale = 0;
  for (const { file, buffer } of outputs) {
    const target = path.join(ROOT, file);
    if (check) {
      const current = fs.existsSync(target) ? fs.readFileSync(target) : null;
      if (!current || !current.equals(buffer)) {
        stale++;
        console.error(`stale: ${file} (run node scripts/generate-launch-assets.js)`);
      }
    } else {
      fs.writeFileSync(target, buffer);
      console.log(`wrote ${file} (${OUTPUT_PX}x${OUTPUT_PX})`);
    }
  }
  if (stale) process.exit(1);
}

if (require.main === module) main();

module.exports = { build, MARK_SIZE_PT, OUTPUT_PX, OUTPUTS };
