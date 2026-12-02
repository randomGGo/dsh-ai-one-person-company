export const AGENT_DESKTOP_LAYOUT_CSS = `
/* Desktop DSH: the roster adapts to the content pane, not the monitor. */
.workbench .agent-management .agent-desktop-heading { max-inline-size: 1120px; margin-block-end: 4px; }
.workbench .agent-management .agent-desktop-roster {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(298px, 100%), 1fr));
  gap: var(--wb-space-section, 16px);
  max-inline-size: 1120px;
  align-items: stretch;
}
.workbench .agent-management .agent-desktop-member {
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto 1fr;
  align-items: start;
  gap: 8px;
  max-inline-size: 360px;
  padding: 12px 14px;
  overflow: visible;
}
.workbench .agent-management .agent-desktop-member::before { display: none; }
.workbench .agent-desktop-member .agent-management-summary { gap: 5px; }
.workbench .agent-desktop-member .agent-management-name-row { flex-direction: row; align-items: start; }
.workbench .agent-desktop-member .agent-management-name-row > b {
  white-space: normal;
  overflow-wrap: anywhere;
}
.workbench .agent-desktop-member .agent-management-status { flex: 0 0 auto; }
.workbench .agent-desk-member-number { color: var(--agent-desk-muted); overflow-wrap: anywhere; }
.workbench .agent-desktop-member .agent-desktop-duty {
  display: -webkit-box;
  min-block-size: 0;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.workbench .agent-desktop-member-actions {
  align-self: end;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
}
.workbench .agent-desktop-member-actions .agent-management-cards { flex: 1 1 auto; min-inline-size: 0; }
.workbench .agent-desktop-member-actions .agent-management-cards[open] { flex-basis: 100%; }
.workbench .agent-management-cards > ul { display: grid; gap: 8px; margin: 4px 0 0; padding: 0; list-style: none; }
.workbench .agent-management-card-link small { display: block; color: var(--agent-desk-muted); font-size: 12px; }
.workbench .agent-desktop-member-buttons {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 4px;
  margin-inline-start: auto;
  max-inline-size: 100%;
}
.workbench .agent-desktop-create .agent-desktop-skill-import { grid-column: 1 / -1; }
.workbench .agent-preset-import > p { margin-block: var(--wb-space-group, 8px) 0; }
.workbench .agent-preset-import > p:empty { margin: 0; }
.workbench .agent-preset-read-feedback:has(> p:not(:empty)) { margin-block-start: var(--wb-space-group, 8px); }
.workbench .agent-preset-read-feedback > p { margin: 0; }
.workbench .agent-preset-draft-review { display: grid; min-inline-size: 0; gap: 6px; padding-block: 8px; border-block-end: 1px solid #344451; }
.workbench .agent-preset-draft-review p { margin: 0; overflow-wrap: anywhere; }
.workbench .agent-preset-draft-review p > small { display: block; margin-block-start: 4px; }
.workbench .agent-profile-skills:focus-visible { outline: 2px solid var(--wb-focus, #8ce4d8); outline-offset: 2px; }
.workbench .agent-permission-changes { min-inline-size: 0; overflow-wrap: anywhere; }
.workbench .agent-permission-changes > ul { display: grid; gap: 6px; margin: 6px 0 0; padding-inline-start: 1.1em; }
.workbench .agent-permission-changes li > small { display: block; color: var(--agent-desk-muted); }
.workbench .agent-desktop-organization-fields { display: grid; gap: 12px; padding-block-start: 12px; }
.workbench .agent-desktop-organization-fields > label { display: grid; gap: 4px; }
.workbench .agent-management-editor .agent-management-form > .agent-management-core-text textarea { min-block-size: 3lh; resize: vertical; }


.workbench .agent-management .agent-management-editor {
  /* Use the paired field measure for the editor frame; keep prose and controls bounded. */
  inline-size: min(100%, calc(720px + var(--wb-space-component, 12px) + 34px));
  margin-inline: auto;
  box-sizing: border-box;
}
.workbench .agent-management .agent-management-editor .agent-management-form {
  grid-template-columns: repeat(2, minmax(0, 360px));
  gap: var(--wb-space-component, 12px);
}
@media (max-width: 620px) {
  .workbench .agent-management .agent-management-editor .agent-management-form {
    grid-template-columns: minmax(0, 360px);
  }
  .workbench .agent-management .agent-management-editor .agent-management-form > * { grid-column: 1; }
}
.workbench .agent-management .agent-management-form .agent-desktop-draft-actions {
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
  scroll-margin-block-start: 12px;
}
.workbench .agent-management .agent-management-form :is(input:not([type="checkbox"], [type="radio"], [type="color"]), select) {
  inline-size: min(100%, 360px);
}
.workbench .agent-management .agent-management-form textarea { inline-size: min(100%, 640px); }
.workbench .agent-management .agent-desktop-draft-actions .button { inline-size: auto; }

/* Agent command desk; no change to the shared governance or approval states. */
.workbench .agent-management {
  --agent-desk-bg: var(--wb-command-surface, #111e2a);
  --agent-desk-raised: var(--wb-command-raised, #172634);
  --agent-desk-line: var(--wb-command-line, #344657);
  --agent-desk-text: var(--wb-command-text, #edf4f8);
  --agent-desk-muted: var(--wb-command-muted, #b5c5d1);
  --agent-desk-accent: var(--wb-command-accent, #8bccbf);
  row-gap: var(--wb-space-section, 16px);
}
.workbench .agent-management .agent-desktop-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-start;
  gap: 8px 16px;
  padding-block: 4px var(--wb-space-group, 8px);
  border-block-end: 1px solid var(--agent-desk-line);
}
.workbench .agent-management .agent-desktop-heading > div { flex: 1 1 380px; min-inline-size: 0; }
.workbench .agent-management .agent-desktop-heading h3 {
  color: var(--agent-desk-text);
  font-size: clamp(22px, 2vw, 30px);
  line-height: 1.2;
  margin: 3px 0 0;
}
.workbench .agent-management .agent-desk-kicker {
  color: var(--agent-desk-accent);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: .09em;
  margin: 0;
}
.workbench .agent-management .agent-desk-context,
.workbench .agent-management .agent-desk-create-heading p { color: var(--agent-desk-muted); margin: 5px 0 0; }
.workbench .agent-management .agent-desk-count {
  color: var(--agent-desk-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.workbench .agent-management .agent-desktop-heading .button-primary { flex: 0 0 auto; align-self: center; }
.workbench .agent-management .agent-desktop-member {
  background: var(--agent-desk-raised);
  border: 1px solid transparent;
  border-radius: 10px;
  box-shadow: none;
}
.workbench .agent-management .agent-desktop-member:focus-within { border-color: var(--agent-desk-accent); }
.workbench .agent-desktop-member .agent-management-name-row > b { color: var(--agent-desk-text); font-size: 16px; }
.workbench .agent-desktop-member .agent-management-status { border-color: transparent; }
.workbench .agent-desktop-member .agent-management-status.is-enabled { background: #243c3b; color: #bce9dd; }
.workbench .agent-desktop-member .agent-desktop-duty { color: var(--agent-desk-muted); line-height: 1.5; }
.workbench .agent-desktop-member .agent-desk-member-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  margin: 0;
  min-inline-size: 0;
  color: var(--agent-desk-muted);
  font-size: 12px;
  line-height: 1.45;
}
.workbench .agent-desktop-member .agent-desk-member-meta > div {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  align-items: baseline;
  gap: 4px;
  max-inline-size: 100%;
}
.workbench .agent-desktop-member .agent-desk-member-meta dt { color: var(--agent-desk-muted); }
.workbench .agent-desktop-member .agent-desk-member-meta dd {
  min-inline-size: 0;
  margin: 0;
  color: var(--agent-desk-text);
  overflow-wrap: anywhere;
}
.workbench .agent-desktop-member-actions .agent-desk-card-empty {
  align-self: center;
  color: var(--agent-desk-muted);
  font-size: 12px;
}
.workbench .agent-desktop-member-actions {
  min-inline-size: 0;
  padding-block-start: 9px;
  border-block-start: 1px solid var(--wb-quiet-line, #2b333c);
}
.workbench .agent-management .agent-desktop-member-buttons .button {
  color: var(--agent-desk-text);
  background: transparent;
  border-color: transparent;
  min-block-size: 32px;
  padding-inline: 7px;
  font-size: 13px;
}
.workbench .agent-management .agent-desktop-member-buttons .button:not(:disabled):hover { background: var(--agent-desk-bg); border-color: var(--agent-desk-line); }
.workbench .agent-desktop-member-actions summary { padding-block: 6px; color: var(--agent-desk-muted); overflow-wrap: anywhere; }
.workbench .agent-management .agent-desk-tools {
  display: grid;
  gap: 0;
  max-inline-size: 900px;
  border-block-start: 1px solid var(--agent-desk-line);
  padding-block-start: 9px;
}
.workbench .agent-management .agent-desk-tools > h4 {
  color: var(--agent-desk-muted);
  font-weight: 650;
  font-size: 13px;
  margin: 0;
  padding-block: 6px 8px;
}
.workbench .agent-management .agent-desk-tools > details {
  margin: 0;
  padding: 3px 0;
  background: none;
  box-shadow: none;
  border: 0;
  border-radius: 0;
  border-block-start: 1px solid var(--agent-desk-line);
}
.workbench .agent-management .agent-desk-tools > details > summary {
  color: var(--agent-desk-text);
  padding: 8px 4px;
  border-radius: 4px;
}
.workbench .agent-management .agent-desk-tools > details[open] > summary { color: var(--agent-desk-accent); }
.workbench .agent-management .agent-desktop-create,
.workbench .agent-management .agent-management-editor {
  background: var(--agent-desk-bg);
  border-color: var(--agent-desk-line);
  box-shadow: none;
}
.workbench .agent-management .agent-desktop-create { border: 1px solid var(--agent-desk-line); border-radius: 12px; padding: var(--wb-space-section, 16px); }
.workbench .agent-management .agent-desk-create-heading { grid-column: 1 / -1; }
.workbench .agent-management .agent-desk-create-heading h4 { color: var(--agent-desk-text); margin: 0; font-size: 17px; }
.workbench .agent-desktop-create-actions { display: flex; flex-wrap: wrap; gap: var(--wb-space-group, 8px); }
.workbench .agent-preset-preview-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--wb-space-group, 8px) var(--wb-space-component, 12px);
}
.workbench .agent-preset-preview-heading > h4 {
  min-inline-size: 0;
  margin: 0;
  overflow-wrap: anywhere;
  scroll-margin-block-start: var(--wb-space-component, 12px);
}
.workbench .agent-preset-export-preview {
  margin-block-start: var(--wb-space-group, 8px);
  padding: var(--wb-space-component, 12px);
  border: 1px solid var(--agent-desk-line);
  border-radius: 8px;
  overflow-wrap: anywhere;
}
.workbench .agent-preset-export-preview dd {
  margin: 0 0 var(--wb-space-group, 8px);
  white-space: pre-wrap;
}
.workbench .agent-desktop-create > :is(.agent-desktop-create-actions, .agent-desktop-create-assistant) { grid-column: 1 / -1; min-inline-size: 0; }
.workbench .agent-desktop-create .agent-creation-assistant {
  min-inline-size: 0; padding-block-start: var(--wb-space-component, 12px); border-block-start: 1px solid var(--agent-desk-line);
}
.workbench .agent-creation-assistant h3 { scroll-margin-block: var(--wb-space-component, 12px); }
.workbench .agent-management .agent-management-form .agent-desktop-draft-actions {
  background: var(--agent-desk-bg);
  border-block-end-color: var(--agent-desk-line);
}
.workbench .agent-management-form > :is(.agent-discard-draft, .agent-edit-save-feedback, .agent-model-draft-note) {
  grid-column: 1 / -1;
  margin: 0;
}
.workbench .agent-management .agent-draft-return { justify-self: start; min-height: 32px; }
.workbench .agent-management .agent-model-settings {
  display: grid;
  gap: var(--wb-space-component, 12px);
  min-inline-size: 0;
}
.workbench .agent-management :is(.agent-model-settings, .agent-management-editor-heading) > h4 {
  scroll-margin-block: var(--wb-space-component, 12px);
}
.workbench .agent-management .agent-roster-search {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: 8px 12px;
  max-inline-size: 1120px;
}
.workbench .agent-management .agent-roster-search label {
  display: grid;
  gap: 4px;
  min-inline-size: 0;
  flex: 0 1 14rem;
  color: var(--agent-desk-muted);
}
.workbench .agent-management .agent-roster-search :is(input, select) { inline-size: 100%; min-block-size: 40px; }
.workbench .agent-management .agent-roster-search .button { align-self: end; min-block-size: 40px; }
.workbench .agent-management .agent-roster-search [role="status"] { padding-block-end: 8px; color: var(--agent-desk-muted); }
.workbench .agent-management .agent-roster-search [role="status"]:empty { position: absolute; }
.workbench .agent-management :is(button, summary, h4[tabindex]):focus-visible {
  outline: 2px solid var(--agent-desk-accent);
  outline-offset: 2px;
}
`
