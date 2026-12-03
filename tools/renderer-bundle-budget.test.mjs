import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RENDERER_DIST = join(ROOT, 'apps', 'desktop', 'dist', 'renderer');
const ASSETS_DIR = join(RENDERER_DIST, 'assets');
const ENTRY_BUDGET_BYTES = 400_000;
const CHUNK_BUDGET_BYTES = 500_000;

function rendererJavaScript() {
  return readdirSync(ASSETS_DIR)
    .filter((file) => file.endsWith('.js'))
    .map((file) => ({ file, bytes: statSync(join(ASSETS_DIR, file)).size }));
}

test('keeps the renderer entry and every lazy chunk within budget', () => {
  const html = readFileSync(join(RENDERER_DIST, 'index.html'), 'utf8');
  const entrySource = html.match(/<script[^>]+src="([^"]+\.js)"/)?.[1];
  assert.ok(entrySource, 'renderer index.html must reference a JavaScript entry');

  const chunks = rendererJavaScript();
  const entry = chunks.find((chunk) => chunk.file === basename(entrySource));
  assert.ok(entry, `renderer entry ${entrySource} must exist in the asset directory`);
  assert.ok(
    entry.bytes <= ENTRY_BUDGET_BYTES,
    `renderer entry ${entry.file} is ${entry.bytes} bytes; budget is ${ENTRY_BUDGET_BYTES}`,
  );

  const oversized = chunks.filter((chunk) => chunk.bytes > CHUNK_BUDGET_BYTES);
  assert.deepEqual(
    oversized,
    [],
    `renderer chunks must stay at or below ${CHUNK_BUDGET_BYTES} bytes`,
  );
});

// Agent prompts run on izzi servers; the Socrates persona prompt must not ship in the renderer.
const FORBIDDEN_PROMPT_TEXT = ['Bạn là Socrates', 'kiểm chứng bằng cách ĐẶT CÂU HỎI'];

function decodedRendererJavaScript() {
  return rendererJavaScript().map(({ file }) => ({
    file,
    // Minifiers may escape non-ASCII text as \uXXXX, \u{...} or \xHH; decode all three.
    text: readFileSync(join(ASSETS_DIR, file), 'utf8')
      .replace(/\\u\{([0-9a-fA-F]+)\}/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
      .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
      .normalize('NFC'),
  }));
}

test('ships no Socrates persona prompt text in the renderer bundle', () => {
  const offenders = decodedRendererJavaScript()
    .flatMap(({ file, text }) => FORBIDDEN_PROMPT_TEXT
      .filter((marker) => text.includes(marker.normalize('NFC')))
      .map((marker) => `${file}: ${marker}`));
  assert.deepEqual(offenders, [], 'the renderer bundle must not contain the Socrates persona prompt');
});

test('runs the renderer budget after build and before test or packaging gates', () => {
  const rootPackage = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const desktopCi = readFileSync(join(ROOT, '.github', 'workflows', 'desktop-ci.yml'), 'utf8');
  const releaseDesktop = readFileSync(
    join(ROOT, '.github', 'workflows', 'release-desktop.yml'),
    'utf8',
  );

  assert.equal(
    rootPackage.scripts['test:renderer-budget'],
    'node --test tools/renderer-bundle-budget.test.mjs',
  );

  const ciBudget = desktopCi.indexOf('run: pnpm test:renderer-budget');
  assert.ok(ciBudget > desktopCi.indexOf('name: Build workspace'));
  assert.ok(ciBudget < desktopCi.indexOf('name: Run desktop smoke tests'));

  const releaseBudget = releaseDesktop.indexOf('run: pnpm test:renderer-budget');
  assert.ok(releaseBudget > releaseDesktop.indexOf('name: Build desktop app'));
  assert.ok(releaseBudget < releaseDesktop.indexOf('name: Run desktop tests'));
  assert.ok(releaseBudget < releaseDesktop.indexOf('name: Package Windows'));
});
