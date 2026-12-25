/**
 * 源码 i18n 调用扫描模块。
 * 同时覆盖 .vue（<template> 与 <script> / <script setup>）以及 .ts / .tsx / .js / .jsx 文件，
 * 提取 t('...')、$t('...')、i18n.global.t('...') 等调用并精确定位 LSP UTF-16 坐标。
 */

import { buildLineStarts, offsetToPosition } from './locale-store.mjs';

/**
 * 将文本指定区间替换为空格（保留换行符），在不破坏偏移量与行号的前提下屏蔽注释或 style 块。
 *
 * @param {string[]} chars 字符数组
 * @param {number} start 起始索引（含）
 * @param {number} end 结束索引（不含）
 */
function blankRangePreserveNewlines(chars, start, end) {
  for (let i = start; i < end && i < chars.length; i += 1) {
    if (chars[i] !== '\n' && chars[i] !== '\r') {
      chars[i] = ' ';
    }
  }
}

/**
 * 屏蔽 JS/TS 文本中的单行与块级注释（字符串内的 // 或 /* 保持原样），保持偏移量不变。
 *
 * @param {string} source 原始代码片段
 * @param {string[]} chars 完整文件的可变字符数组
 * @param {number} baseOffset 当前片段在完整文件中的起始偏移
 */
function maskJsComments(source, chars, baseOffset) {
  let i = 0;
  const len = source.length;
  let quote = '';

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = '';
      }
      i += 1;
      continue;
    }

    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      blankRangePreserveNewlines(chars, baseOffset + start, baseOffset + i);
      continue;
    }

    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i = Math.min(len, i + 2);
      blankRangePreserveNewlines(chars, baseOffset + start, baseOffset + i);
      continue;
    }

    i += 1;
  }
}

/**
 * 对源码进行等长掩码预处理：
 * - .vue 文件屏蔽 <style> 块、HTML 注释 <!-- --> 以及 <script> 内的 JS 注释；
 * - 其他 JS/TS 文件屏蔽 JS/TS 注释。
 *
 * @param {string} text 完整源码
 * @param {boolean} isVue 是否为 .vue 文件
 * @returns {string} 与原文等长且行号完全一致的掩码文本
 */
function buildMaskedText(text, isVue) {
  const chars = Array.from(text);

  if (!isVue) {
    maskJsComments(text, chars, 0);
    return chars.join('');
  }

  // 1. 屏蔽 <style ...>...</style> 块，防止 CSS 内容误匹配
  const styleRegex = /<style\b[^>]*>[\s\S]*?<\/style>/gi;
  let m;
  while ((m = styleRegex.exec(text)) !== null) {
    blankRangePreserveNewlines(chars, m.index, m.index + m[0].length);
  }

  // 2. 屏蔽 HTML 注释 <!-- ... -->
  const htmlCommentRegex = /<!--[\s\S]*?-->/g;
  while ((m = htmlCommentRegex.exec(text)) !== null) {
    blankRangePreserveNewlines(chars, m.index, m.index + m[0].length);
  }

  // 3. 屏蔽每个 <script ...>...</script> 内的 JS/TS 注释
  const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  while ((m = scriptRegex.exec(text)) !== null) {
    const bodyStart = m.index + m[0].indexOf('>') + 1;
    maskJsComments(m[1], chars, bodyStart);
  }

  return chars.join('');
}

/**
 * 检测文档中是否存在 `useI18n('prefix')` 形式的固定命名空间声明。
 *
 * @param {string} maskedText 掩码后文本
 * @returns {string | null} 命名空间前缀，无则返回 null
 */
function detectUseI18nPrefix(maskedText) {
  const match = maskedText.match(/\buseI18n\s*\(\s*(['"`])([A-Za-z0-9_.-]+)\1\s*\)/);
  return match ? match[2] : null;
}

/**
 * 扫描源码中的所有静态 i18n key 调用，返回每个 key 的位置与行内提示锚点。
 *
 * @param {string} text 源码全文
 * @param {string} [uri=''] 文档 URI 或文件路径（用于判断是否为 .vue）
 * @returns {{
 *   usages: Array<{
 *     key: string,
 *     rawKey: string,
 *     namespacePrefix: string | null,
 *     keyRange: { start: { line: number, character: number }, end: { line: number, character: number } },
 *     quoteEndPosition: { line: number, character: number },
 *     quoteStartOffset: number,
 *     quoteEndOffset: number
 *   }>,
 *   namespacePrefix: string | null
 * }} 扫描结果
 */
export function scanDocumentI18n(text, uri = '') {
  const isVue = /\.vue$/i.test(uri) || /<template\b/i.test(text);
  const masked = buildMaskedText(text, isVue);
  const lineStarts = buildLineStarts(text);
  const namespacePrefix = detectUseI18nPrefix(masked);
  const usages = [];

  // 匹配：t('key')、$t('key')、this.$t('key')、i18n.t('key')、i18n.global.t('key')
  // 前置负向断言确保不会误匹配 get('...')、set('...')、obj.t('...') 等普通方法
  const callRegex =
    /(?:(?<![A-Za-z0-9_$.])(?:t|\$t)|(?<![A-Za-z0-9_$])(?:this\.\$t|i18n(?:\.global)?\.t))\s*\(\s*(['"`])([^'"`\r\n${}]+)\1/g;

  let match;
  while ((match = callRegex.exec(masked)) !== null) {
    const fullMatch = match[0];
    const quote = match[1];
    const rawKey = match[2];

    // 过滤明显非 i18n key 的空白或特殊路径片段
    if (!rawKey.trim()) continue;

    // 定位第一个引号与闭合引号在全文中的精确偏移
    const firstQuoteInMatch = fullMatch.indexOf(quote);
    const quoteStartOffset = match.index + firstQuoteInMatch;
    const keyStartOffset = quoteStartOffset + 1;
    const keyEndOffset = keyStartOffset + rawKey.length;
    const quoteEndOffset = keyEndOffset + 1;

    // 避免匹配到紧跟 + 拼接或模板动态后缀（如 t('prefix.' + name)）
    const afterQuote = masked.slice(quoteEndOffset, quoteEndOffset + 8).trimStart();
    if (afterQuote.startsWith('+')) continue;

    const keyStartPos = offsetToPosition(lineStarts, keyStartOffset);
    const keyEndPos = offsetToPosition(lineStarts, keyEndOffset);
    const quoteEndPos = offsetToPosition(lineStarts, quoteEndOffset);

    usages.push({
      key: rawKey,
      rawKey,
      namespacePrefix,
      keyRange: {
        start: keyStartPos,
        end: keyEndPos,
      },
      quoteEndPosition: quoteEndPos,
      quoteStartOffset,
      quoteEndOffset,
    });
  }

  return { usages, namespacePrefix };
}

/**
 * 判断指定光标位置是否处于 t('...') / $t('...') / i18n.global.t('...') 的第一个字符串参数引号内，
 * 若是则返回当前已输入前缀及需要替换的 LSP Range，供代码补全使用。
 *
 * @param {string} text 源码全文
 * @param {number} line 光标 0-based 行号
 * @param {number} character 光标 0-based 列号
 * @returns {{
 *   prefix: string,
 *   replaceRange: { start: { line: number, character: number }, end: { line: number, character: number } }
 * } | null} 补全上下文，非引号内则返回 null
 */
export function getCompletionContext(text, line, character) {
  const lines = text.split(/\r?\n/);
  if (line < 0 || line >= lines.length) return null;

  const lineText = lines[line];
  const beforeCursor = lineText.slice(0, character);

  // 仅检查当前行光标前是否刚进入 t( / $t( / i18n.global.t( 的首个未闭合引号
  const match = beforeCursor.match(
    /(?:(?<![A-Za-z0-9_$.])(?:t|\$t)|(?<![A-Za-z0-9_$])(?:this\.\$t|i18n(?:\.global)?\.t))\s*\(\s*(['"`])([^'"`${}]*)$/,
  );
  if (!match) return null;

  const quote = match[1];
  const prefix = match[2];
  const startChar = character - prefix.length;

  // 若光标后紧邻同一引号前的已有后缀，一并纳入替换区间，避免补全后产生残留字符
  const afterCursor = lineText.slice(character);
  const closeIdx = afterCursor.indexOf(quote);
  let endChar = character;
  if (closeIdx >= 0) {
    const tailInside = afterCursor.slice(0, closeIdx);
    if (/^[A-Za-z0-9_.-]*$/.test(tailInside)) {
      endChar = character + tailInside.length;
    }
  }

  return {
    prefix,
    replaceRange: {
      start: { line, character: startChar },
      end: { line, character: endChar },
    },
  };
}
