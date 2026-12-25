# winc-i18n-hint

[English](README.md) · 简体中文

为 [Winc](https://winc.si/) 打造的零依赖轻量级国际化（i18n）LSP 插件，兼容 `i18n-mage` 项目配置。

## 核心功能

- **行内翻译提示（Inlay Hints）**：在 `.vue`（完整覆盖 `<template>` 与 `<script>` / `<script setup>`）、`.ts`、`.tsx`、`.js`、`.jsx` 的 `t('key')` / `$t('key')` 旁直接展示译文（如 `t('common.okText' → 确认)`），超长自动截断。
- **多语言悬停对照**：鼠标悬停在 key 上即可查看完整译文、全部语言对照及词条来源文件。
- **跳转到词条定义**：在 key 上按 `Ctrl+B`（macOS 为 `Cmd+B`）直达语言包对应词条行。
- **缺失 key 警告**：未定义或空值词条自动标记警告波浪线，行内提示 `⚠ 未定义`。
- **引号内智能补全**：仅光标位于 `t('...')` / `$t('...')` 引号内触发，支持按 key 或中文译文筛选，不干扰常规代码补全。
- **零配置友好与热更新**：自动读取 `.winc/i18n.json` 或 `.vscode/settings.json`（兼容 `i18n-mage.*` / `i18n-ally.*`），无配置时自动探测常见语言包目录，监听语言包变动自动热重载。

## 安装步骤

1. 全局安装 LSP 服务端命令（需 Node.js 18+）：
   ```bash
   npm install -g github:Aililyer/winc-i18n-hint
   ```
2. 在 Winc 中开启「设置 → 模块 → 语言服务器」及「设置 → 语言服务器 → 内联提示」（`lsp.inlayHints: true`）。
3. 从 Winc 官方插件列表安装，或在「设置 → 插件 → 添加插件 → 从 Git 地址安装」填入 `https://github.com/Aililyer/winc-i18n-hint`。
4. 如需与 `vue-language-server` / `typescript-language-server` 并行运行，在「设置 → 语言服务器」追加 `winc-i18n-hint-lsp` 或在 `config.json` 的 `lsp.commands` 中按数组配置。

## 仓库结构

- `server/`：零依赖 Node.js ESM LSP 服务端（`winc-i18n-hint-lsp`）
- `plugins/i18n-hint/`：符合 Winc Registry 规范的 v1 插件目录（清单、多语言文案、文档、许可证）
- `tests/`：便携端到端测试（`npm test`）

## 本地开发与验证

```bash
winc plugin check .
npm test
```

## 许可证

MIT
