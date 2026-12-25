/**
 * 插件配置加载与合并模块。
 * 按优先级读取：.winc/i18n.json > .vscode/settings.json（兼容 i18n-mage.* / i18n-ally.*）> 环境变量（Winc 插件设置）> 内置默认值。
 */

import fs from 'node:fs';
import path from 'node:path';

/** 默认插件配置，未配置项目级文件时使用 */
export const DEFAULT_CONFIG = Object.freeze({
  languagePath: 'src/locales/lang',
  displayLanguage: 'zh_CN',
  referenceLanguage: 'zh_CN',
  namespaceStrategy: 'full',
  ignoredPaths: [],
  maxHintLength: 30,
  enableHints: true,
  enableDiagnostics: true,
  enableCompletion: true,
});

/** 无显式配置时按优先级自动探测的常见前端语言包目录 */
export const AUTO_DETECT_LOCALE_DIRS = Object.freeze([
  'src/locales/lang',
  'src/locale/lang',
  'src/i18n/lang',
  'src/locales',
  'src/locale',
  'src/i18n/locales',
  'src/i18n',
  'src/lang',
  'locales',
  'locale',
  'i18n',
  'lang',
]);

/** 常见语言代码匹配模式（如 zh、zh_CN、zh-CN、en、en-US、ja_JP、zh-Hant） */
const LOCALE_NAME_PATTERN = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,4})?$/i;

/** 常见支持解析的词条扩展名 */
const LOCALE_FILE_EXTS = new Set(['.ts', '.js', '.mts', '.mjs', '.json']);

/**
 * 判断目录是否包含至少一个语言标识命名的子目录或词条文件。
 *
 * @param {string} dirPath 待检测目录绝对路径
 * @returns {boolean} 是否像语言包目录
 */
function looksLikeLocaleDirectory(dirPath) {
  if (!fs.existsSync(dirPath)) return false;
  let stat;
  try {
    stat = fs.statSync(dirPath);
  } catch {
    return false;
  }
  if (!stat.isDirectory()) return false;

  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory() && LOCALE_NAME_PATTERN.test(entry.name)) {
      return true;
    }
    if (entry.isFile() && !entry.name.endsWith('.d.ts')) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!LOCALE_FILE_EXTS.has(ext)) continue;
      const base = entry.name.slice(0, -ext.length);
      if (LOCALE_NAME_PATTERN.test(base)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 在未显式配置语言目录时，按常见前端目录优先级自动探测项目中的语言包目录。
 *
 * @param {string} workspaceRoot 工作区根目录
 * @returns {string | null} 探测到的相对路径，未找到则返回 null
 */
export function detectLanguagePath(workspaceRoot) {
  if (!workspaceRoot) return null;
  for (const relDir of AUTO_DETECT_LOCALE_DIRS) {
    if (looksLikeLocaleDirectory(path.join(workspaceRoot, relDir))) {
      return relDir;
    }
  }
  return null;
}

/**
 * 去除 JSONC 中的单行/块级注释与尾逗号，同时保留字符串字面量内容不被误删。
 *
 * @param {string} raw 原始 JSON/JSONC 文本
 * @returns {string} 可交给 JSON.parse 解析的合法 JSON 字符串
 */
export function stripJsonComments(raw) {
  let out = '';
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // 清除对象或数组闭合括号前的尾逗号，避免 JSON.parse 失败
  return out.replace(/,\s*([}\]])/g, '$1');
}

/**
 * 安全读取并解析 JSON/JSONC 文件，不存在或格式非法时返回 null。
 *
 * @param {string} filePath 目标文件路径
 * @returns {Record<string, any> | null} 解析后的对象或 null
 */
function readJsonFileSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(stripJsonComments(raw));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 解析环境变量或字符串形式的布尔值。
 *
 * @param {unknown} value 原始值
 * @param {boolean} fallback 解析失败时的兜底值
 * @returns {boolean} 布尔结果
 */
function parseBoolean(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  return fallback;
}

/**
 * 判断来自环境变量的值是否有效（排除空值和未展开的 ${setting:...} 占位符）。
 *
 * @param {string | undefined} value 环境变量值
 * @returns {boolean} 是否为有效值
 */
function isValidEnvValue(value) {
  return typeof value === 'string' && value.trim() !== '' && !/^\$\{.+\}$/.test(value.trim());
}

/**
 * 从进程环境变量中读取 Winc 插件设置。
 *
 * @param {NodeJS.ProcessEnv} env 环境变量对象
 * @returns {Partial<typeof DEFAULT_CONFIG>} 提取出的有效覆盖项
 */
function loadFromEnv(env) {
  const result = {};

  if (isValidEnvValue(env.I18N_HINT_LANGUAGE_PATH)) {
    result.languagePath = env.I18N_HINT_LANGUAGE_PATH.trim();
  }
  if (isValidEnvValue(env.I18N_HINT_DISPLAY_LANGUAGE)) {
    result.displayLanguage = env.I18N_HINT_DISPLAY_LANGUAGE.trim();
  }
  if (isValidEnvValue(env.I18N_HINT_NAMESPACE_STRATEGY)) {
    const strategy = env.I18N_HINT_NAMESPACE_STRATEGY.trim();
    if (strategy === 'full' || strategy === 'file' || strategy === 'none') {
      result.namespaceStrategy = strategy;
    }
  }
  if (isValidEnvValue(env.I18N_HINT_IGNORED_PATHS)) {
    result.ignoredPaths = env.I18N_HINT_IGNORED_PATHS.split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (isValidEnvValue(env.I18N_HINT_MAX_LENGTH)) {
    const num = Number.parseInt(env.I18N_HINT_MAX_LENGTH, 10);
    if (Number.isFinite(num) && num >= 8 && num <= 200) {
      result.maxHintLength = num;
    }
  }
  if (isValidEnvValue(env.I18N_HINT_ENABLE_DIAGNOSTICS)) {
    result.enableDiagnostics = parseBoolean(env.I18N_HINT_ENABLE_DIAGNOSTICS, true);
  }
  if (isValidEnvValue(env.I18N_HINT_ENABLE_COMPLETION)) {
    result.enableCompletion = parseBoolean(env.I18N_HINT_ENABLE_COMPLETION, true);
  }

  return result;
}

/**
 * 从项目的 .vscode/settings.json 提取 i18n-mage.* 与 i18n-ally.* 兼容配置。
 *
 * @param {string} workspaceRoot 工作区根目录
 * @returns {Partial<typeof DEFAULT_CONFIG>} 映射后的配置项
 */
function loadFromVscodeSettings(workspaceRoot) {
  const raw = readJsonFileSafe(path.join(workspaceRoot, '.vscode', 'settings.json'));
  if (!raw) return {};

  const result = {};

  // 1. 语言包目录：优先 i18n-mage，其次回退 i18n-ally
  const magePath = raw['i18n-mage.workspace.languagePath'];
  const allyPaths = raw['i18n-ally.localesPaths'];
  if (typeof magePath === 'string' && magePath.trim()) {
    result.languagePath = magePath.trim();
  } else if (typeof allyPaths === 'string' && allyPaths.trim()) {
    result.languagePath = allyPaths.trim();
  } else if (Array.isArray(allyPaths) && typeof allyPaths[0] === 'string' && allyPaths[0].trim()) {
    result.languagePath = allyPaths[0].trim();
  }

  // 2. 忽略路径列表
  const ignored = raw['i18n-mage.workspace.ignoredPaths'];
  if (Array.isArray(ignored)) {
    result.ignoredPaths = ignored.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim());
  }

  // 3. 命名空间策略
  const strategy = raw['i18n-mage.i18nFeatures.namespaceStrategy'];
  if (strategy === 'full' || strategy === 'file' || strategy === 'none') {
    result.namespaceStrategy = strategy;
  } else if (raw['i18n-ally.namespace'] === true) {
    result.namespaceStrategy = 'full';
  }

  // 4. 显示语言与基准语言
  const displayLang = raw['i18n-mage.general.displayLanguage'] ?? raw['i18n-ally.displayLanguage'];
  if (typeof displayLang === 'string' && displayLang.trim()) {
    result.displayLanguage = displayLang.trim();
  }

  const refLang = raw['i18n-mage.translationServices.referenceLanguage'] ?? raw['i18n-ally.sourceLanguage'];
  if (typeof refLang === 'string' && refLang.trim()) {
    result.referenceLanguage = refLang.trim();
  }

  // 5. 行内提示开关与最大长度
  if (raw['i18n-mage.translationHints.enable'] !== undefined) {
    result.enableHints = parseBoolean(raw['i18n-mage.translationHints.enable'], true);
  }
  const maxLen = raw['i18n-mage.translationHints.maxLength'];
  if (typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen >= 8) {
    result.maxHintLength = Math.floor(maxLen);
  }

  return result;
}

/**
 * 从项目根目录 .winc/i18n.json 读取专属覆盖配置。
 *
 * @param {string} workspaceRoot 工作区根目录
 * @returns {Partial<typeof DEFAULT_CONFIG>} 提取后的配置项
 */
function loadFromWincProjectConfig(workspaceRoot) {
  const raw = readJsonFileSafe(path.join(workspaceRoot, '.winc', 'i18n.json'));
  if (!raw) return {};

  const result = {};
  if (typeof raw.languagePath === 'string' && raw.languagePath.trim()) {
    result.languagePath = raw.languagePath.trim();
  }
  if (typeof raw.displayLanguage === 'string' && raw.displayLanguage.trim()) {
    result.displayLanguage = raw.displayLanguage.trim();
  }
  if (typeof raw.referenceLanguage === 'string' && raw.referenceLanguage.trim()) {
    result.referenceLanguage = raw.referenceLanguage.trim();
  }
  if (raw.namespaceStrategy === 'full' || raw.namespaceStrategy === 'file' || raw.namespaceStrategy === 'none') {
    result.namespaceStrategy = raw.namespaceStrategy;
  }
  if (Array.isArray(raw.ignoredPaths)) {
    result.ignoredPaths = raw.ignoredPaths.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim());
  }
  if (typeof raw.maxHintLength === 'number' && Number.isFinite(raw.maxHintLength) && raw.maxHintLength >= 8) {
    result.maxHintLength = Math.floor(raw.maxHintLength);
  }
  if (raw.enableHints !== undefined) {
    result.enableHints = parseBoolean(raw.enableHints, true);
  }
  if (raw.enableDiagnostics !== undefined) {
    result.enableDiagnostics = parseBoolean(raw.enableDiagnostics, true);
  }
  if (raw.enableCompletion !== undefined) {
    result.enableCompletion = parseBoolean(raw.enableCompletion, true);
  }

  return result;
}

/**
 * 合并加载指定工作区的最终生效配置。
 *
 * @param {string} workspaceRoot 工作区根目录路径
 * @param {NodeJS.ProcessEnv} [env=process.env] 环境变量对象
 * @returns {typeof DEFAULT_CONFIG & { ignoredPaths: string[] }} 合并后的完整配置
 */
export function loadConfig(workspaceRoot, env = process.env) {
  const envCfg = loadFromEnv(env);
  const vscodeCfg = workspaceRoot ? loadFromVscodeSettings(workspaceRoot) : {};
  const wincCfg = workspaceRoot ? loadFromWincProjectConfig(workspaceRoot) : {};

  const merged = {
    ...DEFAULT_CONFIG,
    ...envCfg,
    ...vscodeCfg,
    ...wincCfg,
  };

  // 若项目未显式指定 languagePath 且默认目录不存在，自动探测常见前端语言包目录
  const hasExplicitLangPath = Boolean(wincCfg.languagePath || vscodeCfg.languagePath || envCfg.languagePath);
  if (!hasExplicitLangPath && workspaceRoot) {
    const defaultDir = path.join(workspaceRoot, merged.languagePath);
    if (!looksLikeLocaleDirectory(defaultDir)) {
      const detected = detectLanguagePath(workspaceRoot);
      if (detected) {
        merged.languagePath = detected;
      }
    }
  }

  // 若用户仅覆盖了显示语言而未单独指定基准语言，则基准语言同步跟随显示语言
  if (!wincCfg.referenceLanguage && !vscodeCfg.referenceLanguage && merged.displayLanguage) {
    merged.referenceLanguage = merged.displayLanguage;
  }

  return merged;
}
