# i18n Hint

English · [简体中文](README.zh-CN.md)

Lightweight, zero-dependency i18n LSP plugin for [Winc](https://winc.si/), inspired by `i18n-mage`.

## Features

- **Inline Translation Hints (`Inlay Hints`)**: Shows translations right after i18n keys (e.g. `t('common.okText' → 确认)`) in `.vue` (both `<template>` and `<script>` / `<script setup>`), `.ts`, `.tsx`, `.js`, and `.jsx`.
- **Multi-language Hover**: Hover any i18n key to view full translations across all locales and the source file path.
- **Go to Definition**: Jump directly to the exact line where a key is defined in your locale file (`Ctrl+B` / `Cmd+B`).
- **Missing Key Warnings**: Highlights undefined or empty i18n keys as warnings.
- **Scoped Key Completion**: Triggers only inside `t('...')` / `$t('...')` string quotes and filters by key or translation text.
- **Zero-config Friendly**: Automatically reads `.winc/i18n.json`, `.vscode/settings.json` (`i18n-mage.*` / `i18n-ally.*`), or auto-detects common locale directories (`src/locales/lang`, `src/locales`, `src/i18n`, `src/lang`, `locales`, `i18n`, etc.) with live reload.

## One-click Setup via AI Agent

Copy and paste this prompt into your AI coding agent (Antigravity / Claude Code / Codex / Cursor, etc.):

```text
Please install and configure the Winc plugin winc-i18n-hint (https://github.com/Aililyer/winc-i18n-hint):
1. Verify Node.js >= 18, run `npm install -g github:Aililyer/winc-i18n-hint`, and verify `winc-i18n-hint-lsp` is available in PATH.
2. Locate Winc's `config.json` (Windows: %APPDATA%\winc\config.json, macOS: ~/Library/Application Support/winc/config.json, Linux: ~/.config/winc/config.json) and minimally update it while preserving all existing settings:
   - Enable `lsp.enabled = true` and `lsp.inlayHints = true`.
   - Under `lsp.commands`, add `"winc-i18n-hint-lsp"` in parallel for `vue`, `typescript`, `javascript`, and `tsx` (keep existing primary servers such as `vue-language-server --stdio` / `typescript-language-server --stdio` first in each array).
3. Validate `config.json` is valid JSON, then let me know to restart Winc.
```

## Requirements

- [Node.js](https://nodejs.org/) 18+
- `winc-i18n-hint-lsp` available in `PATH`:
  ```bash
  npm install -g github:Aililyer/winc-i18n-hint
  ```
- Winc `>=0.3.978` with **Settings → Modules → Language Server** and **Settings → Language Server → Inlay Hints** (`lsp.inlayHints: true`) enabled.

## Running Alongside Vue / TypeScript Language Servers

Winc supports running multiple language servers concurrently per language. To keep `vue-language-server` or `typescript-language-server` as the primary server while enabling i18n hints in parallel, add `winc-i18n-hint-lsp` in **Settings → Language Server → Add Server...** or configure `lsp.commands` in Winc's `config.json`:

```json
{
  "lsp": {
    "enabled": true,
    "inlayHints": true,
    "commands": {
      "vue": ["vue-language-server --stdio", "winc-i18n-hint-lsp"],
      "typescript": ["typescript-language-server --stdio", "winc-i18n-hint-lsp"],
      "javascript": ["typescript-language-server --stdio", "winc-i18n-hint-lsp"],
      "tsx": ["typescript-language-server --stdio", "winc-i18n-hint-lsp"]
    }
  }
}
```

## Project Configuration

Priority order (highest first):

1. `<workspace>/.winc/i18n.json`
2. `<workspace>/.vscode/settings.json` (`i18n-mage.*` / `i18n-ally.*`)
3. Plugin settings / auto-detected locale directories

Example `.winc/i18n.json`:

```json
{
  "languagePath": "src/locales/lang",
  "displayLanguage": "zh_CN",
  "namespaceStrategy": "full",
  "ignoredPaths": [
    "src/locales/lang/zh_CN.ts",
    "src/locales/lang/en_US.ts"
  ],
  "maxHintLength": 30,
  "enableDiagnostics": true,
  "enableCompletion": true
}
```

## License

MIT
