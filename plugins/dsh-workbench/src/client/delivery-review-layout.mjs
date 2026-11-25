export const resultPreviewLayout = `
.workbench .delivery-result-preview > details > summary { cursor: pointer; padding-block: 4px; }
.workbench .delivery-result-preview > details > summary > small { display: inline; margin-inline-start: 6px; color: #a9bfce; }
.workbench .delivery-result-preview > details[open] > summary > small,
.workbench .delivery-result-preview > details[open] + p { display: none; }
.workbench .delivery-result-preview > p {
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3;
  overflow: hidden; overflow-wrap: anywhere; white-space: normal;
}
.workbench .delivery-result-preview > details > p { white-space: pre-wrap; overflow-wrap: anywhere; }
.workbench .task-output-summary .delivery-result-preview > details > p { max-inline-size: 54rem; }
`;

export const deliveryReviewLayout = `
.workbench .delivery-review {
  display: grid;
  gap: 8px;
  min-inline-size: 0;
}
.workbench .delivery-review :is(.delivery-review-summary,.delivery-review-evidence,.delivery-review-decision) {
  min-inline-size: 0;
  padding: 10px 12px;
  background: #101d2a;
  border: 1px solid #2a3e51;
  border-radius: 8px;
  overflow-wrap: anywhere;
}
.workbench .delivery-review .delivery-review-summary {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: 4px 8px;
}
.workbench .delivery-review .delivery-review-state {
  align-self: start;
  justify-self: start;
  max-inline-size: 10rem;
  border: 1px solid #43576a;
  border-radius: 8px;
  color: #d5e4ef;
  font-size: 12px;
  padding: 3px 6px;
}
.workbench .delivery-review .delivery-review-summary > :not(h5, .delivery-review-state) { grid-column: 1/-1; }
.workbench .delivery-review .delivery-review-summary > button { justify-self: start; }
.workbench .delivery-review .delivery-review-summary > p { margin-block: 2px; }
.workbench .delivery-review .delivery-review-summary > .workflow-delivery-next { margin-block: 4px 0; }
.workbench .delivery-review :is(h5,h6) { margin: 0; color: #e7f0f6; font-size: 13px; }
.workbench .delivery-review :is(.delivery-review-evidence,.delivery-review-decision) > h6 { margin-block-end: 6px; }
${resultPreviewLayout}
.workbench .delivery-review .delivery-receipt-note { white-space: pre-wrap; }
.workbench .delivery-review :is(.delivery-review-evidence,.delivery-review-decision) summary { cursor: pointer; padding-block: 4px; }
.workbench .delivery-review .delivery-receipt-files { display: grid; gap: 8px; margin-block: 6px 0; padding: 0; list-style: none; }
.workbench .delivery-review .delivery-receipt-files > li { min-inline-size: 0; padding-block-start: 6px; border-block-start: 1px solid #2a3e51; }
.workbench .delivery-review .delivery-receipt-files code { display: block; overflow-wrap: anywhere; }
.workbench .delivery-review .delivery-receipt-files code + code { color: #a9bfce; }
.workbench .delivery-review .workflow-file-compact {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  column-gap: 12px;
  margin-block-start: 0;
}
.workbench .delivery-review .workflow-file-compact > :not(.workflow-file-name,.workflow-file-read) {
  grid-column: 1/-1;
  min-inline-size: 0;
}
.workbench .delivery-review .workflow-file-compact > button:not(.workflow-file-read) { justify-self: start; }
.workbench .delivery-review .workflow-file-compact .workflow-file-status:empty { margin: 0; }
.workbench .delivery-review .workflow-file-name code { font-size: 12px; overflow-wrap: anywhere; }
.workbench .delivery-review .workflow-file-name small { display: block; color: #f1d29c; }
.workbench .delivery-review .workflow-rework > summary { cursor: pointer; padding-block: 6px; overflow-wrap: anywhere; }
.workbench .delivery-review .workflow-rework > summary small { display: inline-block; margin-inline-start: 8px; color: #a9bfce; }
.workbench .delivery-review :is(button,summary,textarea,[tabindex="-1"]):focus-visible { outline: 2px solid #73cdcc; outline-offset: 1px; }
`;
