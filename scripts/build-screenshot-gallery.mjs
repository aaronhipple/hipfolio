import fs from 'node:fs';
import path from 'node:path';

const rootDir = path.resolve('test-results/screenshots');
const beforeRootDir = path.resolve('test-results/screenshots-before');
if (!fs.existsSync(rootDir)) {
  console.error('No screenshots directory found at', rootDir);
  process.exit(1);
}

const hasBefore = fs.existsSync(beforeRootDir);

const GROUP_LABELS = {
  '00': '00 · Empty State & Onboarding',
  '01': '01 · Library Views & Filters',
  '02': '02 · Library Bulk-Edit Workflow',
  '03': '03 · Library Management Modals',
  '04': '04 · Setlist Views & Modals',
  '05': '05 · Stage Reader, Docks & Popovers',
  '06': '06 · Transfer & Settings',
};

const VIEWPORT_ORDER = ['ipad-landscape', 'ipad-portrait', 'desktop-chromium', 'mobile-portrait'];

const viewports = fs
  .readdirSync(rootDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort((a, b) => {
    const ia = VIEWPORT_ORDER.indexOf(a);
    const ib = VIEWPORT_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

const sections = viewports.map((vp) => {
  const darkDir = path.join(rootDir, vp, 'dark');
  const lightDir = path.join(rootDir, vp, 'light');
  const diagFile = path.join(rootDir, vp, 'diagnostics.json');
  const beforeDiagFile = path.join(beforeRootDir, vp, 'diagnostics.json');

  const darkFiles = fs.existsSync(darkDir)
    ? fs.readdirSync(darkDir).filter((f) => f.endsWith('.png'))
    : [];
  const lightFiles = fs.existsSync(lightDir)
    ? fs.readdirSync(lightDir).filter((f) => f.endsWith('.png'))
    : [];
  const allNames = Array.from(new Set([...darkFiles, ...lightFiles])).sort();
  const diag = fs.existsSync(diagFile) ? JSON.parse(fs.readFileSync(diagFile, 'utf8')) : null;
  const beforeDiag =
    hasBefore && fs.existsSync(beforeDiagFile)
      ? JSON.parse(fs.readFileSync(beforeDiagFile, 'utf8'))
      : null;

  const grouped = new Map();
  for (const name of allNames) {
    const prefix = name.slice(0, 2);
    const label = GROUP_LABELS[prefix] || 'Other';
    if (!grouped.has(label)) grouped.set(label, []);
    grouped.get(label).push(name);
  }
  return {
    viewport: vp,
    totalScreens: allNames.length,
    groups: Array.from(grouped.entries()).map(([label, screens]) => ({ label, screens })),
    diag,
    beforeDiag,
  };
});

function formatMetricDelta(beforeVal, afterVal, unit = '') {
  if (beforeVal === undefined || beforeVal === null || beforeVal === afterVal) {
    return `${afterVal}${unit}`;
  }
  return `${beforeVal}${unit} → ${afterVal}${unit}`;
}

const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>HipFolio Visual QA — Interaction State Matrix</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #101216;
      color: #f0eee9;
      padding: 0 24px 72px;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 10;
      background: rgba(16, 18, 22, 0.94);
      backdrop-filter: blur(10px);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 0;
      margin-bottom: 20px;
      border-bottom: 1px solid #262a33;
    }
    .header-left { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
    h1 { margin: 0; font-size: 17px; font-weight: 600; letter-spacing: -0.01em; }
    .controls-right { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .tabs, .mode-group { display: flex; gap: 4px; flex-wrap: wrap; }
    .mode-group {
      background: #171a21;
      padding: 3px;
      border-radius: 8px;
      border: 1px solid #2b303c;
    }
    .tab, .mode-btn {
      background: #1c1f26;
      color: #c5c9d3;
      border: 1px solid #2f3542;
      border-radius: 6px;
      padding: 6px 11px;
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
    }
    .mode-btn { border: none; background: transparent; padding: 5px 10px; }
    .tab.active {
      background: #4c8dff;
      color: #fff;
      border-color: #4c8dff;
    }
    .mode-btn.active {
      background: #2d3444;
      color: #fff;
    }
    .mode-btn[data-mode="before"].active {
      background: #b45309;
      color: #fff;
    }
    .kbd-hint {
      font-size: 11px;
      color: #878e9d;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .viewport-panel { display: none; }
    .viewport-panel.active { display: block; }
    .diag-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      padding: 10px 14px;
      margin-bottom: 16px;
      background: #171a20;
      border: 1px solid #282d37;
      border-radius: 8px;
      font-size: 12px;
      color: #b7bcc8;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .diag-pill {
      padding: 3px 8px;
      border-radius: 5px;
      background: #222630;
    }
    .diag-ok {
      background: rgba(34, 197, 94, 0.14);
      color: #4ade80;
      border: 1px solid rgba(34, 197, 94, 0.28);
    }
    .diag-warn {
      background: rgba(240, 168, 48, 0.16);
      color: #f5b94c;
      border: 1px solid rgba(240, 168, 48, 0.32);
    }
    .group-nav {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 24px;
    }
    .group-link {
      color: #98a0b0;
      text-decoration: none;
      font-size: 12px;
      padding: 5px 10px;
      border-radius: 6px;
      background: #181b21;
      border: 1px solid #262a33;
    }
    .group-link:hover { color: #fff; border-color: #4c8dff; }
    .group-section { margin-bottom: 40px; }
    .group-heading {
      font-size: 15px;
      font-weight: 600;
      color: #e6e4df;
      margin: 0 0 16px;
      padding-bottom: 8px;
      border-bottom: 1px solid #232730;
    }
    .screen-row { margin-bottom: 28px; }
    .screen-title {
      font-size: 13px;
      font-weight: 600;
      color: #9ba1ae;
      margin: 0 0 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .pair {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
    }
    @media (max-width: 820px) {
      .pair { grid-template-columns: 1fr; }
    }
    figure {
      margin: 0;
      background: #181b20;
      border: 1px solid #272b34;
      border-radius: 10px;
      overflow: hidden;
    }
    figure.before-card { display: none; border-color: rgba(240, 168, 48, 0.45); }
    body[data-compare="before"] figure.after-card { display: none; }
    body[data-compare="before"] figure.before-card { display: block; }
    body[data-compare="4up"] figure.before-card { display: block; }
    figcaption {
      padding: 7px 12px;
      font-size: 12px;
      color: #9aa0ad;
      border-bottom: 1px solid #272b34;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .badge-before {
      color: #fbbf24;
      font-weight: 600;
    }
    .badge-after {
      color: #60a5fa;
      font-weight: 600;
    }
    img {
      display: block;
      width: 100%;
      height: auto;
      cursor: zoom-in;
    }
    dialog {
      max-width: 96vw;
      max-height: 96vh;
      padding: 0;
      border: 1px solid #343944;
      border-radius: 10px;
      background: #0c0d0f;
      color: #f0eee9;
    }
    dialog::backdrop { background: rgba(0, 0, 0, 0.84); }
    .lightbox-bar {
      padding: 8px 14px;
      font-size: 12px;
      background: #161920;
      border-bottom: 1px solid #282d38;
      display: flex;
      justify-content: space-between;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    dialog img { max-width: 95vw; max-height: 90vh; width: auto; height: auto; cursor: zoom-out; }
  </style>
</head>
<body data-compare="after">
  <header>
    <div class="header-left">
      <h1>HipFolio Visual QA</h1>
      ${
        hasBefore
          ? `<div class="mode-group" role="group" aria-label="Before / After Comparison">
          <button class="mode-btn active" data-mode="after">After (Current)</button>
          <button class="mode-btn" data-mode="before">Before (Baseline)</button>
          <button class="mode-btn" data-mode="4up">4-Up Compare</button>
        </div>
        <span class="kbd-hint">Press [B] to flip Before/After</span>`
          : `<span class="kbd-hint">Run "npm run qa:screenshots:baseline" to freeze a Before snapshot</span>`
      }
    </div>
    <div class="controls-right">
      <div class="tabs">
        ${sections
          .map(
            (s, idx) =>
              `<button class="tab${idx === 0 ? ' active' : ''}" data-vp="${s.viewport}">${s.viewport} (${s.totalScreens})</button>`,
          )
          .join('')}
      </div>
    </div>
  </header>

  ${sections
    .map(
      (s, idx) => `
  <section class="viewport-panel${idx === 0 ? ' active' : ''}" data-vp="${s.viewport}">
    ${
      s.diag
        ? `<div class="diag-bar">
      <span class="diag-pill ${s.diag.bulkSelectionRowShiftPx !== 0 ? 'diag-warn' : 'diag-ok'}">Bulk-Select Row Shift: ${formatMetricDelta(s.beforeDiag?.bulkSelectionRowShiftPx, s.diag.bulkSelectionRowShiftPx, 'px')}</span>
      <span class="diag-pill ${s.diag.undersizedControls.length > 0 ? 'diag-warn' : 'diag-ok'}">Undersized Controls: ${formatMetricDelta(s.beforeDiag?.undersizedControls?.length, s.diag.undersizedControls.length)}</span>
      <span class="diag-pill ${s.diag.overflowingControls.length > 0 ? 'diag-warn' : 'diag-ok'}">Overflowing Controls: ${formatMetricDelta(s.beforeDiag?.overflowingControls?.length, s.diag.overflowingControls.length)}</span>
    </div>`
        : ''
    }
    <nav class="group-nav">
      ${s.groups
        .map(
          (g, gIdx) =>
            `<a class="group-link" href="#${s.viewport}-g${gIdx}">${g.label} (${g.screens.length})</a>`,
        )
        .join('')}
    </nav>
    ${s.groups
      .map(
        (g, gIdx) => `
    <div class="group-section" id="${s.viewport}-g${gIdx}">
      <h2 class="group-heading">${g.label}</h2>
      ${g.screens
        .map(
          (screen) => `
      <div class="screen-row">
        <h3 class="screen-title">${screen.replace(/\.png$/, '')}</h3>
        <div class="pair">
          ${
            hasBefore
              ? `<figure class="before-card">
            <figcaption><span>Stage Dark · <span class="badge-before">BEFORE</span></span><span>${s.viewport}</span></figcaption>
            <img src="../screenshots-before/${s.viewport}/dark/${screen}" data-after="./${s.viewport}/dark/${screen}" data-before="../screenshots-before/${s.viewport}/dark/${screen}" data-label="${s.viewport} · dark · ${screen}" alt="${s.viewport} dark before ${screen}" loading="lazy" />
          </figure>`
              : ''
          }
          <figure class="after-card">
            <figcaption><span>Stage Dark${hasBefore ? ' · <span class="badge-after">AFTER</span>' : ''}</span><span>${s.viewport}</span></figcaption>
            <img src="./${s.viewport}/dark/${screen}" data-after="./${s.viewport}/dark/${screen}" data-before="../screenshots-before/${s.viewport}/dark/${screen}" data-label="${s.viewport} · dark · ${screen}" alt="${s.viewport} dark ${screen}" loading="lazy" />
          </figure>
          ${
            hasBefore
              ? `<figure class="before-card">
            <figcaption><span>Daylight · <span class="badge-before">BEFORE</span></span><span>${s.viewport}</span></figcaption>
            <img src="../screenshots-before/${s.viewport}/light/${screen}" data-after="./${s.viewport}/light/${screen}" data-before="../screenshots-before/${s.viewport}/light/${screen}" data-label="${s.viewport} · light · ${screen}" alt="${s.viewport} light before ${screen}" loading="lazy" />
          </figure>`
              : ''
          }
          <figure class="after-card">
            <figcaption><span>Daylight${hasBefore ? ' · <span class="badge-after">AFTER</span>' : ''}</span><span>${s.viewport}</span></figcaption>
            <img src="./${s.viewport}/light/${screen}" data-after="./${s.viewport}/light/${screen}" data-before="../screenshots-before/${s.viewport}/light/${screen}" data-label="${s.viewport} · light · ${screen}" alt="${s.viewport} light ${screen}" loading="lazy" />
          </figure>
        </div>
      </div>`,
        )
        .join('')}
    </div>`,
      )
      .join('')}
  </section>`,
    )
    .join('')}

  <dialog id="lightbox">
    <div class="lightbox-bar">
      <span id="lightbox-title"></span>
      <span id="lightbox-state"></span>
    </div>
    <img alt="Zoomed screenshot" />
  </dialog>
  <script>
    const hasBefore = ${JSON.stringify(hasBefore)};
    const tabs = document.querySelectorAll('.tab');
    const panels = document.querySelectorAll('.viewport-panel');
    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const vp = tab.dataset.vp;
        tabs.forEach((t) => t.classList.toggle('active', t.dataset.vp === vp));
        panels.forEach((p) => p.classList.toggle('active', p.dataset.vp === vp));
      });
    });

    const modeBtns = document.querySelectorAll('.mode-btn');
    let currentMode = 'after';
    function setCompareMode(mode) {
      currentMode = mode;
      document.body.dataset.compare = mode;
      modeBtns.forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    }
    modeBtns.forEach((btn) => {
      btn.addEventListener('click', () => setCompareMode(btn.dataset.mode));
    });

    const dialog = document.getElementById('lightbox');
    const dialogImg = dialog.querySelector('img');
    const dialogTitle = document.getElementById('lightbox-title');
    const dialogState = document.getElementById('lightbox-state');
    let activeImgMeta = null;
    let lightboxShowingBefore = false;

    function syncLightbox() {
      if (!activeImgMeta) return;
      dialogImg.src = lightboxShowingBefore ? activeImgMeta.before : activeImgMeta.after;
      dialogTitle.textContent = activeImgMeta.label;
      dialogState.textContent = hasBefore
        ? (lightboxShowingBefore ? 'BEFORE (press B to flip)' : 'AFTER (press B to flip)')
        : '';
    }

    document.querySelectorAll('figure img').forEach((img) => {
      img.addEventListener('click', () => {
        activeImgMeta = {
          after: img.dataset.after,
          before: img.dataset.before,
          label: img.dataset.label || img.alt,
        };
        lightboxShowingBefore = img.closest('figure').classList.contains('before-card');
        syncLightbox();
        dialog.showModal();
      });
    });
    dialog.addEventListener('click', () => dialog.close());

    window.addEventListener('keydown', (e) => {
      if (!hasBefore) return;
      if (e.key === 'b' || e.key === 'B') {
        if (dialog.open) {
          lightboxShowingBefore = !lightboxShowingBefore;
          syncLightbox();
        } else {
          setCompareMode(currentMode === 'before' ? 'after' : 'before');
        }
      }
    });
  </script>
</body>
</html>
`;

const outFile = path.join(rootDir, 'index.html');
fs.writeFileSync(outFile, html, 'utf8');
console.log(
  'Generated screenshot gallery:',
  outFile,
  hasBefore ? '(with Before/After comparison enabled)' : '',
);
