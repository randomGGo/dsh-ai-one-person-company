export const SYNTHETIC_ARCHIVE_FILE = 'sample.md';
export const SYNTHETIC_ARCHIVE_BASELINE = '# 合成档案样例\n\n这里只包含程序生成的虚构样例，用于演练差异、审查、确认与回滚。\n\n## 当前状态\n- 阶段：写回前\n';
export const SYNTHETIC_ARCHIVE_PROPOSAL = `${SYNTHETIC_ARCHIVE_BASELINE}\n## 本次候选变更\n- 状态：等待演练确认\n- 说明：固定合成文本，不对应任何真实档案。\n`;
export const SYNTHETIC_ARCHIVE_BASELINE_SHA256 = '9a9b4fea5551f364612567d8c717fdd254e6fda4acc0a97314df724b36ef81ed';
export const SYNTHETIC_ARCHIVE_PROPOSAL_SHA256 = 'ed841724d1dc51df3d3914b2011342b4a314f3e19f62ee9441d4513eb6df2039';

export function syntheticArchiveDiff() {
  const oldLines = SYNTHETIC_ARCHIVE_BASELINE.trimEnd().split('\n');
  const newLines = SYNTHETIC_ARCHIVE_PROPOSAL.trimEnd().split('\n');
  let common = 0;
  while (common < oldLines.length && common < newLines.length && oldLines[common] === newLines[common]) common++;
  const context = oldLines.slice(0, common).map((line) => ` ${line}`);
  const removed = oldLines.slice(common).map((line) => `-${line}`);
  const added = newLines.slice(common).map((line) => `+${line}`);
  return [
    `--- a/${SYNTHETIC_ARCHIVE_FILE}`,
    `+++ b/${SYNTHETIC_ARCHIVE_FILE}`,
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ...context, ...removed, ...added,
  ].join('\n');
}
