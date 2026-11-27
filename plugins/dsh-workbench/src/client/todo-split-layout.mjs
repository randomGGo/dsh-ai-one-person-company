export const todoSplitLayout = `
.workbench.command-workbench > .workbench-grid.todo-task-deck {
  display: grid;
  grid-template-columns: minmax(360px, min(42%, 640px)) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  gap: var(--wb-space-component, 12px);
  min-height: 0;
}
.workbench.command-workbench > .workbench-grid.todo-task-deck:not(.todo-task-route) {
  grid-template-columns: minmax(0, min(100%, 76rem));
  justify-content: center;
}
.workbench.command-workbench .workbench-grid.todo-task-deck > .todo-page {
  grid-area: 1 / 1;
  width: auto;
  max-width: none;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  scrollbar-gutter: stable;
}
.workbench.command-workbench .workbench-grid.todo-task-deck > :is(.detail-panel, .archived-handoff-detail) {
  grid-area: 1 / 2;
  box-sizing: border-box;
  min-height: 0;
  min-width: 0;
  max-height: 100%;
  overflow-y: auto;
  overscroll-behavior-y: contain;
}
.workbench.command-workbench .todo-task-deck .todo-task-queue { min-width: 0; }
.workbench.command-workbench .todo-task-route > .todo-page.wb-ui-surface .todo-control-strip {
  grid-template-columns: minmax(0, 1fr);
}
.workbench.command-workbench .todo-task-route > .detail-panel:not(:has(.editor)) .detail-head h2 { max-width: none; }
.workbench.command-workbench .todo-task-route > .detail-panel .task-first-actions {
  align-items: center;
  justify-content: space-between;
  overflow-wrap: anywhere;
  scroll-margin-block: 12px;
}
.workbench.command-workbench .todo-task-route > .detail-panel .task-card-context > summary {
  cursor: pointer;
  scroll-margin-block: 12px;
}
.workbench.command-workbench .todo-task-route > .detail-panel .team-workflow-details {
  scroll-margin-block-start: 12px;
}
/* Keep prose local on ultrawide displays without narrowing either pane or controls. */
.workbench.command-workbench .todo-task-route > .detail-panel :is(.task-current-summary, .execution-error) > p {
  max-inline-size: 72ch;
  overflow-wrap: anywhere;
}
@container workbench-pane (max-width: 1000px) {
  .workbench.command-workbench > .workbench-grid.todo-task-deck {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
    flex: 1 1 auto;
  }
  .workbench.command-workbench .workbench-grid.todo-task-deck > :is(.detail-panel, .archived-handoff-detail) {
    grid-area: 1 / 1;
  }
  .workbench.command-workbench .workbench-grid.todo-task-route > .todo-page { display: none; }
}

@container workbench-pane (max-width: 540px) {
  .workbench.command-workbench .todo-task-route > .detail-panel { padding-inline: 10px; }
  .workbench.command-workbench .todo-task-route > .detail-panel :is(.detail-handoff-box, .goal-workflow) {
    padding-inline: 0;
    border-inline: 0;
    border-radius: 0;
    background: transparent;
  }
  .workbench.command-workbench .todo-task-route > .detail-panel .handoff-row { padding-inline: 6px; }
  .workbench.command-workbench .todo-task-route > .detail-panel .handoff-snapshot { padding-inline: 0; }
  .workbench.command-workbench .todo-task-route > .detail-panel .handoff-row > summary > b { grid-column: 1 / -1; }
  .workbench.command-workbench .todo-task-route > .detail-panel .handoff-row > summary > span:first-of-type { grid-column: 1; }
  .workbench.command-workbench .todo-task-route > .detail-panel .handoff-row > summary > span:last-of-type {
    grid-row: 2;
    max-inline-size: 12ch;
    white-space: normal;
  }
  .workbench.command-workbench .todo-task-route > .detail-panel .goal-workflow { font-size: 13px; }
  .workbench.command-workbench .todo-task-route > .detail-panel .goal-workflow > .workflow-steps { padding-inline-start: 0; }
  .workbench.command-workbench .todo-task-route > .detail-panel .workflow-steps > li { padding-inline: 2px; border-inline: 0; }
  .workbench.command-workbench .todo-task-route > .detail-panel .delivery-review :is(.delivery-review-summary, .delivery-review-evidence, .delivery-review-decision) {
    padding-inline: 8px;
  }
  .workbench.command-workbench .todo-task-route > .detail-panel .delivery-review .delivery-review-summary {
    grid-template-columns: minmax(0, 1fr);
    gap: 6px;
  }
  .workbench.command-workbench .todo-task-route > .detail-panel .delivery-review :is(h5, h6) { font-size: 14px; }
  .workbench.command-workbench .todo-task-route > .detail-panel .delivery-review textarea { scroll-margin-block: 6px; }
  .workbench.command-workbench .todo-task-route > .detail-panel .workflow-delivery-next { padding-inline: 8px; }
  .workbench.command-workbench .todo-task-route > .detail-panel .delivery-review-evidence dd { margin-inline-start: 0; }
  .workbench.command-workbench .todo-task-route > .detail-panel :is(.workflow-delivery-files, .workflow-review-results) > li { padding-inline: 6px; }
}

@media (max-height: 400px) {
  @container workbench-pane (max-width: 1000px) {
    /* In a short single-pane view, let the toolbar scroll with the task. */
    .workbench.command-workbench > .workbench-grid.todo-task-deck {
      flex: 0 0 auto;
      grid-template-rows: auto;
    }
    .workbench.command-workbench .workbench-grid.todo-task-deck > :is(.todo-page, .detail-panel, .archived-handoff-detail) {
      max-height: none;
      overflow: visible;
      scrollbar-gutter: auto;
    }
    .workbench.command-workbench .todo-task-route > .detail-panel > .todo-sticky-detail-head,
    .workbench.command-workbench .todo-task-route > .archived-handoff-detail > .todo-sticky-detail-head {
      position: static;
    }
    .workbench.command-workbench .todo-task-route > .detail-panel > .todo-sticky-detail-head::before { display: none; }
  }
}
`;
