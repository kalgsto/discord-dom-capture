# Discord DOM Scroll Capture

A zero-API, zero-token Tampermonkey / Violentmonkey userscript for Discord Web (`discord.com`, `ptb.discord.com`, `canary.discord.com`) that captures visible server and DM messages directly from the live DOM as you scroll and exports AI-ready Markdown and self-contained offline HTML archives.

## Why Zero-API?

- **No Discord API calls, tokens, or network requests** (`@grant none`, zero `fetch`, `XMLHttpRequest`, or `WebSocket` usage).
- Captures strictly what Discord Web renders on screen as you scroll through a channel or DM.
- Built-in client-side secret redaction masks common credentials (API keys, JWTs, AWS keys, webhooks, private keys) before export.

## Features

- **Dual Export Formats:**
  - **Markdown (`.md`)** — Clean, AI-ready transcript with message headers (`### Author (YYYY-MM-DD HH:MM)`), nested Discord headings (`####`–`######`), reply quotes, embeds, attachment links, reactions, and uniform CRLF line endings.
  - **Offline HTML (`.html`)** — True-to-Discord single-file archive with Onyx / Ash / Light themes, Compact / Cozy density toggle, live search, author filter, jump-to-reply navigation, clickable Discord message/profile/channel links, role colors and gradients, animated reactions, lazy-loaded media, keyboard accessibility, mobile responsiveness, and grayscale-safe print styles.
- **Direct Folder Drop (Optional):** Uses the browser File System Access API when supported to write timestamped captures (plus a rolling `LATEST_DISCORD.md`) directly into a chosen local folder, with standard browser downloads as fallback.
- **Resilient Capture HUD:** Draggable Shadow DOM panel with live message count, Pause/Resume, Restore Last Drop, Reset, and persistent per-server channel/user link caching in IndexedDB.

## Installation

1. Install [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/) in your browser.
2. Open the raw script URL to trigger one-click installation:
   - `https://raw.githubusercontent.com/kalgsto/discord-dom-capture/main/discord-dom-capture.user.js`
3. Reload Discord Web (`https://discord.com/channels/...`).

## Usage

1. Click the floating **DOM Capture** pill in Discord Web to expand the panel.
2. Click **Start** (or resume an existing capture) and scroll through the messages you want to archive.
3. Click **Drop** (or **Export MD** / **Export HTML**) to save the Markdown and offline HTML files.
4. Open the `.html` file in any browser for an offline, searchable Discord-style reader, or feed the `.md` file directly into your notes or AI tools.

## Notes on Discord Media Links

Discord attachment CDN URLs include time-limited signatures. Exported HTML archives include an automatic expired-media fallback handler and retain direct permalinks back to the original Discord messages.

## License

MIT License — see [LICENSE](LICENSE).
