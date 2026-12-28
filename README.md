# GHA++

A Chrome extension to make Github actions easier to use in the browser!

## Screenshots

### Sidebar PR & workflow links, collapsible groups, and command highlighting
![GHA++ overview with sidebar PR and workflow links, collapsible groups, and command highlighting](docs/screenshots/overview.png)

### Relative timestamps and sticky scroll-to-top header
![Relative step-start timestamps with sticky job header and scroll-to-top bar](docs/screenshots/relative-timestamps.png)

### Fullscreen log viewer for large logs and scoped Cmd+F
![Fullscreen modal log viewer for multi-range logs](docs/screenshots/fullscreen-dialog.png)

### Auto-expanded failures, error directives, and ANSI colors
![Auto-expanded failing step with error highlighting](docs/screenshots/failure-steps.png)

<details>
<summary>More screenshots (large-log banner &amp; ANSI color palette)</summary>

![Large log tail banner opening fullscreen](docs/screenshots/large-log-banner.png)
![ANSI 16-color, 256-color, and 24-bit truecolor support](docs/screenshots/ansi-colors.png)

</details>

## Features

- Non-virtualized rendering of the logs. Virtualization is handled by the browser itself via `content-visibility: auto`.
- Browser-search works normally.
- Less smooth scrolling which makes the UI feel snappier.
- Eager & background log loading so you don't have to wait for 3 spinners (just 2 for now).
- Relative timestamps for showing timestamps!
- Full log viewer for huge logs (up to what your browser supports).
- Links to the PR for all job pages, not just those with ?pr= in the URL.

## Installing

Get the extension on the [Chrome Web Store](https://chromewebstore.google.com/detail/gha++/dhpdanpjfagcbfkjcblfeiicloajfbgc)!

Each commit on master also creates an extension zip. To install it:
 - Download the ZIP for a particular commit from the `Artifacts` section.
 - Unzip it.
 - Open `chrome://extensions` and click `Load Unpacked`.
 - Point it at the folder.

## Development

Most of the code was written with LLM support. If you're considering local development, I recommend this approach as well! All PRs do need actual human review; this is not a factory-style project.

Building:
```sh
npm run build                          # Build WASM & TypeScript
npm run check                          # Type-check without emitting files
npm run watch                          # Watch TypeScript changes only
cargo test --manifest-path wasm/Cargo.toml
```

Run a full build first. After editing Rust, run `npm run build:wasm` or the full
build again. After rebuilding, reload the extension in `chrome://extensions`
and refresh the GitHub page. Generated files in `dist/` are not committed.

## Privacy and troubleshooting

For data handling and storage details, see the
[Privacy Policy](PRIVACY.md).

The extension does not dump log payloads or GitHub session/subscription values
to the console. Debug-mode WASM and panic stack traces remain available for
troubleshooting. A successful build verifies compilation, not live delivery
from GitHub.
