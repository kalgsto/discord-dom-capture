<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/workflow-dark.svg">
  <img alt="Discord DOM Scroll Capture zero-API workflow diagram" src="assets/workflow-light.svg" width="100%">
</picture>

# Discord DOM Scroll Capture

Archive any Discord Web channel or DM without bots, tokens, or API calls. This browser userscript captures visible messages directly from the page as you scroll and exports both AI-ready Markdown and a searchable offline HTML reader.

## Why Zero-API?

- **Zero network requests or tokens:** Runs with `@grant none` and makes zero `fetch`, `XMLHttpRequest`, or `WebSocket` calls.
- **Strictly what you see:** Captures only the messages Discord Web renders on screen while you scroll.
- **Built-in secret redaction:** Masks common credentials (API keys, JWTs, AWS keys, webhooks, and private keys) locally before export.

## Key Features

- **AI-Ready Markdown (`.md`):** Clean transcript with `### Author (YYYY-MM-DD HH:MM)` headers, nested headings, reply quotes, embeds, attachments, reactions, and CRLF line endings.
- **True-to-Discord Offline HTML (`.html`):** Single-file archive with Onyx, Ash, and Light themes, Compact/Cozy toggle, live search, author filter, jump-to-reply links, role colors, animated reactions, expired-CDN fallback, and grayscale-safe print CSS.
- **Direct Folder Drop:** Writes timestamped files (plus `LATEST_DISCORD.md`) directly to a chosen local folder via the File System Access API, with standard browser downloads as fallback.
- **Resilient Shadow DOM HUD:** Draggable panel with live message counter, Pause/Resume, Restore Last Drop, Reset, and persistent IndexedDB channel/user link caching.

## Installation

1. Install [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
2. Open the raw script link for 1-click install:
   - **[Install Discord DOM Scroll Capture (`v2.0.1`)](https://raw.githubusercontent.com/RealFearTheReaper/discord-dom-capture/main/discord-dom-capture.user.js)**
3. Reload Discord Web (`discord.com`, `ptb.discord.com`, or `canary.discord.com`).

## Usage

1. Click the floating **DOM Capture** pill to open the panel.
2. Click **Start** and scroll through the messages you want to save.
3. Click **Drop** (or **Export MD** / **Export HTML**) to save your files.
4. Open the `.html` file in any browser to browse offline, or feed the `.md` file into your notes or AI tools.

## Note on Discord Media Links

Discord attachment CDN URLs expire over time. Exported HTML archives include an automatic expired-media fallback and preserve direct links back to the original Discord messages.

## License

MIT License. See [LICENSE](LICENSE).
