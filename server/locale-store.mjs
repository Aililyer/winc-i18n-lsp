/**
 * 语言包扫描、安全静态解析与内存索引模块。
 * 支持解析 .ts / .js（export default { ... }）与 .json 词条文件，记录精确定义位置并监听目录热更新。
 */

import fs from 'node:fs';
import path from 'node:path';

/** 支持解析的语言包文件扩展名 */
const SUPPORTED_EXTS = new Set(['.ts', '.js', '.mts', '.mjs', '.json']);

/** 顶层语言目录中常见的非词条入口/工具文件名（自动跳过避免误当成语言名） */
const NON_LOCALE_BASENAMES = new Set([
  'index',
  'helper',
  'helpers',
  'utils',
  'util',
  'setup',
  'setupi18n',
  'uselocale',
  'usei18n',
  'config',
  'types',
  'type',
  'constants',
  'constant',
]);

/** 常见语言代码匹配模式（如 zh、zh_CN、zh-CN、en、en-US、ja_JP、zh-Hant） */
const LOCALE_TAG_PATTERN = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,4})?$/i;

/**
 * 归一化语言标识（统一小写且将连字符转为下划线），便于兼容 zh_CN 与 zh-CN。
 *
 * @param {string} locale 原始语言标识
 * @returns {string} 归一化后的语言标识
 */
export function normalizeLocaleTag(locale) {
  return String(locale || '')
    .trim()
    .toLowerCase()
    .replace(/-/g, '_');
}

/**
 * 归一化相对路径用于忽略列表匹配（统一斜杠，Windows 下忽略大小写）。
 *
 * @param {string} relPath 相对工作区路径
 * @returns {string} 归一化路径
 */
function normalizeRelPath(relPath) {
  const unified = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return process.platform === 'win32' ? unified.toLowerCase() : unified;
}

/**
 * 构建文本每行起始偏移表，用于将字符偏移快速换算为 LSP 0-based 行列号。
 *
 * @param {string} text 文件源码文本
 * @returns {number[]} 每行起始 UTF-16 索引数组
 */
export function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/**
 * 将 UTF-16 偏移量转换为 LSP 0-based 行列坐标。
 *
 * @param {number[]} lineStarts 每行起始索引表
 * @param {number} offset 字符偏移量
 * @returns {{ line: number, character: number }} 0-based 行列位置
 */
export function offsetToPosition(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const line = Math.max(0, hi);
  return { line, character: Math.max(0, offset - lineStarts[line]) };
}

/**
 * 将 TS/JS/JSON 源码切分为词法 Token 流，跳过注释并保留每个 Token 的源码偏移区间。
 *
 * @param {string} source 源码文本
 * @returns {Array<{ type: string, value: string, start: number, end: number }>} Token 列表
 */
function tokenizeObjectSource(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];

    // 跳过空白字符
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\uFEFF') {
      i += 1;
      continue;
    }

    // 跳过单行注释
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }

    // 跳过块级注释
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    // 解析单引号、双引号与无插值模板字符串
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      const start = i;
      i += 1;
      let str = '';
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < len) {
          const esc = source[i + 1];
          if (esc === 'n') {
            str += '\n';
            i += 2;
          } else if (esc === 'r') {
            str += '\r';
            i += 2;
          } else if (esc === 't') {
            str += '\t';
            i += 2;
          } else if (esc === 'u' && i + 5 < len && /^[0-9a-fA-F]{4}$/.test(source.slice(i + 2, i + 6))) {
            str += String.fromCharCode(Number.parseInt(source.slice(i + 2, i + 6), 16));
            i += 6;
          } else if (esc === '\r' && source[i + 2] === '\n') {
            i += 3;
          } else if (esc === '\n') {
            i += 2;
          } else {
            str += esc;
            i += 2;
          }
          continue;
        }
        str += source[i];
        i += 1;
      }
      if (i < len && source[i] === quote) i += 1;
      tokens.push({ type: 'string', value: str, start, end: i });
      continue;
    }

    // 结构符号
    if ('{}[]:,()+;'.includes(ch)) {
      tokens.push({ type: 'punct', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }

    // 展开运算符 ...
    if (ch === '.' && source[i + 1] === '.' && source[i + 2] === '.') {
      tokens.push({ type: 'punct', value: '...', start: i, end: i + 3 });
      i += 3;
      continue;
    }

    // 数字字面量
    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(source[i + 1] || ''))) {
      const start = i;
      if (ch === '-') i += 1;
      while (i < len && /[0-9._eE+-]/.test(source[i])) i += 1;
      tokens.push({ type: 'number', value: source.slice(start, i), start, end: i });
      continue;
    }

    // 标识符（支持 Unicode 与 $/_）
    if (/[A-Za-z_$\u00A0-\uFFFF]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$\u00A0-\uFFFF]/.test(source[i])) i += 1;
      tokens.push({ type: 'ident', value: source.slice(start, i), start, end: i });
      continue;
    }

    // 其他字符按普通符号跳过，防止死循环
    tokens.push({ type: 'other', value: ch, start: i, end: i + 1 });
    i += 1;
  }

  return tokens;
}

/**
 * 静态解析单个词条文件（.ts / .js / .json），提取所有叶子词条及其精确行列位置。
 *
 * @param {string} source 文件文本
 * @param {string} filePath 文件绝对路径
 * @param {string[]} prefixParts 根据命名空间策略计算出的键前缀段
 * @returns {Array<{ key: string, value: string, filePath: string, line: number, character: number, endCharacter: number }>} 词条列表
 */
export function parseLocaleFile(source, filePath, prefixParts = []) {
  const tokens = tokenizeObjectSource(source);
  const lineStarts = buildLineStarts(source);
  const entries = [];
  let idx = 0;

  // 定位根对象字面量的起始 `{`：JSON 文件取首个 `{`，TS/JS 文件优先定位 `export default {` 或 `module.exports = {`
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.json') {
    while (idx < tokens.length && !(tokens[idx].type === 'punct' && tokens[idx].value === '{')) {
      idx += 1;
    }
  } else {
    let foundRoot = -1;
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i].type === 'ident' && tokens[i].value === 'export' && tokens[i + 1]?.value === 'default') {
        // 向后跳过括号或类型断言，找到真正的对象字面量起始 `{`
        for (let j = i + 2; j < tokens.length; j += 1) {
          if (tokens[j].type === 'punct' && tokens[j].value === '{') {
            foundRoot = j;
            break;
          }
          if (tokens[j].type === 'punct' && tokens[j].value === ';') break;
        }
        break;
      }
    }
    // 兼容 `const messages = { ... }; export default messages;` 写法
    if (foundRoot === -1) {
      for (let i = 0; i < tokens.length; i += 1) {
        if (tokens[i].type === 'punct' && tokens[i].value === '{') {
          foundRoot = i;
          break;
        }
      }
    }
    idx = foundRoot === -1 ? tokens.length : foundRoot;
  }

  /**
   * 跳过无法静态求值的属性表达式（如数组、函数调用、标识符引用），保持外层对象解析不断裂。
   */
  function skipUnknownValue() {
    let depthBrace = 0;
    let depthBracket = 0;
    let depthParen = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok.type === 'punct') {
        if (tok.value === '{') depthBrace += 1;
        else if (tok.value === '}') {
          if (depthBrace === 0 && depthBracket === 0 && depthParen === 0) break;
          depthBrace -= 1;
        } else if (tok.value === '[') depthBracket += 1;
        else if (tok.value === ']') depthBracket = Math.max(0, depthBracket - 1);
        else if (tok.value === '(') depthParen += 1;
        else if (tok.value === ')') depthParen = Math.max(0, depthParen - 1);
        else if (tok.value === ',' && depthBrace === 0 && depthBracket === 0 && depthParen === 0) break;
      }
      idx += 1;
    }
  }

  /**
   * 递归解析对象字面量并将叶子字符串写入 entries。
   *
   * @param {string[]} pathStack 当前嵌套键路径栈
   */
  function parseObject(pathStack) {
    if (idx >= tokens.length || tokens[idx].value !== '{') return;
    idx += 1; // 消费 `{`

    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok.type === 'punct' && tok.value === '}') {
        idx += 1;
        return;
      }
      if (tok.type === 'punct' && tok.value === ',') {
        idx += 1;
        continue;
      }

      // 跳过展开属性（如 ...otherLocale）
      if (tok.type === 'punct' && tok.value === '...') {
        idx += 1;
        skipUnknownValue();
        continue;
      }

      // 读取属性键名（标识符、字符串或数字）
      if (tok.type !== 'ident' && tok.type !== 'string' && tok.type !== 'number') {
        idx += 1;
        continue;
      }
      const keyToken = tok;
      idx += 1;

      if (idx >= tokens.length || tokens[idx].type !== 'punct' || tokens[idx].value !== ':') {
        skipUnknownValue();
        continue;
      }
      idx += 1; // 消费 `:`

      const nextPath = [...pathStack, keyToken.value];
      const valTok = tokens[idx];
      if (!valTok) break;

      if (valTok.type === 'punct' && valTok.value === '{') {
        parseObject(nextPath);
      } else if (valTok.type === 'string') {
        // 支持多段字符串拼接（如 '第一行' + '第二行'）
        let combined = valTok.value;
        idx += 1;
        while (
          idx + 1 < tokens.length &&
          tokens[idx].type === 'punct' &&
          tokens[idx].value === '+' &&
          tokens[idx + 1].type === 'string'
        ) {
          combined += tokens[idx + 1].value;
          idx += 2;
        }
        const startPos = offsetToPosition(lineStarts, keyToken.start);
        const endPos = offsetToPosition(lineStarts, keyToken.end);
        entries.push({
          key: nextPath.join('.'),
          value: combined,
          filePath,
          line: startPos.line,
          character: startPos.character,
          endCharacter: endPos.line === startPos.line ? endPos.character : startPos.character + keyToken.value.length,
        });
      } else {
        skipUnknownValue();
      }
    }
  }

  if (idx < tokens.length && tokens[idx].value === '{') {
    parseObject(prefixParts);
  }

  return entries;
}

/**
 * 国际化词条仓库：负责扫描语言目录、构建多语言内存索引以及监听变更热更新。
 */
export class LocaleStore {
  /**
   * @param {string} workspaceRoot 工作区根目录
   * @param {import('./config.mjs').DEFAULT_CONFIG} config 生效配置
   * @param {() => void} [onReload] 语言包重新加载完成后的回调
   */
  constructor(workspaceRoot, config, onReload) {
    this.workspaceRoot = workspaceRoot;
    this.config = config;
    this.onReload = onReload;

    /** @type {string[]} 已发现的语言标识列表（按显示优先级排序） */
    this.locales = [];
    /** @type {Map<string, Map<string, { key: string, value: string, filePath: string, line: number, character: number, endCharacter: number }>>} key -> (locale -> entry) */
    this.entriesByKey = new Map();
    /** @type {string} 解析后的主显示语言（匹配实际目录/文件名） */
    this.resolvedDisplayLocale = config.displayLanguage;
    /** @type {string} 解析后的基准语言 */
    this.resolvedReferenceLocale = config.referenceLanguage;
    /** @type {fs.FSWatcher[]} 活跃的文件监听器 */
    this.watchers = [];
    /** @type {NodeJS.Timeout | null} 防抖定时器 */
    this.reloadTimer = null;
  }

  /**
   * 更新配置并立即重新加载语言包与监听器。
   *
   * @param {import('./config.mjs').DEFAULT_CONFIG} nextConfig 新配置
   */
  updateConfig(nextConfig) {
    this.config = nextConfig;
    this.reload();
    this.startWatching();
  }

  /**
   * 返回当前语言包目录的绝对路径。
   *
   * @returns {string} 语言包目录绝对路径
   */
  getLanguageDir() {
    return path.resolve(this.workspaceRoot, this.config.languagePath || 'src/locales/lang');
  }

  /**
   * 重新扫描语言包目录并重建内存索引。
   *
   * @returns {{ localeCount: number, keyCount: number, fileCount: number }} 加载统计
   */
  reload() {
    this.entriesByKey.clear();
    this.locales = [];

    const langDir = this.getLanguageDir();
    if (!fs.existsSync(langDir) || !fs.statSync(langDir).isDirectory()) {
      return { localeCount: 0, keyCount: 0, fileCount: 0 };
    }

    const ignoredSet = new Set((this.config.ignoredPaths || []).map((p) => normalizeRelPath(p)));
    const topEntries = fs.readdirSync(langDir, { withFileTypes: true });
    const localeDirs = topEntries.filter((d) => d.isDirectory() && !d.name.startsWith('.'));
    const dirNormSet = new Set(localeDirs.map((d) => normalizeLocaleTag(d.name)));

    const discoveredLocales = new Set();
    let fileCount = 0;

    /**
     * 判断文件是否命中忽略路径或为类型声明文件。
     *
     * @param {string} absPath 文件绝对路径
     * @returns {boolean} 是否忽略
     */
    const isIgnored = (absPath) => {
      if (absPath.endsWith('.d.ts')) return true;
      const rel = normalizeRelPath(path.relative(this.workspaceRoot, absPath));
      return ignoredSet.has(rel);
    };

    /**
     * 读取单个语言文件并将词条合并入索引。
     *
     * @param {string} locale 语言目录/文件名
     * @param {string} absPath 文件绝对路径
     * @param {string[]} prefixParts 命名空间前缀段
     */
    const ingestFile = (locale, absPath, prefixParts) => {
      if (isIgnored(absPath)) return;
      const ext = path.extname(absPath).toLowerCase();
      if (!SUPPORTED_EXTS.has(ext)) return;

      let source;
      try {
        source = fs.readFileSync(absPath, 'utf8');
      } catch {
        return;
      }

      const parsed = parseLocaleFile(source, absPath, prefixParts);
      fileCount += 1;
      discoveredLocales.add(locale);

      for (const item of parsed) {
        let localeMap = this.entriesByKey.get(item.key);
        if (!localeMap) {
          localeMap = new Map();
          this.entriesByKey.set(item.key, localeMap);
        }
        localeMap.set(locale, item);
      }
    };

    // 1. 扫描按语言分子目录的结构（如 src/locales/lang/zh_CN/**/*.ts）
    for (const dirEntry of localeDirs) {
      const locale = dirEntry.name;
      const localeRoot = path.join(langDir, locale);
      if (isIgnored(localeRoot)) continue;

      const walk = (currentDir, relSegments) => {
        let children;
        try {
          children = fs.readdirSync(currentDir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const child of children) {
          if (child.name.startsWith('.')) continue;
          const full = path.join(currentDir, child.name);
          if (child.isDirectory()) {
            if (!isIgnored(full)) {
              walk(full, [...relSegments, child.name]);
            }
          } else if (child.isFile()) {
            const ext = path.extname(child.name).toLowerCase();
            if (!SUPPORTED_EXTS.has(ext) || child.name.endsWith('.d.ts')) continue;
            const base = child.name.slice(0, -ext.length);

            let prefixParts = [];
            const isIndexFile = base.toLowerCase() === 'index';
            if (this.config.namespaceStrategy === 'full') {
              // index.ts 作为目录聚合出口时不拼入 "index" 命名空间段
              prefixParts = isIndexFile ? [...relSegments] : [...relSegments, base];
            } else if (this.config.namespaceStrategy === 'file') {
              prefixParts = isIndexFile ? [] : [base];
            }

            ingestFile(locale, full, prefixParts);
          }
        }
      };

      walk(localeRoot, []);
    }

    // 2. 扫描顶层单文件语言包（如 src/i18n/zh-CN.json），若存在同名子目录则自动跳过聚合入口文件
    const topFiles = topEntries.filter((entry) => {
      if (!entry.isFile() || entry.name.startsWith('.') || entry.name.endsWith('.d.ts')) return false;
      const ext = path.extname(entry.name).toLowerCase();
      if (!SUPPORTED_EXTS.has(ext)) return false;
      const base = entry.name.slice(0, -ext.length);
      if (NON_LOCALE_BASENAMES.has(base.toLowerCase())) return false;
      if (dirNormSet.has(normalizeLocaleTag(base))) return false;
      return true;
    });

    // 若顶层存在符合标准语言标识的文件，则只加载这些文件，避免同目录其他辅助脚本被误识别为语言
    const hasStandardLocaleFiles = topFiles.some((entry) => {
      const ext = path.extname(entry.name);
      return LOCALE_TAG_PATTERN.test(entry.name.slice(0, -ext.length));
    });

    for (const entry of topFiles) {
      const ext = path.extname(entry.name);
      const base = entry.name.slice(0, -ext.length);
      if (hasStandardLocaleFiles && !LOCALE_TAG_PATTERN.test(base)) continue;

      const full = path.join(langDir, entry.name);
      ingestFile(base, full, []);
    }

    // 3. 解析实际生效的显示语言与基准语言，并按展示优先级排列
    const allLocales = Array.from(discoveredLocales).sort();
    this.resolvedDisplayLocale = this.matchLocale(allLocales, this.config.displayLanguage) || allLocales[0] || this.config.displayLanguage;
    this.resolvedReferenceLocale =
      this.matchLocale(allLocales, this.config.referenceLanguage) || this.resolvedDisplayLocale;

    const ordered = [];
    if (this.resolvedDisplayLocale && discoveredLocales.has(this.resolvedDisplayLocale)) {
      ordered.push(this.resolvedDisplayLocale);
    }
    if (
      this.resolvedReferenceLocale &&
      discoveredLocales.has(this.resolvedReferenceLocale) &&
      !ordered.includes(this.resolvedReferenceLocale)
    ) {
      ordered.push(this.resolvedReferenceLocale);
    }
    for (const loc of allLocales) {
      if (!ordered.includes(loc)) ordered.push(loc);
    }
    this.locales = ordered;

    return {
      localeCount: this.locales.length,
      keyCount: this.entriesByKey.size,
      fileCount,
    };
  }

  /**
   * 按归一化标签匹配已发现的真实语言名（兼容 zh_CN 与 zh-CN）。
   *
   * @param {string[]} candidates 已发现语言列表
   * @param {string} target 目标语言标识
   * @returns {string | null} 匹配到的真实语言名
   */
  matchLocale(candidates, target) {
    if (!target || candidates.length === 0) return null;
    if (candidates.includes(target)) return target;
    const norm = normalizeLocaleTag(target);
    return candidates.find((c) => normalizeLocaleTag(c) === norm) || null;
  }

  /**
   * 查询指定 key 在显示语言（或基准语言兜底）下的词条详情。
   *
   * @param {string} key 国际化键名
   * @returns {{ entry: { key: string, value: string, filePath: string, line: number, character: number, endCharacter: number }, locale: string, isFallback: boolean } | null} 命中结果
   */
  getDisplayEntry(key) {
    const localeMap = this.entriesByKey.get(key);
    if (!localeMap) return null;

    const primary = localeMap.get(this.resolvedDisplayLocale);
    if (primary) {
      return { entry: primary, locale: this.resolvedDisplayLocale, isFallback: false };
    }

    const ref = localeMap.get(this.resolvedReferenceLocale);
    if (ref) {
      return { entry: ref, locale: this.resolvedReferenceLocale, isFallback: true };
    }

    for (const locale of this.locales) {
      const hit = localeMap.get(locale);
      if (hit) return { entry: hit, locale, isFallback: true };
    }
    return null;
  }

  /**
   * 获取指定 key 在所有已加载语言下的词条映射。
   *
   * @param {string} key 国际化键名
   * @returns {Map<string, { key: string, value: string, filePath: string, line: number, character: number, endCharacter: number }> | null} 语言到词条的映射
   */
  getAllEntriesForKey(key) {
    return this.entriesByKey.get(key) || null;
  }

  /**
   * 开启语言包目录与配置文件监听，变动后防抖自动热重载。
   */
  startWatching() {
    this.stopWatching();

    const triggerReload = () => {
      if (this.reloadTimer) clearTimeout(this.reloadTimer);
      this.reloadTimer = setTimeout(() => {
        this.reloadTimer = null;
        this.reload();
        if (typeof this.onReload === 'function') {
          this.onReload();
        }
      }, 180);
    };

    const langDir = this.getLanguageDir();
    if (fs.existsSync(langDir)) {
      try {
        const watcher = fs.watch(langDir, { recursive: true }, triggerReload);
        watcher.on('error', () => {});
        this.watchers.push(watcher);
      } catch {
        // 某些平台不支持 recursive watch 时退化为仅监听顶层目录
        try {
          const watcher = fs.watch(langDir, triggerReload);
          watcher.on('error', () => {});
          this.watchers.push(watcher);
        } catch {
          // 忽略监听异常，保持基本静态加载可用
        }
      }
    }
  }

  /**
   * 关闭所有活跃的文件监听器并清理定时器。
   */
  stopWatching() {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // 忽略关闭异常
      }
    }
    this.watchers = [];
  }
}
