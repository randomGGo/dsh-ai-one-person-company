export const todoSplitLayout = `
.workbench.command-workbench:has(> .todo-task-deck) { container: todo-workbench / inline-size; }
.workbench.command-workbench > .workbench-grid.todo-task-deck {
  display: grid;
  grid-template-columns: minmax(360px, min(42%, 640px)) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  gap: var(--wb-space-component, 12px);
  min-height: 0;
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
.workbench.command-workbench .workbench-grid.todo-task-deck > :is(.detail-panel, .archived-handoff-detail, .todo-task-empty-pane) {
  grid-area: 1 / 2;
  box-sizing: border-box;
  min-height: 0;
  min-width: 0;
  max-height: 100%;
  overflow-y: auto;
  overscroll-behavior-y: contain;
}
.workbench.command-workbench .todo-task-empty-pane {
  align-content: start;
  padding: var(--wb-space-panel, 16px);
  background: #101b27;
  border: 1px solid #273849;
  border-radius: 10px;
  color: #aabac8;
}
.workbench.command-workbench .todo-task-empty-pane h2 { margin: 0 0 6px; color: #dae7ef; font-size: 16px; }
.workbench.command-workbench .todo-task-empty-pane p { margin: 0; max-inline-size: 60ch; }
.workbench.command-workbench .todo-task-deck .workspace-task-row[aria-current="true"] {
  box-shadow: inset 0 0 0 1px #78b9bf;
  background: #182d38;
}
.workbench.command-workbench .todo-task-deck .todo-task-queue { min-width: 0; }
.workbench.command-workbench .todo-task-route > .detail-panel:not(:has(.editor)) .detail-head h2 { max-width: none; }
/* Keep prose local on ultrawide displays without narrowing either pane or controls. */
.workbench.command-workbench .todo-task-route > .detail-panel :is(.task-current-summary, .execution-error) > p {
  max-inline-size: 72ch;
  overflow-wrap: anywhere;
}
@container todo-workbench (max-width: 1000px) {
  .workbench.command-workbench > .workbench-grid.todo-task-deck {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
    flex: 1 1 auto;
  }
  .workbench.command-workbench .workbench-grid.todo-task-deck > .todo-task-empty-pane { display: none; }
  .workbench.command-workbench .workbench-grid.todo-task-deck > :is(.detail-panel, .archived-handoff-detail) {
    grid-area: 1 / 1;
  }
  .workbench.command-workbench .workbench-grid.todo-task-route > .todo-page { display: none; }
}
`;
