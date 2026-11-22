# MXC synthetic validation candidate

This is a standalone source candidate. It does not change the workbench host, grants, model runner, UI, package manifests, or built artifacts.

Preview the fixed backend and package assets without importing the SDK or creating a sandbox:

```powershell
node plugins/dsh-workbench/scripts/mxc-synthetic-validation.mjs --plan --sdk-root "F:\path\to\downloaded\package"
```

`--sdk-root` must be the extracted `@microsoft/mxc-sdk` package root. The candidate checks package name/version and native assets for the current OS/architecture. Windows maps to `processcontainer`, macOS to `seatbelt`, and Linux to `bubblewrap`. The downloaded 1.0.1 package has no macOS x64 native assets, so that target is rejected.

Real execution requires standalone Node.js 24 or newer; Electron-as-Node is rejected to avoid launching an Electron app as the fixture workload. On Windows, only the checked Node 24.21+ and 26.8+ lines are accepted until other nativeIO combinations are verified. Planning remains available on older Node versions.

After separate review and authorization, `--run-synthetic` invokes only the SDK's public `v1.run(request, { telemetry: { enabled: false } })`. It creates one unique directory under the system temp directory with a seed, an output directory, and an adjacent denied directory. It captures SDK warnings and checks the nonce-bearing workload result plus parent-side file readback, then removes only that owned temp directory. It refuses missing SDK dependencies and a non-empty `MXC_FFI_DIR`; it never installs dependencies or falls back to host `spawn`.

The fixture requests deny-by-default egress and ingress (including host loopback), disabled UI, no clipboard, no input injection, explicit environment values, and a fixed 30-second timeout. Network, cancellation/kill, backend tier, and native isolation acceptance remain untested. Even a successful synthetic run is protocol evidence only and is not production isolation proof.

The focused Vitest file uses an injected fake SDK only; it does not import MXC, load native code, or create an MXC sandbox.
