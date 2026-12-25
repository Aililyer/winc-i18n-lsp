#!/usr/bin/env node
/**
 * 零依赖轻量级 i18n LSP 语言服务器入口（JSON-RPC 2.0 over stdio）。
 * 提供行内翻译提示（Inlay Hints）、多语言悬停对照（Hover）、跳转词条定义（Definition）、
 * 缺失词条警告（Diagnostics）以及 t('...') 引号内补全（Completion）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { LocaleStore } from './locale-store.mjs';
import { getCompletionContext, scanDocumentI18n } from './scanner.mjs';

/** LSP 诊断严重级别：警告 */
const DIAGNOSTIC_SEVERITY_WARNING = 2;

/** LSP 补全项类型：Value */
const COMPLETION_ITEM_KIND_VALUE = 12;

/** 单次补全返回的最大条目数，防止超大语言包拖慢弹窗 */
const MAX_COMPLETION_ITEMS = 100;

/**
 * 将 file:// URI 安全转换为本机文件路径，非文件 URI 返回 null。
 *
 * @param {string | undefined | null} uri 文档或工作区 URI
 * @returns {string | null} 本地绝对路径
 */
function safeUriToPath(uri) {
  if (!uri || typeof uri !== 'string') return null;
  if (!uri.startsWith('file://')) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

/**
 * 规范化译文用于单行行内展示（折叠换行并按 Unicode 字符数截断）。
 *
 * @param {string} text 原始译文
 * @param {number} maxLength 最大显示字符数
 * @returns {string} 适合行内展示的文本
 */
function formatInlineTranslation(text, maxLength) {
  const singleLine = String(text).replace(/\s+/g, ' ').trim();
  const chars = Array.from(singleLine);
  if (chars.length <= maxLength) return singleLine;
  return `${chars.slice(0, Math.max(1, maxLength)).join('')}…`;
}

/**
 * 判断光标位置是否落在指定 LSP Range 内（含起止边界）。
 *
 * @param {{ line: number, character: number }} pos 目标位置
 * @param {{ start: { line: number, character: number }, end: { line: number, character: number } }} range 区间
 * @returns {boolean} 是否命中
 */
function isPositionInRange(pos, range) {
  if (pos.line < range.start.line || pos.line > range.end.line) return false;
  if (pos.line === range.start.line && pos.character < range.start.character) return false;
  if (pos.line === range.end.line && pos.character > range.end.character) return false;
  return true;
}

/**
 * 比较两个 LSP 位置先后（a < b 返回负值，相等返回 0，a > b 返回正值）。
 *
 * @param {{ line: number, character: number }} a 位置 A
 * @param {{ line: number, character: number }} b 位置 B
 * @returns {number} 比较结果
 */
function comparePosition(a, b) {
  if (a.line !== b.line) return a.line - b.line;
  return a.character - b.character;
}

/**
 * 转义 Markdown 表格或行内代码块中的特殊换行，避免悬停排版错乱。
 *
 * @param {string} value 原始字符串
 * @returns {string} 安全文本
 */
function escapeMarkdownText(value) {
  return String(value).replace(/\r?\n/g, ' ↵ ').replace(/\|/g, '\\|');
}

/**
 * 向标准输出发送一条标准 LSP JSON-RPC 消息。
 *
 * @param {Record<string, any>} message JSON-RPC 负载对象
 */
function sendMessage(message) {
  const json = JSON.stringify(message);
  const byteLength = Buffer.byteLength(json, 'utf8');
  process.stdout.write(`Content-Length: ${byteLength}\r\n\r\n${json}`);
}

/**
 * 发送响应消息。
 *
 * @param {number | string | null} id 请求 ID
 * @param {any} result 返回结果
 */
function sendResponse(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

/**
 * 发送通知消息。
 *
 * @param {string} method 通知方法名
 * @param {any} params 通知参数
 */
function sendNotification(method, params) {
  sendMessage({ jsonrpc: '2.0', method, params });
}

/** 运行时状态容器 */
const state = {
  workspaceRoot: process.cwd(),
  config: loadConfig(process.cwd()),
  /** @type {LocaleStore | null} */
  store: null,
  /** @type {Map<string, { uri: string, text: string, version: number, languageId: string }>} */
  documents: new Map(),
  supportsInlayHintRefresh: false,
  nextServerRequestId: 1,
  shutdownRequested: false,
  /** @type {fs.FSWatcher[]} 配置文件监听器 */
  configWatchers: [],
  /** @type {NodeJS.Timeout | null} 配置热重载防抖定时器 */
  configReloadTimer: null,
};

/**
 * 判断某个文档路径是否位于语言包目录内部（语言包本身不做调用扫描与缺失告警）。
 *
 * @param {string} uri 文档 URI
 * @returns {boolean} 是否为语言包内部文件
 */
function isLocaleFileUri(uri) {
  const filePath = safeUriToPath(uri);
  if (!filePath || !state.store) return false;
  const langDir = state.store.getLanguageDir();
  const rel = path.relative(langDir, filePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 根据扫描出的调用信息解析对应的实际 key 与词条记录（兼容 useI18n('prefix') 场景）。
 *
 * @param {{ key: string, namespacePrefix: string | null }} usage 源码调用项
 * @returns {{
 *   resolvedKey: string,
 *   displayHit: ReturnType<LocaleStore['getDisplayEntry']>,
 *   allEntries: ReturnType<LocaleStore['getAllEntriesForKey']>
 * }} 解析结果
 */
function resolveUsage(usage) {
  if (!state.store) {
    return { resolvedKey: usage.key, displayHit: null, allEntries: null };
  }

  let displayHit = state.store.getDisplayEntry(usage.key);
  let resolvedKey = usage.key;

  if (!displayHit && usage.namespacePrefix && !usage.key.startsWith(`${usage.namespacePrefix}.`)) {
    const prefixed = `${usage.namespacePrefix}.${usage.key}`;
    const prefixedHit = state.store.getDisplayEntry(prefixed);
    if (prefixedHit) {
      displayHit = prefixedHit;
      resolvedKey = prefixed;
    }
  }

  return {
    resolvedKey,
    displayHit,
    allEntries: state.store.getAllEntriesForKey(resolvedKey),
  };
}

/**
 * 构造某个词条的多语言对照 Markdown 文本（用于 Hover 与 InlayHint tooltip）。
 *
 * @param {string} resolvedKey 解析后的 key
 * @param {ReturnType<LocaleStore['getDisplayEntry']>} displayHit 主显示语言命中项
 * @param {ReturnType<LocaleStore['getAllEntriesForKey']>} allEntries 全语言词条映射
 * @returns {string} Markdown 文本
 */
function buildTranslationMarkdown(resolvedKey, displayHit, allEntries) {
  if (!state.store || !allEntries || allEntries.size === 0) {
    return `**i18n**: \`${resolvedKey}\`\n\n⚠️ 未在 \`${state.config.languagePath}\` 中找到该词条定义。`;
  }

  const lines = [`**i18n**: \`${resolvedKey}\``, ''];
  for (const locale of state.store.locales) {
    const entry = allEntries.get(locale);
    const marker = locale === state.store.resolvedDisplayLocale ? ' *(当前)*' : '';
    if (entry && entry.value !== '') {
      lines.push(`- **${locale}**${marker}: ${escapeMarkdownText(entry.value)}`);
    } else if (entry && entry.value === '') {
      lines.push(`- **${locale}**${marker}: *(空译文)*`);
    } else {
      lines.push(`- **${locale}**${marker}: *(缺失)*`);
    }
  }

  if (displayHit) {
    const relFile = path.relative(state.workspaceRoot, displayHit.entry.filePath).replace(/\\/g, '/');
    lines.push('', `\`${relFile}:${displayHit.entry.line + 1}\``);
  }

  return lines.join('\n');
}

/**
 * 计算并向客户端推送单个文档的缺失词条诊断信息。
 *
 * @param {string} uri 文档 URI
 */
function publishDiagnosticsForUri(uri) {
  const doc = state.documents.get(uri);
  if (!doc) return;

  if (!state.config.enableDiagnostics || !state.store || state.store.entriesByKey.size === 0 || isLocaleFileUri(uri)) {
    sendNotification('textDocument/publishDiagnostics', { uri, diagnostics: [] });
    return;
  }

  const { usages } = scanDocumentI18n(doc.text, uri);
  const diagnostics = [];

  for (const usage of usages) {
    const { resolvedKey, displayHit } = resolveUsage(usage);
    if (!displayHit) {
      diagnostics.push({
        range: usage.keyRange,
        severity: DIAGNOSTIC_SEVERITY_WARNING,
        source: 'i18n-hint',
        code: 'missing-key',
        message: `未定义的 i18n 词条: "${resolvedKey}"`,
      });
    } else if (displayHit.entry.value === '') {
      diagnostics.push({
        range: usage.keyRange,
        severity: DIAGNOSTIC_SEVERITY_WARNING,
        source: 'i18n-hint',
        code: 'empty-translation',
        message: `i18n 词条 "${resolvedKey}" 在 ${displayHit.locale} 中的译文为空`,
      });
    }
  }

  sendNotification('textDocument/publishDiagnostics', { uri, diagnostics });
}

/**
 * 刷新全部已打开文档的诊断并通知客户端重新拉取 Inlay Hints。
 */
function refreshAllOpenDocuments() {
  for (const uri of state.documents.keys()) {
    publishDiagnosticsForUri(uri);
  }
  if (state.supportsInlayHintRefresh) {
    sendMessage({
      jsonrpc: '2.0',
      id: state.nextServerRequestId++,
      method: 'workspace/inlayHint/refresh',
      params: null,
    });
  }
}

/**
 * 监听项目配置文件（.winc/i18n.json 与 .vscode/settings.json），改动后自动重算配置与语言包。
 */
function watchProjectConfigFiles() {
  for (const w of state.configWatchers) {
    try {
      w.close();
    } catch {
      // 忽略关闭异常
    }
  }
  state.configWatchers = [];

  const scheduleConfigReload = () => {
    if (state.configReloadTimer) clearTimeout(state.configReloadTimer);
    state.configReloadTimer = setTimeout(() => {
      state.configReloadTimer = null;
      state.config = loadConfig(state.workspaceRoot);
      if (state.store) {
        state.store.updateConfig(state.config);
        refreshAllOpenDocuments();
      }
    }, 200);
  };

  for (const dirName of ['.winc', '.vscode']) {
    const dirPath = path.join(state.workspaceRoot, dirName);
    if (!fs.existsSync(dirPath)) continue;
    try {
      const watcher = fs.watch(dirPath, (_eventType, filename) => {
        if (!filename || filename === 'i18n.json' || filename === 'settings.json') {
          scheduleConfigReload();
        }
      });
      watcher.on('error', () => {});
      state.configWatchers.push(watcher);
    } catch {
      // 忽略不可监听目录
    }
  }
}

/**
 * 初始化工作区配置、语言包索引和文件监听。
 *
 * @param {string} workspaceRoot 工作区根目录
 */
function initWorkspace(workspaceRoot) {
  state.workspaceRoot = workspaceRoot || process.cwd();
  state.config = loadConfig(state.workspaceRoot);

  if (state.store) {
    state.store.stopWatching();
  }
  state.store = new LocaleStore(state.workspaceRoot, state.config, () => {
    refreshAllOpenDocuments();
  });
  state.store.reload();
  state.store.startWatching();
  watchProjectConfigFiles();
}

/**
 * 处理 textDocument/inlayHint 请求：在每个 i18n key 字符串后追加行内译文提示。
 *
 * @param {{ textDocument: { uri: string }, range?: { start: { line: number, character: number }, end: { line: number, character: number } } }} params 请求参数
 * @returns {Array<Record<string, any>>} InlayHint 列表
 */
function handleInlayHint(params) {
  const uri = params?.textDocument?.uri;
  const doc = uri ? state.documents.get(uri) : null;
  if (!doc || !state.config.enableHints || !state.store || state.store.entriesByKey.size === 0 || isLocaleFileUri(uri)) {
    return [];
  }

  const reqRange = params?.range;
  const { usages } = scanDocumentI18n(doc.text, uri);
  const hints = [];

  for (const usage of usages) {
    const pos = usage.quoteEndPosition;
    if (reqRange && (comparePosition(pos, reqRange.start) < 0 || comparePosition(pos, reqRange.end) > 0)) {
      continue;
    }

    const { resolvedKey, displayHit, allEntries } = resolveUsage(usage);
    let label;
    if (!displayHit) {
      label = '⚠ 未定义';
    } else if (displayHit.entry.value === '') {
      label = '⚠ 空译文';
    } else {
      const truncated = formatInlineTranslation(displayHit.entry.value, state.config.maxHintLength);
      label = `→ ${truncated}`;
    }

    hints.push({
      position: pos,
      label,
      paddingLeft: false,
      paddingRight: false,
      tooltip: {
        kind: 'markdown',
        value: buildTranslationMarkdown(resolvedKey, displayHit, allEntries),
      },
    });
  }

  return hints;
}

/**
 * 查找指定光标位置命中的 i18n 调用项（包含引号本身，提升悬停和跳转容错度）。
 *
 * @param {string} text 文档全文
 * @param {string} uri 文档 URI
 * @param {{ line: number, character: number }} position 光标位置
 * @returns {ReturnType<typeof scanDocumentI18n>['usages'][number] | null} 命中的调用项
 */
function findUsageAtPosition(text, uri, position) {
  const { usages } = scanDocumentI18n(text, uri);
  for (const usage of usages) {
    const hitRange = {
      start: {
        line: usage.keyRange.start.line,
        character: Math.max(0, usage.keyRange.start.character - 1),
      },
      end: usage.quoteEndPosition,
    };
    if (isPositionInRange(position, hitRange)) {
      return usage;
    }
  }
  return null;
}

/**
 * 处理 textDocument/hover 请求：返回当前 key 的多语言对照卡片。
 *
 * @param {{ textDocument: { uri: string }, position: { line: number, character: number } }} params 请求参数
 * @returns {Record<string, any> | null} Hover 结果
 */
function handleHover(params) {
  const uri = params?.textDocument?.uri;
  const doc = uri ? state.documents.get(uri) : null;
  if (!doc || !state.store || state.store.entriesByKey.size === 0 || isLocaleFileUri(uri)) {
    return null;
  }

  const usage = findUsageAtPosition(doc.text, uri, params.position);
  if (!usage) return null;

  const { resolvedKey, displayHit, allEntries } = resolveUsage(usage);
  return {
    contents: {
      kind: 'markdown',
      value: buildTranslationMarkdown(resolvedKey, displayHit, allEntries),
    },
    range: usage.keyRange,
  };
}

/**
 * 处理 textDocument/definition 请求：跳转到语言包文件中对应词条的精确位置。
 *
 * @param {{ textDocument: { uri: string }, position: { line: number, character: number } }} params 请求参数
 * @returns {Record<string, any> | null} Location 结果
 */
function handleDefinition(params) {
  const uri = params?.textDocument?.uri;
  const doc = uri ? state.documents.get(uri) : null;
  if (!doc || !state.store || isLocaleFileUri(uri)) return null;

  const usage = findUsageAtPosition(doc.text, uri, params.position);
  if (!usage) return null;

  const { displayHit } = resolveUsage(usage);
  if (!displayHit) return null;

  const { filePath, line, character, endCharacter } = displayHit.entry;
  return {
    uri: pathToFileURL(filePath).href,
    range: {
      start: { line, character },
      end: { line, character: endCharacter },
    },
  };
}

/**
 * 处理 textDocument/completion 请求：仅光标处于 t('...') 引号内时提供词条补全。
 *
 * @param {{ textDocument: { uri: string }, position: { line: number, character: number } }} params 请求参数
 * @returns {{ isIncomplete: boolean, items: Array<Record<string, any>> } | null} 补全列表
 */
function handleCompletion(params) {
  const uri = params?.textDocument?.uri;
  const doc = uri ? state.documents.get(uri) : null;
  if (!doc || !state.config.enableCompletion || !state.store || state.store.entriesByKey.size === 0 || isLocaleFileUri(uri)) {
    return null;
  }

  const ctx = getCompletionContext(doc.text, params.position.line, params.position.character);
  if (!ctx) return null;

  const query = ctx.prefix.toLowerCase();
  const matched = [];

  for (const key of state.store.entriesByKey.keys()) {
    const hit = state.store.getDisplayEntry(key);
    const displayVal = hit ? hit.entry.value : '';
    const keyLower = key.toLowerCase();
    const valLower = displayVal.toLowerCase();

    if (query && !keyLower.includes(query) && !valLower.includes(query)) {
      continue;
    }

    // 精确前缀匹配优先排在前面，其次按 key 字母序排列
    const score = query && keyLower.startsWith(query) ? 0 : query && keyLower.includes(query) ? 1 : 2;
    matched.push({ key, displayVal, score });
  }

  matched.sort((a, b) => a.score - b.score || a.key.localeCompare(b.key));
  const sliced = matched.slice(0, MAX_COMPLETION_ITEMS);

  return {
    isIncomplete: matched.length > MAX_COMPLETION_ITEMS,
    items: sliced.map(({ key, displayVal }) => ({
      label: key,
      kind: COMPLETION_ITEM_KIND_VALUE,
      detail: displayVal ? formatInlineTranslation(displayVal, 60) : '',
      filterText: displayVal ? `${key} ${displayVal}` : key,
      textEdit: {
        range: ctx.replaceRange,
        newText: key,
      },
      documentation: displayVal
        ? {
            kind: 'markdown',
            value: buildTranslationMarkdown(key, state.store.getDisplayEntry(key), state.store.getAllEntriesForKey(key)),
          }
        : undefined,
    })),
  };
}

/**
 * 分发处理单条客户端发来的 JSON-RPC 请求或通知。
 *
 * @param {Record<string, any>} message 解析后的 JSON-RPC 消息
 */
function handleMessage(message) {
  if (!message || typeof message !== 'object') return;
  const { id, method, params } = message;

  // 忽略客户端对服务端反向请求（如 workspace/inlayHint/refresh）的响应
  if (!method) return;

  try {
    if (method === 'initialize') {
      const rootFromFolders = safeUriToPath(params?.workspaceFolders?.[0]?.uri);
      const rootFromUri = safeUriToPath(params?.rootUri);
      const rootFromPath = typeof params?.rootPath === 'string' && params.rootPath ? params.rootPath : null;
      const workspaceRoot = rootFromFolders || rootFromUri || rootFromPath || process.cwd();

      state.supportsInlayHintRefresh = Boolean(params?.capabilities?.workspace?.inlayHint?.refreshSupport);
      initWorkspace(workspaceRoot);

      sendResponse(id, {
        capabilities: {
          textDocumentSync: 1,
          inlayHintProvider: true,
          hoverProvider: true,
          definitionProvider: true,
          completionProvider: {
            triggerCharacters: ["'", '"', '`', '.'],
          },
        },
        serverInfo: {
          name: 'winc-i18n-hint',
          version: '0.1.0',
        },
      });
      return;
    }

    if (method === 'initialized') {
      return;
    }

    if (method === 'shutdown') {
      state.shutdownRequested = true;
      if (state.store) state.store.stopWatching();
      for (const w of state.configWatchers) {
        try {
          w.close();
        } catch {
          // 忽略关闭异常
        }
      }
      sendResponse(id, null);
      return;
    }

    if (method === 'exit') {
      process.exit(state.shutdownRequested ? 0 : 1);
      return;
    }

    if (method === 'textDocument/didOpen') {
      const td = params?.textDocument;
      if (td?.uri) {
        state.documents.set(td.uri, {
          uri: td.uri,
          text: td.text || '',
          version: td.version ?? 0,
          languageId: td.languageId || '',
        });
        publishDiagnosticsForUri(td.uri);
      }
      return;
    }

    if (method === 'textDocument/didChange') {
      const uri = params?.textDocument?.uri;
      const existing = uri ? state.documents.get(uri) : null;
      const changes = params?.contentChanges;
      if (existing && Array.isArray(changes) && changes.length > 0) {
        // 使用 Full 同步模式（textDocumentSync = 1），直接取最新全文
        existing.text = changes[changes.length - 1].text;
        existing.version = params.textDocument.version ?? existing.version + 1;
        publishDiagnosticsForUri(uri);
      }
      return;
    }

    if (method === 'textDocument/didSave') {
      const uri = params?.textDocument?.uri;
      if (uri && isLocaleFileUri(uri) && state.store) {
        state.store.reload();
        refreshAllOpenDocuments();
      } else if (uri) {
        publishDiagnosticsForUri(uri);
      }
      return;
    }

    if (method === 'textDocument/didClose') {
      const uri = params?.textDocument?.uri;
      if (uri) {
        state.documents.delete(uri);
        sendNotification('textDocument/publishDiagnostics', { uri, diagnostics: [] });
      }
      return;
    }

    if (method === 'textDocument/inlayHint') {
      sendResponse(id, handleInlayHint(params));
      return;
    }

    if (method === 'textDocument/hover') {
      sendResponse(id, handleHover(params));
      return;
    }

    if (method === 'textDocument/definition') {
      sendResponse(id, handleDefinition(params));
      return;
    }

    if (method === 'textDocument/completion') {
      sendResponse(id, handleCompletion(params));
      return;
    }

    // 对其他未实现的请求按规范返回 MethodNotFound，避免客户端一直挂起等待
    if (id !== undefined) {
      sendMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (id !== undefined) {
      sendMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}

/**
 * 启动标准输入 LSP 帧解析循环（严格按 UTF-8 字节长度切分消息体）。
 */
function startStdioLoop() {
  let buffer = Buffer.alloc(0);

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    while (true) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) break;

      const headerStr = buffer.subarray(0, headerEnd).toString('ascii');
      const lengthMatch = headerStr.match(/Content-Length:\s*(\d+)/i);
      if (!lengthMatch) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }

      const contentLength = Number.parseInt(lengthMatch[1], 10);
      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + contentLength;
      if (buffer.length < bodyEnd) break;

      const bodyStr = buffer.subarray(bodyStart, bodyEnd).toString('utf8');
      buffer = buffer.subarray(bodyEnd);

      try {
        handleMessage(JSON.parse(bodyStr));
      } catch {
        // 忽略损坏帧，保证常驻进程不崩溃
      }
    }
  });

  process.stdin.on('end', () => {
    if (state.store) state.store.stopWatching();
    process.exit(0);
  });
}

startStdioLoop();
