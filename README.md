# Psalm101

Chromium browser extension that filters explicit and suggestive images and video frames on your device before they display.

- **Local only:** Evaluates images and video frames inside your browser using WebGPU, WebNN, or WebAssembly. No images, video frames, URLs, or telemetry leave your device.
- **Hidden before paint:** Keeps images hidden while preserving page layout until approved. Plays readable videos through a short pre-buffered overlay with synced audio and instant pause.
- **Four strictness levels:** *Very strict*, *Strict*, *Moderate*, and *Relaxed*. Changing levels updates open tabs without reloading.
- **Video switch and parent lock:** Turn video filtering off on slower computers, lock settings with a local password, or manage settings via browser enterprise policy (`managed_schema.json`).

## Install

### Chrome Web Store (Chrome, Brave, Edge, Arc)

Install from the [Chrome Web Store](https://chromewebstore.google.com/detail/psalm101/jcdledkkcdnfihicnjgbgedohaghbmcc).

### Manual install from GitHub Releases

1. Download and unzip the latest release ZIP from **GitHub Releases**.
2. Open `chrome://extensions` (or `brave://extensions` or `edge://extensions`).
3. Turn on **Developer mode**, click **Load unpacked**, and select the unzipped folder.
4. Pin **Psalm101** to the toolbar and choose a strictness level.

## How it covers web pages

| Media type | Handling |
|---|---|
| `<img>`, `srcset` / `<picture>`, lazy-loaded, `data:` / `blob:`, cross-origin SVGs, `<iframe>` | Hidden before paint until classified locally. |
| `<video>` (same-origin, CORS, MSE such as YouTube) | Pre-buffered ~0.4 s behind live (up to 1.4 s on slower hardware). Checks ~5 frames per second and shows frames only when surrounding checks are clean. Pauses immediately without draining the buffer. Can be turned off with **Filter video**. |
| CSS `background-image` | Checked by URL as elements scroll into view. Flagged backgrounds are removed. |
| `<canvas>`, unreadable cross-origin `<video>`, unverified CSS backgrounds | Checked with visible-tab capture only when these elements are on screen. |
| DRM video (such as Netflix) | Browser extensions cannot read DRM video. Use the streaming service's own parental controls. |

## Model and licenses

| Component | License |
|---|---|
| Extension source code | Apache-2.0 |
| Classifier — accurate (`models/accurate.fp16.onnx`, fine-tuned from Google `SigLIP2-B/16 @256`) | Apache-2.0 |
| Classifier — fast FP32 fallback (`models/fast.fp32.onnx`, fine-tuned from Microsoft `TinyViT-5M @224` / `timm`) | MIT / Apache-2.0 |
| Runtime (`vendor/`, ONNX Runtime Web `1.30.0`) | MIT |

See [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt) for full third-party notices.

## Build and release from source

Large binary assets (`accurate.fp16.onnx`, `fast.fp32.onnx`, and `ort-wasm-simd-threaded.asyncify.wasm`) are attached to GitHub Releases rather than tracked in git.

```bash
make fetch-assets   # download model weights and ONNX WASM from the latest GitHub Release
make bundle         # validate, build CWS ZIP + SHA-256, and refresh dist/Psalm101-extension/
make unpacked       # alias for make bundle (load dist/Psalm101-extension/ via Load unpacked)
```

To publish a new release:

```bash
make release                          # auto-bump patch if current tag exists, commit, bundle, push, and create GitHub Release
make release BUMP=minor               # bump minor version (e.g. 0.3.1 -> 0.4.0)
make release NEW_VERSION=1.0.0        # set an explicit version
make release DRY_RUN=1                # preview without changing git or publishing
```

Pass `NOTES="..."` or `NOTES_FILE=...` for custom release notes; otherwise GitHub generates them automatically.

## Documentation

- **Privacy Policy:** [docs/privacy.html](docs/privacy.html)
- **Chrome Web Store Permission Justifications & Reviewer Notes:** [docs/cws-justifications.md](docs/cws-justifications.md)
