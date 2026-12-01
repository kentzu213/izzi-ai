import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Usage: node apps/desktop/scripts/scope-graph-css.mjs [source.css] [output.css]
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(scriptDirectory, '..');
const [sourceArgument, outputArgument] = process.argv.slice(2);
const sourcePath = path.resolve(
  sourceArgument ?? path.join(desktopRoot, 'node_modules/@kentzu213/graph-view/dist/graph.css'),
);
const outputPath = path.resolve(
  outputArgument ?? path.join(desktopRoot, 'src/renderer/styles/graph-view-scoped.css'),
);

// Vite is a direct desktop dev dependency and owns the PostCSS version used by
// the renderer build. Resolve PostCSS from Vite so pnpm's strict dependency
// layout remains reproducible without adding another package or touching locks.
const requireFromDesktop = createRequire(path.join(desktopRoot, 'package.json'));
const requireFromVite = createRequire(requireFromDesktop.resolve('vite/package.json'));
const postcss = requireFromVite('postcss');

const source = await readFile(sourcePath, 'utf8');
const root = postcss.parse(source, { from: sourcePath });
const keyframeNames = new Map();

root.walkAtRules((atRule) => {
  if (!/^(?:-\w+-)?keyframes$/i.test(atRule.name)) return;
  const original = atRule.params.trim();
  const scoped = original.startsWith('gv-') ? original : `gv-${original}`;
  keyframeNames.set(original, scoped);
  atRule.params = scoped;
});

function isInsideKeyframes(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'atrule' && /^(?:-\w+-)?keyframes$/i.test(parent.name)) return true;
  }
  return false;
}

function scopeSelector(selector) {
  let scoped = selector.trim().replace(/:root\b/g, '.graphview-scope');
  scoped = scoped.replace(/^(?:html|body)(?=$|[\s.#:[>+~])/, '.graphview-scope');
  if (/^\.graphview-scope(?=$|[\s.#:[>+~])/.test(scoped)) return scoped;
  return `.graphview-scope ${scoped}`;
}

root.walkRules((rule) => {
  if (isInsideKeyframes(rule)) return;
  rule.selectors = rule.selectors.map(scopeSelector);
});

root.walkDecls((declaration) => {
  if (declaration.prop.toLowerCase() === 'position' && declaration.value.trim().toLowerCase() === 'fixed') {
    declaration.value = 'absolute';
  }

  if (!/^animation(?:-name)?$/i.test(declaration.prop)) return;
  for (const [original, scoped] of keyframeNames) {
    const escaped = original.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    declaration.value = declaration.value.replace(
      new RegExp(`(^|[^\\w-])${escaped}(?=$|[^\\w-])`, 'g'),
      `$1${scoped}`,
    );
  }
});

const banner = '/* AUTO-GENERATED from @kentzu213/graph-view/dist/graph.css — scoped under .graphview-scope, keyframes namespaced gv-*. Do not edit by hand. */\n';
// Desktop has no web navbar. Its graph can be much narrower than the window
// because the workspace sidebars remain open. Anchor overlays to the host and
// reserve bottom clearance for Desktop's Live.md + Review Inbox launchers.
const hostLayout = `
/* Desktop host geometry: all overlay dimensions are relative to this island. */
.graphview-scope {
  container: graphview / inline-size;
  --nx-top-inset: 0px;
  --nx-desktop-dock-bottom: 50px;
}
.graphview-scope .nx-topbar {
  top: 0;
  left: 0;
  right: 0;
  max-width: none;
}
.graphview-scope .nx-canvas-hint {
  top: 56px;
}
.graphview-scope .nx-legend {
  top: 56px;
}
.graphview-scope .search-bar,
.graphview-scope .graph-stale-banner,
.graphview-scope .contrib-card,
.graphview-scope .link-mode-banner {
  top: 56px;
}
.graphview-scope .nx-vtoolbar {
  top: auto;
  bottom: 58px;
  transform: none;
  gap: 4px;
}
.graphview-scope .zoom-btn {
  width: 28px;
  height: 28px;
}
/* Re-assert NEXORA checkboxes and range tracks over Desktop legacy !important input rules. */
.graphview-scope .nx-toggle-row input[type="checkbox"] {
  border-radius: 4px !important;
  border: 1.5px solid rgba(148, 175, 220, 0.3) !important;
  background: rgba(6, 11, 20, 0.82) !important;
  padding: 0 !important;
}
.graphview-scope .nx-toggle-row input[type="checkbox"]:checked {
  border-color: #8b5cf6 !important;
  background: #8b5cf6 !important;
}
.graphview-scope .nx-slider-field input[type="range"] {
  border: 0 !important;
  border-radius: 999px !important;
  padding: 0 !important;
  background: linear-gradient(
    90deg,
    #7c3aed 0%,
    #a78bfa var(--nx-fill),
    rgba(148, 175, 220, 0.18) var(--nx-fill),
    rgba(148, 175, 220, 0.18) 100%
  ) !important;
}
.graphview-scope .nx-slider-field input[type="range"]:focus {
  box-shadow: none !important;
}
.graphview-scope .nx-workstation.nx-compact-inspector .nx-metrics {
  left: 168px;
  right: 236px;
  bottom: 12px;
  transform: none;
  width: auto;
  max-width: none;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
}
.graphview-scope .nx-workstation.nx-compact-inspector .nx-metric-badge,
.graphview-scope .nx-workstation.nx-compact-inspector .nx-metric-icon {
  display: none;
}
.graphview-scope .nx-workstation.nx-tiny-host .nx-metrics {
  left: 12px;
  right: 236px;
}
@container graphview (max-width: 720px) {
  .graphview-scope .nx-canvas-hint,
  .graphview-scope .nx-minimap {
    display: none;
  }
  .graphview-scope .nx-metrics,
  .graphview-scope .nx-workstation.nx-compact-inspector .nx-metrics {
    left: 12px;
    right: 12px;
    bottom: 52px;
    transform: none;
  }
}
`;
const result = banner + root.toString() + hostLayout;
const verification = postcss.parse(result, { from: outputPath });
const failures = [];

verification.walkRules((rule) => {
  if (isInsideKeyframes(rule)) return;
  for (const selector of rule.selectors) {
    if (!/^\.graphview-scope(?=$|[\s.#:[>+~])/.test(selector.trim())) {
      failures.push(`unscoped selector: ${selector}`);
    }
  }
});
verification.walkDecls((declaration) => {
  if (declaration.prop.toLowerCase() === 'position' && declaration.value.trim().toLowerCase() === 'fixed') {
    failures.push(`position fixed at ${declaration.source?.start?.line ?? '?'}`);
  }
});
if (result.includes(':root')) failures.push('unconverted :root selector');

if (failures.length > 0) {
  console.error(failures.join('\n'));
  process.exit(1);
}

await writeFile(outputPath, result, 'utf8');
console.log(JSON.stringify({
  source: sourcePath,
  output: outputPath,
  rules: verification.nodes.length,
  keyframes: [...keyframeNames.values()],
  bytes: Buffer.byteLength(result),
}));
