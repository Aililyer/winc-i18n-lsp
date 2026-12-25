# Changelog

## 0.1.0

- Initial release.
- Inline translation hints (`textDocument/inlayHint`) for Vue (`<template>` + `<script>`), TypeScript, JavaScript, and TSX.
- Multi-language hover preview (`textDocument/hover`), go-to-definition (`textDocument/definition`), missing key diagnostics, and scoped key completion.
- Automatic compatibility with `.winc/i18n.json` and `.vscode/settings.json` (`i18n-mage.*`).
- Static parser for `.ts` / `.js` (`export default { ... }`) and `.json` locale files with live reload.
