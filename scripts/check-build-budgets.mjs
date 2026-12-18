import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import zlib from 'node:zlib';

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
  'fonts/oswald-latin-400.ttf',
  'fonts/oswald-latin-500.ttf',
];

const REQUIRED_PATTERN_PRECACHE_URLS = [
  { label: 'minified pdf.worker', regex: /^assets\/pdf\.worker\.min-[^/]+\.mjs$/ },
  { label: 'StageReaderV2 lazy chunk', regex: /^assets\/StageReaderV2-[^/]+\.js$/ },
  { label: 'SetlistView lazy chunk', regex: /^assets\/SetlistView-[^/]+\.js$/ },
  { label: 'exportWorker chunk', regex: /^assets\/exportWorker-[^/]+\.js$/ },
  {
    label: 'variable Oswald Latin WOFF2',
    regex: /^assets\/oswald-latin-wght-normal-[^/]+\.woff2$/,
  },
];

const FORBIDDEN_PATTERN_PRECACHE_URLS = [
  { label: 'unminified pdf.worker', regex: /^assets\/pdf\.worker-[^/]+\.mjs$/ },
  { label: 'removed fontkit chunk', regex: /^assets\/fontkit[^/]*\.js$/ },
  { label: 'Tier-2 pdfjs nowasm JS fallback', regex: /^pdfjs-wasm\/[^/]*_nowasm_fallback\.js$/ },
  { label: 'legacy WOFF1 font', regex: /\.woff$/ },
  {
    label: 'Tier-2 MusicXML engine chunk leaked into Tier-1 precache',
    regex: /^assets\/(?:mxl-engine-|opensheetmusicdisplay|verovio)/,
  },
];

const errors = [];

function formatKiB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function formatPct(bytes, budgetBytes) {
  if (!budgetBytes) return '—';
  return `${((bytes / budgetBytes) * 100).toFixed(1)}%`;
}

function gzipSize(buffer) {
  return zlib.gzipSync(buffer).byteLength;
}

function walkDistFiles(dir, prefix = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkDistFiles(full, rel));
    } else if (ent.isFile()) {
      const buf = fs.readFileSync(full);
      out.push({ rel, full, bytes: buf.byteLength, gzipBytes: gzipSize(buf) });
    }
  }
  return out;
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
  let indexJsGzipBytes = 0;
  let indexCssBytes = 0;
  let indexCssGzipBytes = 0;

  if (indexJsFiles.length !== 1) {
    errors.push(
      `Expected exactly 1 dist/assets/index-*.js entry file, found ${indexJsFiles.length}: ${indexJsFiles.join(', ') || '(none)'}`,
    );
  } else {
    const jsPath = path.join(assetsDir, indexJsFiles[0]);
    const jsBuf = fs.readFileSync(jsPath);
    const jsContent = jsBuf.toString('utf8');
    indexJsBytes = jsBuf.byteLength;
    indexJsGzipBytes = gzipSize(jsBuf);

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
    const cssBuf = fs.readFileSync(cssPath);
    indexCssBytes = cssBuf.byteLength;
    indexCssGzipBytes = gzipSize(cssBuf);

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

  const legacyWoffFiles = walkDistFiles(DIST_DIR)
    .filter((file) => /\.woff$/i.test(file.rel))
    .map((file) => file.rel);
  if (legacyWoffFiles.length > 0) {
    errors.push(`Forbidden legacy WOFF1 font(s) found in dist/: ${legacyWoffFiles.join(', ')}`);
  }

  return {
    indexJsBytes,
    indexJsGzipBytes,
    indexCssBytes,
    indexCssGzipBytes,
    pdfLibAssetPaths,
  };
}

function checkSwPrecache(pdfLibAssetPaths = []) {
  const swPath = path.join(DIST_DIR, 'sw.js');
  if (!fs.existsSync(swPath)) {
    errors.push(`Missing Service Worker file: ${swPath}. Run "npm run build" first.`);
    return {
      precacheCount: 0,
      precacheTotalBytes: 0,
      precacheTotalGzipBytes: 0,
      precachedFiles: [],
    };
  }

  const swContent = fs.readFileSync(swPath, 'utf8');
  const match = swContent.match(PRECACHE_MANIFEST_RE);
  if (!match) {
    errors.push('Could not extract Workbox precache manifest JSON array from dist/sw.js.');
    return {
      precacheCount: 0,
      precacheTotalBytes: 0,
      precacheTotalGzipBytes: 0,
      precachedFiles: [],
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(match[0]);
  } catch (err) {
    errors.push(`Failed to parse Workbox precache manifest JSON in dist/sw.js: ${err.message}`);
    return {
      precacheCount: 0,
      precacheTotalBytes: 0,
      precacheTotalGzipBytes: 0,
      precachedFiles: [],
    };
  }

  if (!Array.isArray(manifest) || manifest.length === 0) {
    errors.push('Workbox precache manifest in dist/sw.js is empty.');
    return {
      precacheCount: 0,
      precacheTotalBytes: 0,
      precacheTotalGzipBytes: 0,
      precachedFiles: [],
    };
  }

  const seenUrls = new Set();
  const precachedFiles = [];
  let precacheTotalBytes = 0;
  let precacheTotalGzipBytes = 0;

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
    const buf = fs.readFileSync(diskPath);
    const bytes = buf.byteLength;
    const gzipBytes = gzipSize(buf);
    precacheTotalBytes += bytes;
    precacheTotalGzipBytes += gzipBytes;
    precachedFiles.push({ url, bytes, gzipBytes });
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

  return {
    precacheCount: seenUrls.size,
    precacheTotalBytes,
    precacheTotalGzipBytes,
    precachedFiles,
  };
}

function writeGithubStepSummary({
  indexJsBytes,
  indexJsGzipBytes,
  indexCssBytes,
  indexCssGzipBytes,
  precacheCount,
  precacheTotalBytes,
  precacheTotalGzipBytes,
  precachedFiles,
}) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;

  const allDist = walkDistFiles(DIST_DIR);
  const categories = [
    {
      name: 'Initial Boot (HTML + Entry JS/CSS + Latin WOFF2)',
      match: (r) =>
        r === 'index.html' ||
        /^assets\/index-/.test(r) ||
        /^assets\/oswald-latin-.*\.woff2$/.test(r),
    },
    {
      name: 'Lazy Views, Modals & App Services',
      match: (r) =>
        r.startsWith('assets/') &&
        !/^assets\/(index-|pdf\.worker|pdf-|es-|pako-|exportWorker|opfsWorker|oswald-)/.test(r),
    },
    {
      name: 'PDF & Export Engines / Web Workers',
      match: (r) => /^assets\/(pdf\.worker|pdf-|es-|pako-|exportWorker|opfsWorker)/.test(r),
    },
    {
      name: 'Static Public Assets (WASM, Curated Indexes, Fonts, Icons)',
      match: (r) => !r.startsWith('assets/') && r !== 'index.html',
    },
  ];

  const statusHeading =
    errors.length === 0
      ? '### Bundle & PWA Precache Report — PASS'
      : '### Bundle & PWA Precache Report — FAIL';

  const lines = [statusHeading, ''];

  if (errors.length > 0) {
    lines.push('> [!CAUTION]');
    for (const err of errors) {
      lines.push(`> - ${err}`);
    }
    lines.push('');
  }

  const jsOk = indexJsBytes > 0 && indexJsBytes <= MAX_INDEX_JS_BYTES ? 'PASS' : 'FAIL';
  const cssOk = indexCssBytes > 0 && indexCssBytes <= MAX_INDEX_CSS_BYTES ? 'PASS' : 'FAIL';
  const swOk =
    precacheTotalBytes > 0 && precacheTotalBytes <= MAX_PRECACHE_TOTAL_BYTES && errors.length === 0
      ? 'PASS'
      : errors.some((e) => e.includes('precache') || e.includes('SW'))
        ? 'FAIL'
        : 'PASS';

  lines.push(
    '| Budget Gate | Minified / Raw | Gzipped | Budget Ceiling | Usage | Status |',
    '| :--- | ---: | ---: | ---: | ---: | :---: |',
    `| **Entry JS (\`index-*.js\`)** | \`${formatKiB(indexJsBytes)}\` | \`${formatKiB(indexJsGzipBytes)}\` | \`${formatKiB(MAX_INDEX_JS_BYTES)}\` | \`${formatPct(indexJsBytes, MAX_INDEX_JS_BYTES)}\` | **${jsOk}** |`,
    `| **Entry CSS (\`index-*.css\`)** | \`${formatKiB(indexCssBytes)}\` | \`${formatKiB(indexCssGzipBytes)}\` | \`${formatKiB(MAX_INDEX_CSS_BYTES)}\` | \`${formatPct(indexCssBytes, MAX_INDEX_CSS_BYTES)}\` | **${cssOk}** |`,
    `| **Tier-1 SW Precache (${precacheCount} files)** | \`${formatKiB(precacheTotalBytes)}\` | \`${formatKiB(precacheTotalGzipBytes)}\` | \`${formatKiB(MAX_PRECACHE_TOTAL_BYTES)}\` | \`${formatPct(precacheTotalBytes, MAX_PRECACHE_TOTAL_BYTES)}\` | **${swOk}** |`,
    '',
    '#### Full `dist/` Breakdown by Category',
    '',
    '| Category | Files | Raw / Minified | Gzipped |',
    '| :--- | ---: | ---: | ---: |',
  );

  for (const cat of categories) {
    const matched = allDist.filter((f) => cat.match(f.rel));
    const sumBytes = matched.reduce((a, f) => a + f.bytes, 0);
    const sumGz = matched.reduce((a, f) => a + f.gzipBytes, 0);
    lines.push(
      `| ${cat.name} | ${matched.length} | \`${formatKiB(sumBytes)}\` | \`${formatKiB(sumGz)}\` |`,
    );
  }

  const topPrecached = [...precachedFiles].sort((a, b) => b.bytes - a.bytes).slice(0, 12);
  if (topPrecached.length > 0) {
    lines.push(
      '',
      '<details>',
      `<summary>Top ${topPrecached.length} Largest Tier-1 Precached Assets</summary>`,
      '',
      '| Asset | Minified / Raw | Gzipped |',
      '| :--- | ---: | ---: |',
    );
    for (const item of topPrecached) {
      lines.push(
        `| \`${item.url}\` | \`${formatKiB(item.bytes)}\` | \`${formatKiB(item.gzipBytes)}\` |`,
      );
    }
    lines.push('', '</details>', '');
  }

  fs.appendFileSync(summaryPath, `${lines.join('\n')}\n`, 'utf8');
}

checkSourceImportHygiene();
const { indexJsBytes, indexJsGzipBytes, indexCssBytes, indexCssGzipBytes, pdfLibAssetPaths } =
  checkDistBundles();
const { precacheCount, precacheTotalBytes, precacheTotalGzipBytes, precachedFiles } =
  checkSwPrecache(pdfLibAssetPaths);

writeGithubStepSummary({
  indexJsBytes,
  indexJsGzipBytes,
  indexCssBytes,
  indexCssGzipBytes,
  precacheCount,
  precacheTotalBytes,
  precacheTotalGzipBytes,
  precachedFiles,
});

if (errors.length > 0) {
  console.error('Build budget / hygiene check FAILED:\n');
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `Build budgets OK — index.js: ${formatKiB(indexJsBytes)} (gzip ${formatKiB(indexJsGzipBytes)}) / ${formatKiB(MAX_INDEX_JS_BYTES)}, ` +
    `index.css: ${formatKiB(indexCssBytes)} (gzip ${formatKiB(indexCssGzipBytes)}) / ${formatKiB(MAX_INDEX_CSS_BYTES)}, ` +
    `SW precache: ${precacheCount} files (${formatKiB(precacheTotalBytes)}, gzip ${formatKiB(precacheTotalGzipBytes)} / ${formatKiB(MAX_PRECACHE_TOTAL_BYTES)})`,
);
