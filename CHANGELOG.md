# Changelog

All notable changes to this project will be documented in this file.

## [v2.0.1] - 2026-12-09

### Added
- Zero-API, zero-token Discord Web DOM scroll-capture userscript with floating Shadow DOM HUD and IndexedDB link caching.
- AI-ready Markdown (`.md`) export with uniform CRLF line endings, nested heading serialization (`H1`–`H3` to `####`–`######`), reply context, embeds, attachments, and reactions.
- Self-contained offline HTML (`.html`) archive viewer with Onyx/Ash/Light themes, Compact/Cozy toggle, search, author filtering, jump-to-reply, role color/gradient classes, keyboard navigation, mobile responsiveness, and print stylesheet.
- Built-in secret redaction across Markdown and HTML outputs, including metadata fields and JSON-key patterns.
- File System Access API folder drop support with standard download fallback and Restore Last Drop.

### Fixed
- Deduplicated role gradient/color styles and delegated avatar fallbacks to cut exported HTML size by ~45%+.
- Hardened HTML escaping, mention classification, lazy media loading, and light/print contrast ratios.
