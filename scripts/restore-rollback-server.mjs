#!/usr/bin/env node
/**
 * Test-only static host for the restore QA/rollback build-switch suite.
 *
 * Builds both static modes (unless RESTORE_ROLLBACK_SKIP_BUILD=1), serves the
 * active build on one origin/port, and switches the served directory through a
 * test control endpoint. Service workers stay enabled in the browser; the
 * suite drives the real update/reload flow across the switch.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.RESTORE_ROLLBACK_PORT || 4196);
const builds = {
  qa: join(repoRoot, 'dist-restore-qa'),
  rollback: join(repoRoot, 'dist-restore-rollback'),
};
const scripts = {
  qa: 'build:restore-qa',
  rollback: 'build:restore-rollback',
};

const MIME = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function runBuild(script) {
  const result = spawnSync('npm', ['run', script], {
    cwd: repoRoot,
    env: { ...process.env, VITE_BASE: '/' },
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    throw new Error(`${script} failed with status ${result.status ?? 'unknown'}`);
  }
}

if (process.env.RESTORE_ROLLBACK_SKIP_BUILD !== '1') {
  runBuild(scripts.qa);
  runBuild(scripts.rollback);
}

function describeBuild(name) {
  const dir = builds[name];
  const indexPath = join(dir, 'index.html');
  if (!existsSync(indexPath)) {
    throw new Error(`Missing ${name} build output: ${indexPath}`);
  }
  const html = readFileSync(indexPath, 'utf8');
  const entryMatch = html.match(
    /<script[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>/i,
  );
  const entry = entryMatch?.[1] ?? null;
  const base = entry?.includes('assets/') ? entry.slice(0, entry.indexOf('assets/')) : '/';
  const swPath = join(dir, 'sw.js');
  const swSha = existsSync(swPath)
    ? createHash('sha256').update(readFileSync(swPath)).digest('hex')
    : null;
  return { dir, entry, base, swSha };
}

const buildInfo = {
  qa: describeBuild('qa'),
  rollback: describeBuild('rollback'),
};
let activeBuild = 'qa';

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-length': body.byteLength,
    'content-type': 'application/json; charset=utf-8',
  });
  res.end(body);
}

function sendFile(res, filePath, status = 200) {
  const stats = statSync(filePath);
  const type = MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  res.writeHead(status, {
    'cache-control': 'no-store, max-age=0',
    'content-length': stats.size,
    'content-type': type,
  });
  const body = readFileSync(filePath);
  res.end(body);
}

function routePathname(pathname) {
  const info = buildInfo[activeBuild];
  const base = info.base && info.base !== '/' ? info.base : '/';
  let relative = pathname;
  if (base !== '/') {
    if (relative.startsWith(base)) relative = `/${relative.slice(base.length)}`;
  }
  if (!relative.startsWith('/')) relative = `/${relative}`;
  return relative;
}

function serveStatic(res, pathname) {
  const info = buildInfo[activeBuild];
  const relative = routePathname(pathname);
  let decoded;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    res.writeHead(400, { 'cache-control': 'no-store' });
    res.end('Bad request');
    return;
  }
  if (decoded.includes('\0')) {
    res.writeHead(400, { 'cache-control': 'no-store' });
    res.end('Bad request');
    return;
  }
  const requested = normalize(join(info.dir, decoded === '/' ? 'index.html' : decoded));
  if (!requested.startsWith(`${info.dir}/`)) {
    res.writeHead(403, { 'cache-control': 'no-store' });
    res.end('Forbidden');
    return;
  }
  if (existsSync(requested) && statSync(requested).isFile()) {
    sendFile(res, requested);
    return;
  }
  const extension = extname(decoded);
  const isNavigation = extension === '' || extension === '.html';
  if (isNavigation && !decoded.startsWith('/assets/')) {
    sendFile(res, join(info.dir, 'index.html'));
    return;
  }
  res.writeHead(404, { 'cache-control': 'no-store' });
  res.end('Not found');
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

const server = createServer(async (req, res) => {
  const method = req.method ?? 'GET';
  const rawUrl = req.url ?? '/';
  const url = new URL(rawUrl, `http://localhost:${port}`);
  const pathname = url.pathname;

  try {
    if (pathname === '/__test/state' && method === 'GET') {
      sendJson(res, 200, {
        active: activeBuild,
        builds: {
          qa: { entry: buildInfo.qa.entry, base: buildInfo.qa.base, swSha: buildInfo.qa.swSha },
          rollback: {
            entry: buildInfo.rollback.entry,
            base: buildInfo.rollback.base,
            swSha: buildInfo.rollback.swSha,
          },
        },
      });
      return;
    }

    if (pathname === '/__test/build' && method === 'POST') {
      let requested = url.searchParams.get('name');
      if (!requested) {
        const raw = await readRequestBody(req);
        try {
          const parsed = JSON.parse(raw);
          requested = typeof parsed?.build === 'string' ? parsed.build : null;
        } catch {
          requested = null;
        }
      }
      if (requested !== 'qa' && requested !== 'rollback') {
        sendJson(res, 400, { error: 'Expected build "qa" or "rollback"' });
        return;
      }
      activeBuild = requested;
      sendJson(res, 200, {
        active: activeBuild,
        entry: buildInfo[activeBuild].entry,
        base: buildInfo[activeBuild].base,
      });
      return;
    }

    if (pathname === '/__test/blank' && method === 'GET') {
      const body = Buffer.from('<!doctype html><html><body>restore-test-blank</body></html>');
      res.writeHead(200, {
        'cache-control': 'no-store',
        'content-length': body.byteLength,
        'content-type': 'text/html; charset=utf-8',
      });
      res.end(body);
      return;
    }

    if (pathname === '/__test/dexie.mjs' && method === 'GET') {
      const dexieFile = join(repoRoot, 'node_modules', 'dexie', 'dist', 'dexie.mjs');
      sendFile(res, dexieFile);
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'cache-control': 'no-store' });
      res.end('Method not allowed');
      return;
    }

    serveStatic(res, pathname);
  } catch (error) {
    console.error('restore-rollback-server error:', error);
    if (!res.headersSent) {
      res.writeHead(500, { 'cache-control': 'no-store' });
    }
    res.end('Internal server error');
  }
});

server.on('error', (error) => {
  console.error('restore-rollback-server listen error:', error);
  process.exitCode = 1;
});

server.listen(port, '127.0.0.1', () => {
  console.log(
    `restore-rollback server listening on http://localhost:${port} (qa=${buildInfo.qa.entry}, rollback=${buildInfo.rollback.entry})`,
  );
});
