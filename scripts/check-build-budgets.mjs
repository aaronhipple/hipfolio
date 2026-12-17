import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const ROOT_DIR = process.cwd();
const SRC_DIR = path.join(ROOT_DIR, 'src');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

const MAX_INDEX_JS_BYTES = 345 * 1024; // 345 KiB
const MAX_INDEX_CSS_BYTES = 95 * 1024; // 95 KiB
const MAX_PRECACHE_TOTAL_BYTES = 4500 * 1024; // 4,500 KiB

const ZOD_CLASSIC_IMPORT_RE = /\bfrom\s+['"]zod['"]/;
const PRECACHE_MANIFEST_RE = /\[\{"(?:revision|url)":[^\]]+\]/;

const REQUIRED_EXACT_PRECACHE_URLS = [
  'index.html',
  'manifest.webmanifest',
  'favicon.svg',
  'apple-touch-icon.png',
  'pwa-192x192.png',
  'pwa-512x512.png',
  'pwa-maskable-512x512.png',
  'pdfjs-wasm/openjpeg.wasm',
  'pdfjs-wasm/jbig2.wasm',
  'pdfjs-wasm/qcms_bg.wasm',
];

const REQUIRED_PATTERN_PRECACHE_URLS = [
  { label: 'minified pdf.worker', regex: /^assets\/pdf\.worker\.min-[^/]+\.mjs$/ },
  { label: 'StageReaderV2 lazy chunk', regex: /^assets\/StageReaderV2-[^/]+\.js$/ },
  { label: 'SetlistView lazy chunk', regex: /^assets\/SetlistView-[^/]+\.js$/ },
  { label: 'exportWorker chunk', regex: /^assets\/exportWorker-[^/]+\.js$/ },
];

const FORBIDDEN_PATTERN_PRECACHE_URLS = [
  { label: 'unminified pdf.worker', regex: /^assets\/pdf\.worker-[^/]+\.mjs$/ },
  { label: 'Tier-2 runtime-only fontkit chunk', regex: /^assets\/fontkit[^/]*\.js$/ },
];

const errors = [];

function formatKiB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function collectSourceFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
      continue;
    }
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) continue;
    if (entry.name.endsWith('.test.ts') || entry.name.endsWith('.test.tsx')) continue;
    results.push(fullPath);
  }
  return results;
}

function checkSourceImportHygiene() {
  if (!fs.existsSync(SRC_DIR)) {
    errors.push(`Missing source directory: ${SRC_DIR}`);
    return;
  }

  for (const filePath of collectSourceFiles(SRC_DIR)) {
    const content = fs.readFileSync(filePath, 'utf8');
    if (ZOD_CLASSIC_IMPORT_RE.test(content)) {
      const rel = path.relative(ROOT_DIR, filePath);
      errors.push(`Forbidden classic "zod" import in ${rel} — use "zod/mini" instead.`);
    }
  }
}

function checkDistBundles() {
  const assetsDir = path.join(DIST_DIR, 'assets');
  if (!fs.existsSync(assetsDir)) {
    errors.push(`Missing build assets directory: ${assetsDir}. Run "npm run build" first.`);
    return { indexJsBytes: 0, indexCssBytes: 0 };
  }

  const assetFiles = fs.readdirSync(assetsDir);
  const indexJsFiles = assetFiles.filter((name) => /^index-[^/]+\.js$/.test(name));
  const indexCssFiles = assetFiles.filter((name) => /^index-[^/]+\.css$/.test(name));

  let indexJsBytes = 0;
  let indexCssBytes = 0;

  if (indexJsFiles.length !== 1) {
    errors.push(
      `Expected exactly 1 dist/assets/index-*.js entry file, found ${indexJsFiles.length}: ${indexJsFiles.join(', ') || '(none)'}`,
    );
  } else {
    const jsPath = path.join(assetsDir, indexJsFiles[0]);
    const jsContent = fs.readFileSync(jsPath, 'utf8');
    indexJsBytes = fs.statSync(jsPath).size;

    if (indexJsBytes > MAX_INDEX_JS_BYTES) {
      errors.push(
        `Entry JS bundle ${indexJsFiles[0]} is ${formatKiB(indexJsBytes)}, exceeding budget of ${formatKiB(MAX_INDEX_JS_BYTES)}.`,
      );
    }
    if (jsContent.includes('toJSONSchema')) {
      errors.push(
        `Entry JS bundle ${indexJsFiles[0]} contains "toJSONSchema" — classic "zod" leaked into the boot bundle.`,
      );
    }
    if (jsContent.includes('pdfjsVersion')) {
      errors.push(
        `Entry JS bundle ${indexJsFiles[0]} contains "pdfjsVersion" — "pdfjs-dist" leaked into the boot bundle.`,
      );
    }
  }

  if (indexCssFiles.length !== 1) {
    errors.push(
      `Expected exactly 1 dist/assets/index-*.css entry file, found ${indexCssFiles.length}: ${indexCssFiles.join(', ') || '(none)'}`,
    );
  } else {
    const cssPath = path.join(assetsDir, indexCssFiles[0]);
    indexCssBytes = fs.statSync(cssPath).size;

    if (indexCssBytes > MAX_INDEX_CSS_BYTES) {
      errors.push(
        `Entry CSS bundle ${indexCssFiles[0]} is ${formatKiB(indexCssBytes)}, exceeding budget of ${formatKiB(MAX_INDEX_CSS_BYTES)}.`,
      );
    }
  }

  const largePdfLibChunks = [];
  const pdfLibAssetPaths = [];
  for (const file of assetFiles) {
    if (!file.endsWith('.js')) continue;
    const fullPath = path.join(assetsDir, file);
    const size = fs.statSync(fullPath).size;
    if (size > 300 * 1024) {
      const content = fs.readFileSync(fullPath, 'utf8');
      if (content.includes('PDFDocument') && content.includes('pdf-lib')) {
        largePdfLibChunks.push(`${file} (${formatKiB(size)})`);
        pdfLibAssetPaths.push(`assets/${file}`);
      }
    }
  }
  if (largePdfLibChunks.length > 1) {
    errors.push(
      `Expected at most 1 JS chunk > 300 KiB containing PDFDocument (pdf-lib), found ${largePdfLibChunks.length}: ${largePdfLibChunks.join(', ')}`,
    );
  }

  return { indexJsBytes, indexCssBytes, pdfLibAssetPaths };
}

function checkSwPrecache(pdfLibAssetPaths = []) {
  const swPath = path.join(DIST_DIR, 'sw.js');
  if (!fs.existsSync(swPath)) {
    errors.push(`Missing Service Worker file: ${swPath}. Run "npm run build" first.`);
    return { precacheCount: 0, precacheTotalBytes: 0 };
  }

  const swContent = fs.readFileSync(swPath, 'utf8');
  const match = swContent.match(PRECACHE_MANIFEST_RE);
  if (!match) {
    errors.push('Could not extract Workbox precache manifest JSON array from dist/sw.js.');
    return { precacheCount: 0, precacheTotalBytes: 0 };
  }

  let manifest;
  try {
    manifest = JSON.parse(match[0]);
  } catch (err) {
    errors.push(`Failed to parse Workbox precache manifest JSON in dist/sw.js: ${err.message}`);
    return { precacheCount: 0, precacheTotalBytes: 0 };
  }

  if (!Array.isArray(manifest) || manifest.length === 0) {
    errors.push('Workbox precache manifest in dist/sw.js is empty.');
    return { precacheCount: 0, precacheTotalBytes: 0 };
  }

  const seenUrls = new Set();
  let precacheTotalBytes = 0;

  for (const entry of manifest) {
    const url = typeof entry?.url === 'string' ? entry.url : '';
    if (!url) {
      errors.push(`Invalid precache manifest entry without url: ${JSON.stringify(entry)}`);
      continue;
    }

    if (seenUrls.has(url)) {
      errors.push(`Duplicate URL in Workbox precache manifest: ${url}`);
      continue;
    }
    seenUrls.add(url);

    const diskPath = path.join(DIST_DIR, url.replace(/^\/+/, ''));
    if (!fs.existsSync(diskPath)) {
      errors.push(`Precache entry "${url}" is missing on disk at ${diskPath}`);
      continue;
    }
    precacheTotalBytes += fs.statSync(diskPath).size;
  }

  if (precacheTotalBytes > MAX_PRECACHE_TOTAL_BYTES) {
    errors.push(
      `Total Tier-1 SW precache size is ${formatKiB(precacheTotalBytes)}, exceeding budget of ${formatKiB(MAX_PRECACHE_TOTAL_BYTES)}.`,
    );
  }

  const urls = Array.from(seenUrls);

  for (const requiredUrl of REQUIRED_EXACT_PRECACHE_URLS) {
    if (!seenUrls.has(requiredUrl)) {
      errors.push(`Missing critical asset in SW precache manifest: ${requiredUrl}`);
    }
  }

  for (const { label, regex } of REQUIRED_PATTERN_PRECACHE_URLS) {
    if (!urls.some((url) => regex.test(url))) {
      errors.push(`Missing critical ${label} (${regex}) in SW precache manifest.`);
    }
  }

  for (const { label, regex } of FORBIDDEN_PATTERN_PRECACHE_URLS) {
    const forbidden = urls.filter((url) => regex.test(url));
    if (forbidden.length > 0) {
      errors.push(`Forbidden ${label} found in SW precache manifest: ${forbidden.join(', ')}`);
    }
  }

  for (const pdfLibUrl of pdfLibAssetPaths) {
    if (!seenUrls.has(pdfLibUrl)) {
      errors.push(
        `Missing consolidated pdf-lib worker chunk in SW precache manifest: ${pdfLibUrl}`,
      );
    }
  }

  return { precacheCount: seenUrls.size, precacheTotalBytes };
}

checkSourceImportHygiene();
const { indexJsBytes, indexCssBytes, pdfLibAssetPaths } = checkDistBundles();
const { precacheCount, precacheTotalBytes } = checkSwPrecache(pdfLibAssetPaths);

if (errors.length > 0) {
  console.error('Build budget / hygiene check FAILED:\n');
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `Build budgets OK — index.js: ${formatKiB(indexJsBytes)} / ${formatKiB(MAX_INDEX_JS_BYTES)}, ` +
    `index.css: ${formatKiB(indexCssBytes)} / ${formatKiB(MAX_INDEX_CSS_BYTES)}, ` +
    `SW precache: ${precacheCount} files (${formatKiB(precacheTotalBytes)} / ${formatKiB(MAX_PRECACHE_TOTAL_BYTES)})`,
);
