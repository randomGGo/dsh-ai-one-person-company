# Non-canvas control sizing checks

The UI keeps the existing dark palette and fixed control typography. Wider windows add space rather than enlarging form controls: editing/creation forms stop at 960px, ordinary grid action buttons use their content width, and narrow windows use a single-column Agent form with 44px inputs. Card lists and the relationship canvas remain fluid. User zoom is not disabled.

Run the isolated browser regression from this plugin directory:

```powershell
$env:UI_TEST_OUTPUT = '<temporary evidence directory>'
# Optional when testing in a worktree using another checkout's installed dependencies:
$env:UI_TEST_DEPENDENCY_ROOT = '<checkout containing node_modules>'
$env:UI_TEST_BROWSER = '<installed Chromium-compatible browser executable>'
# Optional previous interface.css for before/after canvas style parity:
$env:UI_BASELINE_CSS = '<baseline interface.css>'
node scripts/test-ui-sizing.mjs
```

The test bundles the actual client with an in-memory synthetic adapter. It blocks browser network requests and does not run a Host, model, archive reader, database server, or production write. Screenshots and measurements are written only to the specified evidence directory. It checks 390/640/960/1280/1920/2560 widths, CSS zoom at 125%, no horizontal form overflow, repeated draft/cancel, permission details, reduced motion and canvas geometry/style parity. The browser profile is isolated under that evidence directory and the browser is closed after the run.

This does **not** prove actual DSH/React 18 rendering, OS DPI behavior, backend operations or formal installation. Final integration needs the project's normal DSH build/check and approved runtime verification. CSS zoom here is a layout stress check, not a claim to have changed the user's OS or browser zoom setting.

Canvas parity is reported separately: without UI_BASELINE_CSS, or when its normalized text equals the candidate, status is skipped and no parity pass is listed. Independent baselines record source path plus exact UTF-8 SHA-256 of both CSS texts; status becomes passed only after settled geometry comparison. Use a baseline extracted from a named Git commit and preserve that commit alongside the evidence. Pure evidence-state checks: node --test scripts/ui-baseline-evidence.test.mjs. Browser reruns should be scheduled when the user is not gaming or otherwise sensitive to test load.
