# 3GP to MP4 converter

A static web page that converts 3GP/3G2 videos to MP4 inside the visitor's browser using FFmpeg compiled to WebAssembly ([ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm)). Videos are never uploaded: the page has no backend and its Content Security Policy only allows requests to its own origin.

## Run locally

Browsers block the converter on `file://` pages, so serve the folder:

```sh
python3 -m http.server 8000
```

Then open <http://localhost:8000>.

## Security

- No third-party requests: fonts and FFmpeg are served from this repository.
- Strict CSP (`default-src 'none'`, scripts, styles, fonts and workers from the same origin only, `media-src blob:` for the preview) with Trusted Types enforced.
- `Referrer-Policy: no-referrer`, no cookies, no storage, no analytics.
- The vendored FFmpeg files are unmodified copies of the npm releases listed below.

## Third-party components

| Path | Component | Licence |
|---|---|---|
| `lib/ffmpeg/` | [`@ffmpeg/ffmpeg`](https://www.npmjs.com/package/@ffmpeg/ffmpeg/v/0.12.15) 0.12.15 (ESM build) | MIT |
| `lib/core/` | [`@ffmpeg/core`](https://www.npmjs.com/package/@ffmpeg/core/v/0.12.10) 0.12.10 (ESM build) | GPL-2.0-or-later; source at <https://github.com/ffmpegwasm/ffmpeg.wasm> and <https://ffmpeg.org> |
| `fonts/` | [Archivo](https://github.com/Omnibus-Type/Archivo) by the Archivo Project Authors | SIL Open Font License 1.1 (`fonts/OFL.txt`) |
