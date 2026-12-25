/**
 * winc-i18n-hint 便携端到端测试套件（不依赖外部特定项目路径，直接通过 node --test 运行）。
 * 覆盖：三层配置加载、TS/JSON 词条静态解析、.vue 模板与脚本扫描、LSP stdio 全协议交互与热更新。
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from '../server/config.mjs';
import { LocaleStore } from '../server/locale-store.mjs';
import { getCompletionContext, scanDocumentI18n } from '../server/scanner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LSP_ENTRY = path.resolve(__dirname, '../server/lsp.mjs');

/**
 * 创建临时测试工作区，模拟含 .vscode/settings.json（i18n-mage 配置）和多层 TS 语言包的 Vue 项目。
 *
 * @returns {string} 临时工作区根目录
 */
function createFixtureWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'winc-i18n-hint-test-'));

  fs.mkdirSync(path.join(root, '.vscode'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'locales', 'lang', 'zh_CN', 'pcs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src', 'locales', 'lang', 'en_US', 'pcs'), { recursive: true });

  fs.writeFileSync(
    path.join(root, '.vscode', 'settings.json'),
    JSON.stringify(
      {
        'i18n-mage.workspace.languagePath': 'src/locales/lang',
        'i18n-mage.workspace.ignoredPaths': ['src/locales/lang/zh_CN.ts', 'src/locales/lang/en_US.ts'],
        'i18n-mage.i18nFeatures.namespaceStrategy': 'full',
        'i18n-mage.general.displayLanguage': 'zh_CN',
        'i18n-mage.translationServices.referenceLanguage': 'zh_CN',
        'i18n-mage.translationHints.enable': true,
      },
      null,
      2,
    ),
    'utf8',
  );

  // 聚合入口文件（应当被忽略）
  fs.writeFileSync(
    path.join(root, 'src', 'locales', 'lang', 'zh_CN.ts'),
    `export default { message: {} };\n`,
    'utf8',
  );

  fs.writeFileSync(
    path.join(root, 'src', 'locales', 'lang', 'zh_CN', 'common.ts'),
    `export default {\n  okText: '确认',\n  longText: '这是一段超过三十个字符用于测试自动截断省略号逻辑的国际化文案内容展示',\n  emptyText: '',\n};\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'src', 'locales', 'lang', 'en_US', 'common.ts'),
    `export default {\n  okText: 'OK',\n};\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'src', 'locales', 'lang', 'zh_CN', 'pcs', 'agv.ts'),
    `export default {\n  tabs: {\n    list: 'AGV列表',\n  },\n};\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, 'src', 'locales', 'lang', 'en_US', 'pcs', 'agv.ts'),
    `export default {\n  tabs: {\n    list: 'AGV List',\n  },\n};\n`,
    'utf8',
  );

  return root;
}

/**
 * 简易 LSP stdio 客户端，用于端到端驱动 server/lsp.mjs 并收取响应和通知。
 */
class LspTestClient {
  constructor() {
    this.proc = spawn(process.execPath, [LSP_ENTRY], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    /** @type {Map<number, (msg: any) => void>} */
    this.pending = new Map();
    /** @type {Array<{ method: string, params: any }>} */
    this.notifications = [];
    /** @type {Array<(msg: any) => void>} */
    this.waiters = [];

    this.proc.stdout.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      while (true) {
        const headerEnd = this.buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) break;
        const header = this.buffer.subarray(0, headerEnd).toString('ascii');
        const m = header.match(/Content-Length:\s*(\d+)/i);
        if (!m) break;
        const len = Number.parseInt(m[1], 10);
        const start = headerEnd + 4;
        if (this.buffer.length < start + len) break;
        const body = JSON.parse(this.buffer.subarray(start, start + len).toString('utf8'));
        this.buffer = this.buffer.subarray(start + len);

        if (body.id !== undefined && !body.method && this.pending.has(body.id)) {
          const resolve = this.pending.get(body.id);
          this.pending.delete(body.id);
          resolve(body);
        } else {
          this.notifications.push(body);
          for (const w of this.waiters.splice(0)) w(body);
        }
      }
    });
  }

  send(msg) {
    const json = JSON.stringify(msg);
    const bytes = Buffer.byteLength(json, 'utf8');
    this.proc.stdin.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`LSP request timeout: ${method}`)), 5000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  waitForNotification(predicate, timeoutMs = 4000) {
    const existing = this.notifications.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Notification timeout')), timeoutMs);
      const check = (msg) => {
        if (predicate(msg)) {
          clearTimeout(timer);
          resolve(msg);
        } else {
          this.waiters.push(check);
        }
      };
      this.waiters.push(check);
    });
  }

  async close() {
    try {
      await this.request('shutdown', null);
      this.notify('exit', null);
    } catch {
      this.proc.kill();
    }
  }
}

test('配置加载兼容 .vscode/settings.json 的 i18n-mage 配置，并被 .winc/i18n.json 覆盖', () => {
  const root = createFixtureWorkspace();
  try {
    const cfg1 = loadConfig(root, {});
    assert.equal(cfg1.languagePath, 'src/locales/lang');
    assert.equal(cfg1.displayLanguage, 'zh_CN');
    assert.equal(cfg1.namespaceStrategy, 'full');
    assert.deepEqual(cfg1.ignoredPaths, ['src/locales/lang/zh_CN.ts', 'src/locales/lang/en_US.ts']);

    fs.mkdirSync(path.join(root, '.winc'), { recursive: true });
    fs.writeFileSync(path.join(root, '.winc', 'i18n.json'), JSON.stringify({ displayLanguage: 'en_US', maxHintLength: 16 }));
    const cfg2 = loadConfig(root, {});
    assert.equal(cfg2.displayLanguage, 'en_US');
    assert.equal(cfg2.maxHintLength, 16);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('LocaleStore 正确解析嵌套 TS 词条并记录精确行号', () => {
  const root = createFixtureWorkspace();
  try {
    const store = new LocaleStore(root, loadConfig(root, {}));
    const stats = store.reload();
    assert.equal(stats.localeCount, 2);
    assert.equal(stats.fileCount, 4);

    const agv = store.getDisplayEntry('pcs.agv.tabs.list');
    assert.ok(agv);
    assert.equal(agv.entry.value, 'AGV列表');
    assert.equal(agv.entry.line, 2);
    assert.equal(store.getAllEntriesForKey('pcs.agv.tabs.list').get('en_US').value, 'AGV List');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Scanner 同时识别 .vue 的 <template> 与 <script> 并跳过注释与非 i18n 函数', () => {
  const vueSrc = [
    '<template>',
    '  <!-- {{ t("ignored.html.comment") }} -->',
    '  <a-button :title="t(\'common.okText\')">{{ $t("pcs.agv.tabs.list") }}</a-button>',
    '</template>',
    '<script setup lang="ts">',
    "// t('ignored.js.comment')",
    "const label = t('pcs.agv.tabs.list', [1]);",
    "const fake = map.get('common.okText');",
    '</script>',
    '<style>',
    "/* t('ignored.style') */",
    '</style>',
  ].join('\n');

  const { usages } = scanDocumentI18n(vueSrc, 'file:///Demo.vue');
  assert.deepEqual(
    usages.map((u) => u.key),
    ['common.okText', 'pcs.agv.tabs.list', 'pcs.agv.tabs.list'],
  );

  // 验证引号内补全上下文识别
  const ctx = getCompletionContext("const x = t('pcs.ag", 0, 19);
  assert.ok(ctx);
  assert.equal(ctx.prefix, 'pcs.ag');
  assert.equal(getCompletionContext("const x = foo('pcs.ag", 0, 21), null);
});

test('LSP stdio 端到端验证：inlayHint、hover、definition、diagnostics、completion 与保存热更新', async () => {
  const root = createFixtureWorkspace();
  const client = new LspTestClient();
  try {
    const initResult = await client.request('initialize', {
      rootUri: pathToFileURL(root).href,
      capabilities: { workspace: { inlayHint: { refreshSupport: true } } },
    });
    assert.equal(initResult.capabilities.inlayHintProvider, true);
    client.notify('initialized', {});

    const vueUri = pathToFileURL(path.join(root, 'src', 'Demo.vue')).href;
    const vueText = [
      '<template>',
      "  <div>{{ t('common.okText') }} {{ t('common.longText') }}</div>",
      '</template>',
      '<script setup lang="ts">',
      "const a = t('pcs.agv.tabs.list');",
      "const b = t('not.exists.key');",
      "const c = t('common.emptyText');",
      "const d = t('pcs.');",
      '</script>',
    ].join('\n');

    client.notify('textDocument/didOpen', {
      textDocument: { uri: vueUri, languageId: 'vue', version: 1, text: vueText },
    });

    // 1. 缺失 key 与空译文诊断
    const diagMsg = await client.waitForNotification(
      (m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === vueUri,
    );
    assert.equal(diagMsg.params.diagnostics.length, 3); // not.exists.key, common.emptyText, pcs.

    // 2. Inlay Hints（覆盖 template 与 script，超长自动截断）
    const hints = await client.request('textDocument/inlayHint', {
      textDocument: { uri: vueUri },
      range: { start: { line: 0, character: 0 }, end: { line: 8, character: 0 } },
    });
    assert.equal(hints[0].label, '→ 确认');
    assert.ok(hints[1].label.startsWith('→ 这是一段') && hints[1].label.endsWith('…'));
    assert.equal(hints[2].label, '→ AGV列表');
    assert.equal(hints[3].label, '⚠ 未定义');
    assert.equal(hints[4].label, '⚠ 空译文');

    // 3. Hover 多语言对照
    const hover = await client.request('textDocument/hover', {
      textDocument: { uri: vueUri },
      position: { line: 4, character: 18 },
    });
    assert.ok(hover.contents.value.includes('AGV列表'));
    assert.ok(hover.contents.value.includes('AGV List'));

    // 4. Go to Definition 跳转到精确词条行
    const def = await client.request('textDocument/definition', {
      textDocument: { uri: vueUri },
      position: { line: 4, character: 18 },
    });
    assert.ok(def.uri.endsWith('/zh_CN/pcs/agv.ts'));
    assert.equal(def.range.start.line, 2);

    // 5. 引号内补全（仅在引号内触发）
    const comp = await client.request('textDocument/completion', {
      textDocument: { uri: vueUri },
      position: { line: 7, character: 17 },
    });
    assert.ok(comp.items.some((i) => i.label === 'pcs.agv.tabs.list'));

    const outsideComp = await client.request('textDocument/completion', {
      textDocument: { uri: vueUri },
      position: { line: 4, character: 3 },
    });
    assert.equal(outsideComp, null);

    // 6. 修改语言包文件并发送 didSave 触发热重载
    const agvFile = path.join(root, 'src', 'locales', 'lang', 'zh_CN', 'pcs', 'agv.ts');
    fs.writeFileSync(agvFile, `export default {\n  tabs: {\n    list: 'AGV列表已更新',\n  },\n};\n`, 'utf8');
    client.notify('textDocument/didSave', { textDocument: { uri: pathToFileURL(agvFile).href } });

    const updatedHints = await client.request('textDocument/inlayHint', {
      textDocument: { uri: vueUri },
      range: { start: { line: 4, character: 0 }, end: { line: 5, character: 0 } },
    });
    assert.equal(updatedHints[0].label, '→ AGV列表已更新');
  } finally {
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('无配置文件时自动探测常见语言目录（单文件 JSON + 跳过 index.ts 与子目录 index.ts）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'winc-i18n-autodetect-'));
  try {
    // 场景 1：src/i18n 下放单文件 zh-CN.json / en-US.json 以及入口文件 index.ts
    fs.mkdirSync(path.join(root, 'src', 'i18n'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'i18n', 'index.ts'), `export const i18n = { locale: 'zh-CN' };\n`, 'utf8');
    fs.writeFileSync(
      path.join(root, 'src', 'i18n', 'zh-CN.json'),
      JSON.stringify({ common: { submit: '提交' } }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(root, 'src', 'i18n', 'en-US.json'),
      JSON.stringify({ common: { submit: 'Submit' } }, null, 2),
      'utf8',
    );

    const cfg = loadConfig(root, {});
    assert.equal(cfg.languagePath, 'src/i18n');

    const store = new LocaleStore(root, cfg);
    const stats = store.reload();
    assert.equal(stats.localeCount, 2);
    assert.deepEqual(store.locales, ['zh-CN', 'en-US']);
    assert.equal(store.getDisplayEntry('common.submit')?.entry.value, '提交');

    // 场景 2：子目录 index.ts 自动去除 index 前缀段
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'winc-i18n-index-'));
    try {
      fs.mkdirSync(path.join(root2, 'locales', 'zh-CN', 'user'), { recursive: true });
      fs.writeFileSync(path.join(root2, 'locales', 'zh-CN', 'index.ts'), `export default { hello: '你好' };\n`, 'utf8');
      fs.writeFileSync(
        path.join(root2, 'locales', 'zh-CN', 'user', 'index.ts'),
        `export default { title: '用户中心' };\n`,
        'utf8',
      );
      const cfg2 = loadConfig(root2, {});
      assert.equal(cfg2.languagePath, 'locales');
      const store2 = new LocaleStore(root2, cfg2);
      store2.reload();
      assert.equal(store2.getDisplayEntry('hello')?.entry.value, '你好');
      assert.equal(store2.getDisplayEntry('user.title')?.entry.value, '用户中心');
    } finally {
      fs.rmSync(root2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
