/**
 * Universal Vision Adapter - 一键内嵌 Node + 装完自动跑
 *
 * 由「一键内嵌Node.bat」调用，串起三段流程：
 *   1) 内嵌 Node：把当前运行脚本的 node.exe 复制进安装包 runtime/（若尚未内嵌）
 *   2) 自动安装：调用 install.js，把内嵌 Node + 服务 + 规则装到所有已探测 agent
 *   3) 装完自动跑：启动 MCP 服务做一次自检（版本/工具/状态）+ 一次看图示例
 *
 * 全程中文由 Node 输出（规避 cmd 在 chcp 65001 下解析 UTF-8 中文的字节错位 bug）。
 * 路径无关：所有路径基于 __dirname / os.homedir() 动态解析。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const VERSION = '2.3.2';

const SOURCE = __dirname;
const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
const WB_ROOT = process.env.WORKBUDDY_HOME
  ? path.resolve(process.env.WORKBUDDY_HOME)
  : path.join(HOME, '.workbuddy');
const DSH_ROOT = process.env.DSH_HOME
  ? path.resolve(process.env.DSH_HOME)
  : path.join(HOME, '.dsh');
const NODE_SRC = path.join(SOURCE, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
const INSTALLER = path.join(SOURCE, 'install.js');
const SERVER = path.join(WB_ROOT, 'vision-mcp', 'server.cjs');

// 内容已知的测试图：优先读包内 test-image.png，缺失时回退到内嵌的小 base64
// （白底黑横条，216 字符），确保整包复制时零外部文件依赖。
const TEST_PNG_FALLBACK = 'iVBORw0KGgoAAAANSUhEUgAAAKAAAAAwCAIAAAAZy+Y5AAAAaUlEQVR42u3ZQQ0AAAgDsfk3DS4IkJ6E9bmUXhcTABZgARZgARZgAQYswAIswAIswAIMWID1DjhaH2DAgAELsAALsAALMGDAgAED1nVgeZMEWIAFWIAFGLAAC7AAC7AACzBgARZgAdZ4DUuSDcuLW5xCAAAAAElFTkSuQmCC';
function testImageB64() {
  const f = path.join(SOURCE, 'test-image.png');
  try {
    if (fs.existsSync(f)) return fs.readFileSync(f).toString('base64');
  } catch (e) { /* 回退到内嵌图 */ }
  return TEST_PNG_FALLBACK;
}

const C = {
  ok: '[OK]  ', warn: '[WARN]', step: '[STEP]', info: '[i]   ',
};
function log(m) { console.log(m); }
function banner() {
  log('');
  log('  ============================================================');
  log('   通用视觉适配层 / 一键内嵌 Node + 装完自动跑 v' + VERSION);
  log('  ============================================================');
  log('');
}

/**
 * 步骤 1：内嵌 Node。
 * 若安装包 runtime/ 下已有 node，则复用；否则把当前执行本脚本的 node.exe 复制进去。
 * 复制后，install.js 会自动检测到 runtime/node.exe 并把所有 MCP 配置指向它。
 */
function stepEmbedNode() {
  log(C.step + ' 步骤 1/3  内嵌 Node 运行时');
  const cur = process.execPath;
  if (fs.existsSync(NODE_SRC)) {
    log(C.ok + ' 安装包已含内嵌 Node，跳过复制');
    log(C.info + ' 位置: ' + NODE_SRC);
    return { embedded: true, reused: true };
  }
  try {
    fs.mkdirSync(path.dirname(NODE_SRC), { recursive: true });
    fs.copyFileSync(cur, NODE_SRC);
    const mb = (fs.statSync(NODE_SRC).size / 1024 / 1024).toFixed(1);
    log(C.ok + ' 已将当前 Node 内嵌进安装包（' + mb + ' MB）');
    log(C.info + ' 来源: ' + cur);
    log(C.info + ' 目标: ' + NODE_SRC);
    return { embedded: true, reused: false };
  } catch (e) {
    log(C.warn + ' 内嵌失败: ' + e.message);
    log(C.info + ' 将回退使用 PATH 中的 node（目标机需预装 Node.js 18+）');
    return { embedded: false, reused: false };
  }
}

/** 步骤 2：自动安装。调用 install.js，继承其输出让用户看到完整日志。 */
function stepInstall() {
  log('');
  log(C.step + ' 步骤 2/3  自动安装（多 Agent 适配 + 内嵌 Node）');
  const r = spawnSync(process.execPath, [INSTALLER], {
    cwd: SOURCE,
    encoding: 'utf8',
    timeout: 180000,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.error) {
    log(C.warn + ' 安装器启动失败: ' + r.error.message);
    return false;
  }
  if (r.status !== 0) {
    log(C.warn + ' 安装器返回错误码: ' + r.status);
    return false;
  }
  log(C.ok + ' 安装完成');
  return true;
}

/** 按 MCP 配置启动 server 并发一个 JSON-RPC 请求，返回解析后的响应对象。 */
function mcpCall(command, args, request, timeout) {
  const r = spawnSync(command, args, {
    input: JSON.stringify(request) + '\n',
    encoding: 'utf8',
    timeout: timeout || 30000,
  });
  if (r.error) return { _error: r.error.message };
  const lines = (r.stdout || '').trim().split('\n').filter(Boolean);
  for (const line of lines) {
    try { return JSON.parse(line); } catch (e) { /* 跳过非 JSON 行 */ }
  }
  return { _error: '无有效响应', _stderr: (r.stderr || '').slice(0, 200) };
}

function readJsonMcp(file, key) {
  try {
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const m = cfg && cfg[key] && cfg[key]['vision-adapter'];
    return m && m.command ? m : null;
  } catch (e) { return null; }
}

function extractTomlOrYamlMcp(file, markers) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const bi = text.indexOf(markers.begin);
    const ei = text.indexOf(markers.end);
    if (bi < 0 || ei < 0 || ei <= bi) return null;
    const block = text.slice(bi, ei + markers.end.length);
    const cmd = (block.match(/command\s*[:=]\s*"([^"]+)"/) || [])[1];
    const argsRaw = (block.match(/args\s*[:=]\s*\[([^\]]*)\]/) || [])[1] || '';
    const args = argsRaw.split(',').map(function (s) {
      return s.trim().replace(/^"|"$/g, '');
    }).filter(Boolean);
    return cmd ? { command: cmd, args: args } : null;
  } catch (e) { return null; }
}

// 自动跑不绑死 WorkBuddy：按安装器支持的全部 agent 配置顺序找第一个可用条目。
// 这样“只有 DeepSeek Harness”的机器装完也能自检，不会静默跳过。
function findInstalledMcp() {
  const candidates = [
    ['WorkBuddy', function () { return readJsonMcp(path.join(WB_ROOT, 'mcp.json'), 'mcpServers'); }],
    ['Claude Desktop', function () { return readJsonMcp(path.join(APPDATA, 'Claude', 'claude_desktop_config.json'), 'mcpServers'); }],
    ['Claude Code', function () { return readJsonMcp(path.join(HOME, '.claude.json'), 'mcpServers'); }],
    ['Cursor', function () { return readJsonMcp(path.join(HOME, '.cursor', 'mcp.json'), 'mcpServers'); }],
    ['Cline', function () { return readJsonMcp(path.join(APPDATA, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'), 'mcpServers'); }],
    ['Windsurf', function () { return readJsonMcp(path.join(HOME, '.codeium', 'windsurf', 'mcp_config.json'), 'mcpServers'); }],
    ['Gemini CLI', function () { return readJsonMcp(path.join(HOME, '.gemini', 'settings.json'), 'mcpServers'); }],
    ['VS Code', function () { return readJsonMcp(path.join(APPDATA, 'Code', 'User', 'mcp.json'), 'servers'); }],
    ['Codex', function () { return extractTomlOrYamlMcp(path.join(HOME, '.codex', 'config.toml'), { begin: '# >>> VISION-ADAPTER-BEGIN >>>', end: '# <<< VISION-ADAPTER-END <<<' }); }],
    ['DeepSeek Harness', function () { return extractTomlOrYamlMcp(path.join(DSH_ROOT, 'cordis.patch.yml'), { begin: '# >>> VISION-ADAPTER-BEGIN >>>', end: '# <<< VISION-ADAPTER-END <<<' }); }],
  ];
  for (const item of candidates) {
    const m = item[1]();
    if (m) return { label: item[0], mcp: m };
  }
  return null;
}

/**
 * 步骤 3：装完自动跑。
 * 从任一已安装的 agent MCP 配置读出实际配置，按配置启动服务，做：
 *   a) initialize + tools/list —— 确认服务能起来、工具齐全
 *   b) vision_status —— 确认内嵌 Node / Tesseract / VL 模型状态
 *   c) ocr_image(base64) —— 用内置测试图跑一次看图，证明端到端可用
 */
function stepAutoRun() {
  log('');
  log(C.step + ' 步骤 3/3  装完自动跑（自检 + 看图示例）');

  const picked = findInstalledMcp();
  if (!picked) {
    log(C.warn + ' 未找到已写入的 vision-adapter MCP 配置，跳过自动跑');
    return;
  }
  const command = picked.mcp.command;
  const args = picked.mcp.args || [];
  log(C.info + ' 自检配置来源: ' + picked.label);

  log(C.info + ' 启动命令: ' + path.basename(command) + ' ' + args.map(function (a) { return path.basename(String(a)); }).join(' '));

  // a) 握手 + 工具清单
  const init = mcpCall(command, args, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });
  if (init._error) {
    log(C.warn + ' 服务握手失败: ' + init._error + (init._stderr ? ' | ' + init._stderr : ''));
    return;
  }
  const ver = init.result && init.result.serverInfo && init.result.serverInfo.version;
  const tools = mcpCall(command, args, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = tools.result && tools.result.tools ? tools.result.tools.map(function (t) { return t.name; }) : [];
  log(C.ok + ' 服务版本 ' + (ver || '?') + '，工具 ' + names.length + ' 个: ' + names.join(', '));

  // b) 状态诊断
  const status = mcpCall(command, args, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'vision_status', arguments: {} },
  });
  const statusText = status.result && status.result.content && status.result.content[0]
    ? status.result.content[0].text : '';
  if (statusText) {
    log(C.info + ' 状态诊断:');
    statusText.split('\n').forEach(function (line) { if (line.trim()) log('         ' + line); });
  }

  // c) 看图示例（内置测试图，base64 输入）
  const ocr = mcpCall(command, args, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'ocr_image', arguments: { image_base64: testImageB64() } },
  }, 90000);
  const ocrText = ocr.result && ocr.result.content && ocr.result.content[0]
    ? ocr.result.content[0].text : '';
  if (ocrText) {
    log(C.ok + ' 看图示例（内置测试图）返回:');
    ocrText.split('\n').forEach(function (line) { log('         ' + line); });
  } else {
    log(C.warn + ' 看图示例无返回内容' + (ocr._error ? ': ' + ocr._error : ''));
  }
}

function main() {
  banner();
  stepEmbedNode();
  const installed = stepInstall();
  if (installed) stepAutoRun();
  log('');
  log('  ============================================================');
  if (installed) {
    log('   全部完成。重启 agent 后视觉能力自动生效。');
  } else {
    log('   安装未能完成，请检查上方日志。');
  }
  log('   窗口保持打开，按任意键退出...');
  log('  ============================================================');
  log('');
  process.exitCode = installed ? 0 : 1;
}

main();
