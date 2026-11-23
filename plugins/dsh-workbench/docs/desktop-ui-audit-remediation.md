# Desktop workbench: audit remediation checklist

This is a development checkpoint, not a release or host validation record. The reviewed UI baseline is commit fec3c4c. The DSH plugin targets desktop windows, split panes and desktop zoom; phone and tablet layouts are out of scope.

1. [ ] Fix overlapping handoff controls in the desktop grid; verify element and focus-ring bounds at 1366, 2560 and 3840 CSS pixels and in the supported narrow DSH content pane. Keep selected card and draft when choosing a responsible member. Saving a task must not start it.
2. [ ] Distinguish execution, review, acceptance and permission states; surface the next action and preserve explicit approvals, retry guards, draft protection and conflict handling. Separate loading, empty, unavailable and recoverable errors.
3. [ ] Make creation and editing keyboard-reachable: focus the new form or preview, restore focus on cancellation, retain dirty-draft safeguards and verify narrow desktop detail navigation.
4. [ ] Simplify duplicated filters, headings and card affordances without losing state access. Keep the relationship canvas, list alternatives, status semantics and keyboard access.
5. [ ] Put members before creation tools, align member-card actions and group optional inputs with summaries. Keep template preview, saving and permission approval separate.
6. [ ] Group settings and secondary actions by capability; retain archive-root confirmation, update-source and compatibility checks, offline import and rollback.

Relevant surfaces: [Workbench](../src/client/Workbench.jsx), [handoff composer](../src/client/HandoffComposer.jsx), [workspace pages](../src/client/WorkspacePages.jsx), [Agent management](../src/client/AgentManagement.jsx), [task deliverables](../src/client/TaskDeliverablesPanel.jsx), and [UI sizing checks](ui-sizing-check.md).

Use synthetic preview and targeted automated tests, then run applicable build and check commands. Actual DSH integration, host permission flows and live task execution require separate verification; this checklist does not authorize them.
