# winc-i18n-hint

English · [简体中文](README.zh-CN.md)

Lightweight, zero-dependency i18n LSP plugin for [Winc](https://winc.si/), inspired by `i18n-mage`.

## Features

- **Inline Translation Hints (`Inlay Hints`)**: Shows translations right after i18n keys (e.g. `t('common.okText' → 确认)`) in `.vue` (both `<template>` and `<script>` / `<script setup>`), `.ts`, `.tsx`, `.js`, and `.jsx`.
- **Multi-language Hover**: Hover any i18n key to view full translations across all locales and the source file path.
- **Go to Definition**: Jump directly to the exact line where a key is defined in your locale file (`Ctrl+B` / `Cmd+B`).
- **Missing Key Warnings**: Highlights undefined or empty i18n keys as warnings.
- **Scoped Key Completion**: Triggers only inside `t('...')` / `$t('...')` string quotes and filters by key or translation text.
- **Zero-config Friendly**: Reads `.winc/i18n.json`, `.vscode/settings.json` (`i18n-mage.*` / `i18n-ally.*`), or auto-detects common locale directories with live reload.

## Installation

### Option 1: One-click setup via AI Agent (Recommended)

Copy and paste this prompt into your AI coding agent (Antigravity / Claude Code / Codex / Cursor, etc.):

```text
Please install and configure the Winc plugin winc-i18n-hint (https://github.com/Aililyer/winc-i18n-hint):
1. Verify Node.js >= 18, run `npm install -g github:Aililyer/winc-i18n-hint`, and verify `winc-i18n-hint-lsp` is available in PATH.
2. Locate Winc's `config.json` (Windows: %APPDATA%\winc\config.json, macOS: ~/Library/Application Support/winc/config.json, Linux: ~/.config/winc/config.json) and minimally update it while preserving all existing settings:
   - Enable `lsp.enabled = true` and `lsp.inlayHints = true`.
   - Under `lsp.commands`, add `"winc-i18n-hint-lsp"` in parallel for `vue`, `typescript`, `javascript`, and `tsx` (keep existing primary servers such as `vue-language-server --stdio` / `typescript-language-server --stdio` first in each array).
3. Validate `config.json` is valid JSON, then let me know to restart Winc.
```

### Option 2: Manual Installation

1. Install the LSP server CLI globally (requires Node.js 18+):
   ```bash
   npm install -g github:Aililyer/winc-i18n-hint
   ```
2. In Winc, enable **Settings → Modules → Language Server** and **Settings → Language Server → Inlay Hints** (`lsp.inlayHints: true`).
3. Install the plugin from Winc Registry (or **Settings → Plugins → Add Plugin → Install from Git URL** with `https://github.com/Aililyer/winc-i18n-hint`).
4. To run alongside `vue-language-server` / `typescript-language-server`, add `winc-i18n-hint-lsp` in **Settings → Language Server → Add Server...** or via `lsp.commands` in `config.json`.

## Repository Layout

- `server/`: Zero-dependency Node.js ESM LSP server (`winc-i18n-hint-lsp`)
- `plugins/i18n-hint/`: Winc v1 declarative plugin manifest, locales, and documentation
- `tests/`: Portable end-to-end tests (`npm test`)

## Development & Verification

```bash
winc plugin check .
npm test
```

## License

MIT
