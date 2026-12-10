export const overviewDesktopLayout = `
/* Desktop command deck: a wide working canvas with compact, secondary launchers. */
.workbench .overview-content.overview-command-deck[hidden] { display: none; }
.workbench .overview-content.overview-command-deck:not([hidden]) {
  --overview-pane: var(--wb-command-surface, #191e24);
  --overview-edge: var(--wb-quiet-line, #2b333c);
  --overview-copy: var(--wb-command-text, #f1f3f4);
  --overview-muted: var(--wb-command-muted, #b6bdc5);
  display: grid;
  grid-template-rows: auto minmax(350px, 1fr) auto;
  align-content: stretch;
  gap: var(--wb-space-group, 8px);
  min-inline-size: 0;
}
/* Browse layouts share a readable work-area width; the relation canvas stays full width. */
.workbench .overview-content.overview-command-deck:not([hidden])[data-overview-view]:not([data-overview-view="graph"]) {
  grid-template-columns: minmax(0, min(100%, var(--overview-browse-width, 76rem)));
  justify-content: center;
}
.workbench .overview-command-deck[data-overview-view="projects"] { --overview-browse-width: 88rem; }
.workbench .overview-command-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: 10px 20px;
  padding: 10px var(--wb-space-panel, 16px);
  background: var(--overview-pane);
  border: 1px solid transparent;
  border-radius: 12px;
}
.workbench .overview-command-kicker { color: var(--overview-muted); font-size: 12px; }
.workbench .overview-command-header h2 {
  color: var(--overview-copy);
  font-size: 23px;
  line-height: 1.3;
  margin: 3px 0 0;
}
.workbench .overview-header-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; min-inline-size: 0; }
.workbench .overview-command-header .overview-view-switch.wb-ui-surface { flex-wrap: wrap; gap: 6px; }
.workbench .overview-command-header .overview-view-switch.wb-ui-surface button {
  min-height: 36px;
  padding: 6px 11px;
  border: 1px solid transparent;
  color: var(--overview-muted);
  background: transparent;
}
.workbench .overview-command-header .overview-view-switch.wb-ui-surface button.is-active {
  color: var(--overview-copy);
  background: var(--wb-active-surface, #283a34);
  border-color: var(--wb-selection-line, #7da897);
}
.workbench .overview-command-header .overview-view-switch.wb-ui-surface button:hover:not(:disabled) { color: var(--overview-copy); }
.workbench .overview-command-header .overview-support-jump { min-block-size: 36px; }
.workbench .overview-command-deck > .overview-view:not([hidden]) {
  min-block-size: 0;
  background: var(--overview-pane);
  border: 1px solid var(--overview-edge);
  border-radius: 12px;
  overflow: hidden;
}
.workbench .overview-command-deck > .overview-view > .graph-overview { min-block-size: 0; height: 100%; padding: 0; }
.workbench .overview-command-deck .overview-command-canvas .graph-toolbar {
  gap: 6px 16px;
  justify-content: space-between;
  margin: 0;
  padding: 8px var(--wb-space-panel, 16px);
  min-inline-size: 0;
  background: var(--overview-pane);
  border-block-end: 1px solid var(--overview-edge);
}
.workbench .overview-command-deck .graph-camera-zoom {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  min-inline-size: 0;
  gap: 5px;
  padding-inline-end: 8px;
  border-inline-end: 1px solid var(--overview-edge);
}
.workbench .overview-command-deck .graph-toolbar button { background: var(--wb-command-raised, #20262d); border-color: var(--wb-command-line, #353d46); color: var(--overview-copy); font-size: 13px; }
.workbench .overview-command-deck .graph-hint { color: var(--overview-muted); }
.workbench .overview-command-deck .graph-stage {
  inline-size: 100%;
  box-sizing: border-box;
  min-block-size: 290px;
  border: 0;
  border-radius: 0 0 10px 10px;
}
.workbench .overview-command-deck > .overview-view > .overview-project-list.graph-overview {
  box-sizing: border-box;
  padding: var(--wb-space-panel, 16px);
  gap: var(--wb-space-component, 12px);
}
.workbench .overview-command-deck .overview-card-heading { flex-wrap: wrap; gap: 8px; }
.workbench .overview-command-deck .overview-card-heading h2 { font-size: 16px; color: var(--overview-copy); }
.workbench .overview-command-deck .overview-card-search input { min-height: 34px; width: min(330px, 42vw); }
.workbench .overview-command-deck .overview-project-list > .overview-card-heading {
  display: flex;
  align-items: flex-end;
  gap: 8px 24px;
  margin: 0;
  padding-block-end: 8px;
  border-block-end: 1px solid var(--overview-edge);
}
.workbench .overview-project-list > .overview-card-heading .overview-search-row { flex: 1 1 18rem; max-inline-size: 25rem; }
/* 窄面板下标题行是纵向排列，桌面的 flex-end 会把标题右推、18rem 的 flex-basis
   会变成 288px 高度，实测标题占 329px、中间约 280px 空白。改为按内容高度左对齐铺满。 */
@container workbench-pane (max-width: 620px) {
  .workbench .overview-command-deck .overview-project-list > .overview-card-heading { align-items: stretch; }
  .workbench .overview-project-list > .overview-card-heading .overview-search-row { flex: 0 0 auto; max-inline-size: none; min-inline-size: 0; }
}
.workbench .overview-command-deck .overview-project-list .overview-search-row input { width: 100%; min-height: 40px; }
.workbench .overview-command-support {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  padding: 5px;
  border: 1px solid var(--overview-edge);
  border-radius: 10px;
  background: var(--wb-command-raised, #20262d);
  box-sizing: border-box;
  min-inline-size: 0;
  inline-size: 100%;
  max-inline-size: var(--overview-browse-width, 76rem);
  justify-self: center;
}
@container workbench-pane (min-width: 730px) {
  .workbench .overview-command-support:not(:has(> details[open])):has(> details ~ details) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .workbench .overview-command-support:not(:has(> details[open])):has(> details ~ details ~ details) {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
.workbench .overview-support-toolbar {
  grid-column: 1 / -1;
  display: none;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  justify-content: space-between;
  padding: 3px 4px;
  background: var(--wb-command-raised, #20262d);
}
.workbench .overview-command-support:is([data-navigation-active], :has(:focus-visible, > .overview-support-toolbar :focus, > details[open])) > .overview-support-toolbar {
  display: flex;
}
.workbench .overview-command-support:has(> details[open]) > .overview-support-toolbar {
  position: sticky;
  inset-block-start: var(--wb-sticky-header-height, 0px);
  z-index: 3;
  border-block-end: 1px solid var(--overview-edge);
}
.workbench .overview-support-toolbar .button { min-block-size: 32px; padding: 4px 9px; }
.workbench .overview-support-panel-links { display: none; flex-wrap: wrap; gap: 6px; }
.workbench .overview-command-support:has(> details[open]) .overview-support-panel-links { display: flex; }
.workbench .overview-command-support > details.wb-ui-surface {
  display: block;
  min-inline-size: 0;
  margin: 0;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 6px;
  background: var(--overview-pane);
}
.workbench .overview-command-support > details.wb-ui-surface > summary {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  min-block-size: 56px;
  box-sizing: border-box;
  padding: 8px 12px;
  border-radius: inherit;
  list-style: none;
  color: var(--overview-copy);
  cursor: pointer;
  scroll-margin-block-start: var(--wb-space-group, 8px);
}
.workbench .overview-command-support > details:not([open]) > summary { height: 100%; }
.workbench .overview-command-support > details > summary::-webkit-details-marker { display: none; }
.workbench .overview-command-support .overview-support-copy { display: grid; gap: 3px; align-self: start; min-inline-size: 0; overflow-wrap: anywhere; }
.workbench .overview-command-support .overview-support-copy b { font-size: 14px; line-height: 1.35; }
.workbench .overview-command-support .overview-support-copy small { color: var(--overview-muted); font-size: 13px; line-height: 1.4; }
.workbench .overview-command-support .overview-report-counts { display: flex; flex-wrap: wrap; gap: 2px 10px; font-variant-numeric: tabular-nums; }
.workbench .overview-command-support .overview-report-counts > span { display: inline; min-inline-size: 0; }
.workbench .overview-command-support > details > summary::after {
  content: '';
  inline-size: 7px;
  block-size: 7px;
  margin-inline: 4px;
  border: solid var(--overview-muted);
  border-width: 0 2px 2px 0;
  transform: rotate(45deg);
}
.workbench .overview-command-support > details[open] > summary::after { transform: rotate(225deg); }
.workbench .overview-command-support > details[open] > summary {
  border-end-start-radius: 0;
  border-end-end-radius: 0;
  border-block-end: 1px solid var(--overview-edge);
}
.workbench .overview-command-support > details.wb-ui-surface:has(> summary:hover),
.workbench .overview-command-support > details.wb-ui-surface[open] { border-color: var(--wb-command-line, #3d4954); }
.workbench.command-workbench .overview-command-support > .ceo-goal-intake > summary {
  background: var(--wb-active-surface, #283a34);
}
.workbench .overview-command-support .overview-intake-body { display: grid; gap: 8px; padding: 12px 16px 14px; }
.workbench .overview-command-support .overview-intake-body form { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: end; }
.workbench .overview-command-support .overview-intake-body label { grid-column: 1 / -1; }
.workbench .overview-command-support .overview-intake-body textarea { inline-size: 100%; box-sizing: border-box; }
.workbench .overview-command-support .overview-intake-body > .button { justify-self: start; }
.workbench .overview-command-support .overview-intake-body > p { color: var(--overview-muted); font-size: 12px; }
.workbench .overview-command-support .daily-report-body { max-height: none; overflow: visible; scrollbar-gutter: auto; padding: 12px 16px; gap: 10px; }
.workbench .overview-command-support .daily-report-day { display: grid; gap: 8px; border-block: 1px solid var(--overview-edge); padding-block: 12px; }
.workbench .overview-command-support .daily-report-day > .daily-report-empty { min-height: 0; padding: 12px; }
.workbench .overview-command-support .daily-report-body :is(.daily-report-source, .daily-report-current > p) { color: var(--overview-muted); font-size: 12px; }
.workbench .overview-command-support .daily-report-body > details > summary { min-block-size: 32px; box-sizing: border-box; }
.workbench .overview-command-support .daily-report-manual { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 6px 12px; }
.workbench .overview-command-support .daily-report-manual h4 { margin: 0; font-size: 13px; }
.workbench .overview-command-support .daily-report-manual > .button-primary { grid-column: 1 / -1; justify-self: start; }
.workbench .overview-command-support .daily-report-manual .button[aria-disabled="true"] { opacity: .65; cursor: not-allowed; }
.workbench .overview-command-support .daily-report-manual > :is(p, details) { grid-column: 1 / -1; }
.workbench .overview-command-support .daily-report-patrol-feedback {
  grid-column: 1 / -1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  color: var(--overview-copy);
  font-size: 13px;
}
.workbench .overview-command-support .daily-report-snapshot-item { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; overflow-wrap: anywhere; }
.workbench .overview-command-support .daily-report-date { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; color: var(--overview-copy); font-size: 13px; }
.workbench .overview-command-support .daily-report-date select { inline-size: min(100%, 19rem); }
.workbench .overview-command-support .daily-report-search {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: 6px 10px;
}
.workbench .overview-command-support .daily-report-search label {
  display: grid;
  gap: 4px;
  flex: 0 1 24rem;
  min-inline-size: 0;
}
.workbench .overview-command-support .daily-report-search input { inline-size: 100%; box-sizing: border-box; }
.workbench .overview-command-support :is(summary,button):focus-visible { outline: 2px solid #78c9ca; outline-offset: -2px; }
@container workbench-pane (max-width: 580px) {
  .workbench .overview-command-support .overview-intake-body form { grid-template-columns: minmax(0, 1fr); }
  .workbench .overview-command-support .overview-intake-body button[type="submit"] { justify-self: start; }
}
@media (max-width: 800px) {
  .workbench .overview-command-header { align-items: flex-start; flex-direction: column; }
  .workbench .overview-command-deck .overview-command-canvas .graph-toolbar { align-items: flex-start; }
}
`;
