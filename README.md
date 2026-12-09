# Kanakku

A spreadsheet app compatible with Excel files: a Rust engine (calculation, file formats, PivotTables,
large data tables) with a TypeScript UI, packaged as a desktop app with Tauri.

## Build

Needs Rust (see `rust-toolchain.toml`) and Node.js.

```sh
npm install
cargo build --release -p desktop
```

The browser version of the UI runs from the repo root: `python3 -m http.server 8000`, then open
http://localhost:8000.

## Licence

Dual-licensed under MIT or Apache-2.0, at your option. Bundled third-party files are listed in
`THIRD_PARTY.md`.
