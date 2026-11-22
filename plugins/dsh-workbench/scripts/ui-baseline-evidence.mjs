import { createHash } from 'node:crypto';

export function canvasBaselineEvidence(candidateCss, baselineCss, source = null) {
  const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
  const candidateSha256 = sha256(candidateCss);
  if (baselineCss === null) return { status: 'skipped', reason: 'UI_BASELINE_CSS was not supplied; no independent baseline comparison', candidateSha256, baselineSha256: null, source: null, elementsCompared: 0 };
  const baselineSha256 = sha256(baselineCss);
  // Newline differences alone are not an independent CSS baseline.
  if (candidateCss.replace(/\r\n/g, '\n').trim() === baselineCss.replace(/\r\n/g, '\n').trim()) return { status: 'skipped', reason: 'Baseline and candidate CSS are identical; self-comparison is not parity evidence', candidateSha256, baselineSha256, source, elementsCompared: 0 };
  return { status: 'pending', candidateSha256, baselineSha256, source, elementsCompared: 0 };
}
