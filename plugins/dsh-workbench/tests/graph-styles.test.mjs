import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('graph visual-state styles', () => {
  it('keeps edge flow out of CSS and lays out compact card summaries without overlap', () => {
    const css = fs.readFileSync(path.join(root, 'src/client/workbench.css'), 'utf8');
    const reduceStart = css.indexOf('@media (prefers-reduced-motion: reduce)');
    const reducedMotion = reduceStart < 0 ? '' : css.slice(reduceStart);
    expect(css).not.toMatch(/graph-edge-glow|graph-dash-flow|graph-ambient-flow/);
    expect(reducedMotion).toContain('animation: none');
    expect(css).toMatch(/\.graph-card-select\s*\{[^}]*grid-template-rows:\s*auto auto 18px auto auto/);
    expect(css).toMatch(/\.graph-card-summary\s*\{[^}]*grid-row:\s*3;/);
    expect(css).toMatch(/\.graph-card-metric-summary\s*\{[^}]*grid-column:\s*1 \/ -1;[^}]*grid-row:\s*4;[^}]*display:\s*flex/);
    expect(css).toMatch(/\.graph-task-status\s*\{[^}]*grid-column:\s*1 \/ -1;[^}]*grid-row:\s*5;/);
    expect(css).toMatch(/\.graph-business-node\.is-dimmed[^}]*opacity:\s*\.5/);
  });
});
