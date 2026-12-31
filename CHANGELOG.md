# Changelog

All notable changes to GHA++ are documented in this file.

## [0.2.1] - 2026-12-31

### Changed
- **Performance improvements for large log loads** ([#23](https://github.com/mikekap/ghaplusplus/pull/23), [#25](https://github.com/mikekap/ghaplusplus/pull/25)): abort oversized front probes after reading headers, cache the resolved Azure Blob SAS URL to skip redundant redirects, split 2 MiB ranges into 4 × 512 KiB parallel requests, and bypass Chromium's HTTP cache (`no-store`) to avoid sparse cache lock stalls.
- **Faster initial page startup & rendering** ([#24](https://github.com/mikekap/ghaplusplus/pull/24), [#25](https://github.com/mikekap/ghaplusplus/pull/25)): seed initial job steps from GitHub's SSR `<check-step>` elements, mount before `DOMContentLoaded` as soon as the log container finishes parsing, share one pre-warmed `worker-host` iframe with a continuously replenished standby WASM worker, and defer offscreen log chunks across animation frames for faster first paint.

### Fixed
- **Accurate `↓ End` scrolling with `content-visibility: auto`** ([#25](https://github.com/mikekap/ghaplusplus/pull/25)): keep the last two chunks out of `content-visibility: auto` and align wrap-column padding with CSS so jumping to the bottom lands on the true end even on heavily wrapped logs.
- **Live step earlier-logs notice in fullscreen dialog** ([#26](https://github.com/mikekap/ghaplusplus/pull/26)): clarify that earlier logs become available once an in-progress step completes instead of attempting reverse pagination on live steps.

## [0.2.0] - 2026-12-27

### Added
- **Fullscreen log dialog** ([#13](https://github.com/mikekap/ghaplusplus/pull/13)): open any step log in a native modal dialog (`⤢ Fullscreen`) with automatic scroll-up pagination for logs over 2 MiB, scroll anchoring on prepend, `Home`/`End` (`Fn+Left`/`Fn+Right`) and `↑ Top`/`↓ End` navigation, live `Follow` support, and dialog-scoped native `Cmd+F` / `Ctrl+F`.
- **Collapsible log groups** ([#7](https://github.com/mikekap/ghaplusplus/pull/7)): support `##[group]` / `##[endgroup]` (and `[group]` / `[endgroup]`) collapsible sections while preserving original line numbers.
- **GitHub Actions directive styling** ([#12](https://github.com/mikekap/ghaplusplus/pull/12)): parse and color `[command]` / `##[command]`, `[section]`, `[verbose]`, and `##[error]`, `##[warning]`, `##[notice]`, `##[debug]`, `##[info]` log directives.
- **Sidebar links section** ([#10](https://github.com/mikekap/ghaplusplus/pull/10)): add a `Links` section above GitHub's `Run details` with direct links to the associated pull request and workflow.
- **Sticky job header & scroll-to-top bar** ([#5](https://github.com/mikekap/ghaplusplus/pull/5), [#6](https://github.com/mikekap/ghaplusplus/pull/6), [#9](https://github.com/mikekap/ghaplusplus/pull/9)): keep the job header sticky on scroll, move log controls (`Follow`, `Show timestamps`, `View raw logs`) into the header, hide GitHub's redundant check-run toolbar, and swap the parent link for a full-width `↑ Scroll to top` bar while scrolled.

### Changed
- **Job-level sticky Follow** ([#8](https://github.com/mikekap/ghaplusplus/pull/8)): default to following active live jobs, pin the active step's bottom edge synchronously before paint, cancel only when scrolling the bottom edge out of view, and re-engage when scrolling back to the bottom.
- **Relative step-start timestamps** ([#10](https://github.com/mikekap/ghaplusplus/pull/10)): display timestamps relative to step start (`0s`, `5s`, `1m 05s`, etc.) with the full RFC 3339 timestamp on hover, and retire the `GHA++ Loaded N steps.` banner.
- **Retire inline `↑ Prev` button** ([#13](https://github.com/mikekap/ghaplusplus/pull/13)): replace inline reverse pagination with a clickable banner at the top of truncated logs that opens the fullscreen dialog.
- **Optimized WASM build & error stack traces** ([#14](https://github.com/mikekap/ghaplusplus/pull/14)): build WASM with `--profiling` and `wasm-opt -O -g` (shrinking the `.wasm` binary from 4.5 MB to 1.55 MB while retaining demangled Rust function names) and return real JS `Error` objects with stack traces.
- **Direct Alive WebSocket client** ([#4](https://github.com/mikekap/ghaplusplus/pull/4)): replace the `MAIN`-world `SharedWorker` page bridge with a direct WebSocket client for GitHub's Alive service.

### Fixed
- **Native browser Find (`Cmd+F` / `Ctrl+F`)** ([#12](https://github.com/mikekap/ghaplusplus/pull/12)): prevent GitHub's hidden check-run search input from hijacking `Cmd+F` / `Ctrl+F`.
- **Empty live backscroll responses** ([#11](https://github.com/mikekap/ghaplusplus/pull/11)): treat HTTP 200 `{}` and empty bodies from `/backscroll` as empty logs instead of decode errors, and preserve already-received live lines.
- **Range-boundary line loss & error diagnostics** ([#1](https://github.com/mikekap/ghaplusplus/pull/1), [#8](https://github.com/mikekap/ghaplusplus/pull/8)): stitch lines split across 2 MiB range boundaries and include response bodies in log/backscroll error messages.
