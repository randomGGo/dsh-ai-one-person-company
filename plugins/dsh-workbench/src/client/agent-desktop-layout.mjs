export const AGENT_DESKTOP_LAYOUT_CSS = `
/* Desktop DSH: the roster adapts to the content pane, not the monitor. */
.workbench .agent-management .agent-desktop-heading { max-inline-size: 1248px; margin-block-end: 4px; }
.workbench .agent-management .agent-desktop-roster {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(280px, 100%), 1fr));
  gap: 14px;
  max-inline-size: 1248px;
  align-items: stretch;
}
.workbench .agent-management .agent-desktop-member {
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto 1fr;
  align-items: start;
  max-inline-size: 360px;
  padding: 16px;
  overflow: visible;
}
.workbench .agent-management .agent-desktop-member::before { display: none; }
.workbench .agent-desktop-member .agent-management-name-row { flex-direction: row; align-items: start; }
.workbench .agent-desktop-member .agent-management-name-row > b {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  white-space: normal;
  overflow-wrap: anywhere;
}
.workbench .agent-desktop-member .agent-management-status { flex: 0 0 auto; }
.workbench .agent-desktop-member .agent-desktop-duty {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.workbench .agent-desktop-member-actions {
  align-self: end;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: 8px;
}
.workbench .agent-desktop-member-actions .agent-management-cards { grid-column: 1; min-inline-size: 0; }
.workbench .agent-desktop-member-actions .button { grid-column: 2; justify-self: end; inline-size: auto; }
.workbench .agent-desktop-create .agent-desktop-skill-import { grid-column: 1 / -1; }
.workbench .agent-desktop-organization-fields { display: grid; gap: 12px; padding-block-start: 12px; }
.workbench .agent-desktop-organization-fields > label { display: grid; gap: 4px; }
.workbench .agent-management-editor .agent-management-form > .agent-management-duty textarea { min-block-size: 4lh; resize: vertical; }


.workbench .agent-management .agent-management-editor { inline-size: min(100%, 900px); box-sizing: border-box; }
.workbench .agent-management .agent-management-form .agent-desktop-draft-actions {
  position: sticky;
  inset-block-start: 0;
  z-index: 2;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  background: #102733;
  border-block-end: 1px solid #2d5264;
  margin: 0;
  padding-block: 6px;
}
.workbench .agent-management .agent-management-form :is(input:not([type="checkbox"], [type="radio"], [type="color"]), textarea, select) {
  box-sizing: border-box;
  min-inline-size: 0;
  scroll-margin-block-start: 60px;
}
.workbench .agent-management .agent-management-form :is(input:not([type="checkbox"], [type="radio"], [type="color"]), select) {
  inline-size: min(100%, 360px);
}
.workbench .agent-management .agent-management-form textarea { inline-size: min(100%, 640px); }
.workbench .agent-management .agent-desktop-draft-actions .button { inline-size: auto; }
`
