# Third-party components

Every dependency shipped with or linked into the product is listed here with its licence. CI checks the Rust
crates (`cargo deny check licenses`) and the npm packages (licence checker), and both fail on anything outside
the allowlist in [docs/adr/0008-licensing.md](docs/adr/0008-licensing.md).

| Component | Version | Licence | Used by | Notes |
|---|---|---|---|---|
| *(none yet)* | | | | Generated lists replace this table once the workspace has dependencies (M1 task 1.6) |

Approved in principle (OPEN_QUESTIONS.md Q21): **Pyodide**, unmodified, MPL-2.0, for in-browser Python
(M10). It is recorded when added.

The **v0 prototype** (`legacy/`) has no third-party runtime dependencies. Its optional Electron wrapper
(`legacy/package.json`) uses Electron (MIT) and electron-builder (MIT) at build time only.
