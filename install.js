/**
 * Universal Vision Adapter - Multi-Agent Installer
 *
 * 一次安装，向所有已探测到的 AI agent 注册 vision-adapter MCP 服务并注入触发规则。
 * 支持：WorkBuddy / Claude Desktop / Claude Code / Cursor / Cline / Windsurf / Gemini CLI / Codex(TOML) / VS Code / DeepSeek Harness(YAML patch)
 *
 * 路径无关：所有目标路径基于 os.homedir() / APPDATA / WORKBUDDY_HOME 动态解析，
 * 源文件基于本脚本所在目录（__dirname）解析。整个 OCR 文件夹复制到任意机器即可安装。
 *
 * 零依赖：若安装包内附带 runtime/node.exe，会安装到 ~/.workbuddy/binaries/vision-node/，
 * 并让所有 MCP 配置指向该内嵌 Node，目标机无需预先安装 Node.js。
 *
 * 幂等：可重复运行；所有配置合并而非覆盖，仅管理 vision-adapter 条目；规则用标记块替换。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const VERSION = '2.3.2';

const SOURCE = __dirname;
const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
const WB_ROOT = process.env.WORKBUDDY_HOME
  ? path.resolve(process.env.WORKBUDDY_HOME)
  : path.join(HOME, '.workbuddy');
// 安装器会创建 WB_ROOT 来放服务与内嵌 Node；探测 WorkBuddy 必须以“安装前是否已存在”为准，
// 否则任何新机器都会被误判成已装 WorkBuddy。
// 首次由安装器自行创建的根目录会打标记，后续启动不再把它当 WorkBuddy；
// 真实已安装的 WorkBuddy 根目录没有这个标记，仍会正常重复注册。显式 WORKBUDDY_HOME 视为用户指定。
const WB_ROOT_PREEXISTING = fs.existsSync(WB_ROOT);
const WB_CREATED_MARKER = path.join(WB_ROOT, '.vision-adapter-created-root');
// DeepSeek Harness（dsh）：优先 DSH_HOME，否则 ~/.dsh
const DSH_ROOT = process.env.DSH_HOME
  ? path.resolve(process.env.DSH_HOME)
  : path.join(HOME, '.dsh');
const VISION_DIR = path.join(WB_ROOT, 'vision-mcp');
const SERVER = path.join(VISION_DIR, 'server.cjs');
const SKILL_DIR = path.join(WB_ROOT, 'skills', 'universal-vision');
const FORCE_ALL = process.argv.includes('--all');
const NO_EMBED = process.argv.includes('--no-embed');

// 内嵌 Node：源在安装包 runtime/node.exe，目标在 WB_ROOT/binaries/vision-node/node.exe
const NODE_SRC = path.join(SOURCE, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
const NODE_DIR = path.join(WB_ROOT, 'binaries', 'vision-node');
const NODE_DST = path.join(NODE_DIR, path.basename(NODE_SRC));
const HAS_EMBEDDED_NODE = fs.existsSync(NODE_SRC) && !NO_EMBED;
let NODE_CMD = 'node'; // 默认回退到 PATH
const NODE_EXPR = "require(require('path').join(process.env.WORKBUDDY_HOME||require('path').join(require('os').homedir(),'.workbuddy'),'vision-mcp','server.cjs'))";

const BEGIN = '<!-- VISION-ADAPTER-BEGIN -->';
const END = '<!-- VISION-ADAPTER-END -->';

// 规则正文：精简、跨 agent 通用。各 agent 用各自标记包裹。
const RULE_BODY = [
  '## 全局视觉能力（每次启动自动生效，无需任务设置）',
  '',
  '- 本机已挂载 vision-adapter MCP，提供 `describe_image` / `ocr_image` / `image_caption` / `image_to_text` / `vision_status` 五个工具，把图片转成纯文本，**任何文本模型都能消费**。',
  '- **强制规则**：只要任务中出现图片（用户附件、本地路径、工具返回图片）：',
  '  - 若当前模型 `supportsImages=true` → 直接看图。',
  '  - 否则（纯文本模型 / `supportsImages=false`）→ **主动**调用 `describe_image`（只需文字用 `ocr_image`）把图片转为文本再回答，**决不**以"看不到图片"为由放弃。',
  '- 诊断工具：`vision_status`（查看根目录、VL 模型、Tesseract、内嵌 Node）。',
].join('\n');

const RULE_MD = [BEGIN, RULE_BODY, END].join('\n');

// Cursor 项目规则需要 frontmatter
const RULE_MDC = [
  '---',
  'description: 让纯文本模型也能处理图片的全局视觉适配层触发规则',
  'globs: **/*',
  'alwaysApply: true',
  '---',
  RULE_MD,
].join('\n');

const stats = { agents: [], rules: [], errors: [] };

function log(msg) { console.log('[install] ' + msg); }
function ensureDir(p) { if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true }); }

function copyFile(src, dst) {
  if (!fs.existsSync(src)) { log('WARN 源文件不存在，跳过: ' + src); return false; }
  ensureDir(path.dirname(dst));
  fs.copyFileSync(src, dst);
  return true;
}

function replaceBlock(text, block) {
  const bi = text.indexOf(BEGIN);
  const ei = text.indexOf(END);
  if (bi !== -1 && ei !== -1 && ei > bi) text = text.slice(0, bi) + text.slice(ei + END.length);
  text = text.replace(/\s+$/, '');
  // 新建/空文件：不能有前导空行，否则 Cursor .mdc 的 frontmatter 不在首行会失效
  if (!text) return block + '\n';
  return text + '\n\n' + block + '\n';
}

// 标记块替换：幂等注入规则到任意 md 文件
function upsertBlock(file, block, label) {
  try {
    ensureDir(path.dirname(file));
    let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    // .mdc frontmatter 必须在首行，去除任何前导空白（含旧版本遗留的坏数据）
    if (file.endsWith('.mdc')) text = text.replace(/^\s+/, '');
    fs.writeFileSync(file, replaceBlock(text, block), 'utf8');
    stats.rules.push(label);
    log('OK   规则注入 -> ' + label + ' : ' + file);
    return true;
  } catch (e) {
    stats.errors.push(label + ': ' + e.message);
    log('WARN 规则注入失败 ' + label + ': ' + e.message);
    return false;
  }
}

// 合并 JSON 配置的 mcpServers（或自定义键），仅覆盖 vision-adapter
function upsertJsonMcp(file, serversKey, label) {
  try {
    ensureDir(path.dirname(file));
    let cfg = {};
    if (fs.existsSync(file)) {
      try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (e) {
        log('WARN ' + label + ' 配置解析失败，备份后重建: ' + e.message);
        fs.copyFileSync(file, file + '.bak-' + Date.now());
        cfg = {};
      }
    }
    if (!cfg[serversKey] || typeof cfg[serversKey] !== 'object') cfg[serversKey] = {};
    cfg[serversKey]['vision-adapter'] = {
      type: 'stdio',
      command: NODE_CMD,
      args: HAS_EMBEDDED_NODE ? [SERVER] : ['-e', NODE_EXPR],
      _comment: 'Universal Vision Adapter - installed by OCR installer',
    };
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    stats.agents.push(label);
    log('OK   MCP 注册 -> ' + label + ' : ' + file);
    return true;
  } catch (e) {
    stats.errors.push(label + ': ' + e.message);
    log('WARN MCP 注册失败 ' + label + ': ' + e.message);
    return false;
  }
}

// Codex 用 TOML：在标记段内写 [mcp_servers.vision-adapter]
function upsertTomlMcp(file, label) {
  try {
    ensureDir(path.dirname(file));
    let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const TBE = '# >>> VISION-ADAPTER-BEGIN >>>';
    const TEE = '# <<< VISION-ADAPTER-END <<<';
    const bi = text.indexOf(TBE);
    const ei = text.indexOf(TEE);
    if (bi !== -1 && ei !== -1 && ei > bi) text = text.slice(0, bi) + text.slice(ei + TEE.length);
    text = text.replace(/\s+$/, '');
    const cmd = NODE_CMD.replace(/\\/g, '/');
    let block;
    if (HAS_EMBEDDED_NODE) {
      block = [TBE, '[mcp_servers.vision-adapter]', 'command = "' + cmd + '"',
        'args = ["' + SERVER.replace(/\\/g, '/') + '"]', TEE].join('\n');
    } else {
      block = [TBE, '[mcp_servers.vision-adapter]', 'command = "' + cmd + '"',
        'args = ["-e", "' + NODE_EXPR.replace(/\\/g, '/').replace(/"/g, '\\"') + '"]', TEE].join('\n');
    }
    fs.writeFileSync(file, text + '\n\n' + block + '\n', 'utf8');
    stats.agents.push(label);
    log('OK   MCP 注册 -> ' + label + ' : ' + file);
    return true;
  } catch (e) {
    stats.errors.push(label + ': ' + e.message);
    log('WARN MCP 注册失败 ' + label + ': ' + e.message);
    return false;
  }
}

// DeepSeek Harness（dsh）用 YAML patch：顶层是数组，新增条目必须包在 "- insert:" 里，
// 否则会被静默跳过。固定 name='@deepseek-ai/dsh-mcp-client'，serverName 需全局唯一。
// 用标记块管理我们那一段 insert，幂等替换，不碰用户已有的其他 patch 条目。
function upsertDshYamlMcp(file, label) {
  try {
    ensureDir(path.dirname(file));
    let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const MBE = '# >>> VISION-ADAPTER-BEGIN >>>';
    const MEE = '# <<< VISION-ADAPTER-END <<<';
    const bi = text.indexOf(MBE);
    const ei = text.indexOf(MEE);
    if (bi !== -1 && ei !== -1 && ei > bi) text = text.slice(0, bi) + text.slice(ei + MEE.length);
    text = text.replace(/\s+$/, '');
    const cmd = NODE_CMD.replace(/\\/g, '/');
    const srv = SERVER.replace(/\\/g, '/');
    let argsYaml;
    if (HAS_EMBEDDED_NODE) {
      argsYaml = '        args: ["' + srv + '"]';
    } else {
      // dsh 的 env/args 快照启动后冻结，用裸值；-e 表达式里的双引号需转义
      const expr = NODE_EXPR.replace(/\\/g, '/').replace(/"/g, '\\"');
      argsYaml = '        args: ["-e", "' + expr + '"]';
    }
    const block = [
      MBE,
      '- insert:',
      '    - id: mcp-vision-adapter',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: vision',
      '        transport: stdio',
      '        command: "' + cmd + '"',
      argsYaml,
      '        toolCallTimeoutMs: 60000',
      '        failOnStartupError: false',
      MEE,
    ].join('\n');
    fs.writeFileSync(file, (text ? text + '\n\n' : '') + block + '\n', 'utf8');
    stats.agents.push(label);
    log('OK   MCP 注册 -> ' + label + ' : ' + file);
    return true;
  } catch (e) {
    stats.errors.push(label + ': ' + e.message);
    log('WARN MCP 注册失败 ' + label + ': ' + e.message);
    return false;
  }
}

function exists(p) { try { return fs.existsSync(p); } catch (e) { return false; } }
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } }

// agent 定义：detect() 判断是否已安装；mcp 配置路径；规则文件路径
function agentDefs() {
  return [
    {
      id: 'workbuddy', name: 'WorkBuddy',
      detect: () => !!process.env.WORKBUDDY_HOME || (WB_ROOT_PREEXISTING && !fs.existsSync(WB_CREATED_MARKER)),
      mcp: () => upsertJsonMcp(path.join(WB_ROOT, 'mcp.json'), 'mcpServers', 'WorkBuddy'),
      workbuddyRule: true,
    },
    {
      id: 'claude-desktop', name: 'Claude Desktop',
      detect: () => isDir(path.join(APPDATA, 'Claude')),
      mcp: () => upsertJsonMcp(path.join(APPDATA, 'Claude', 'claude_desktop_config.json'), 'mcpServers', 'Claude Desktop'),
      rule: null,
    },
    {
      id: 'claude-code', name: 'Claude Code',
      detect: () => isDir(path.join(HOME, '.claude')) || exists(path.join(HOME, '.claude.json')),
      mcp: () => upsertJsonMcp(path.join(HOME, '.claude.json'), 'mcpServers', 'Claude Code'),
      rule: () => upsertBlock(path.join(HOME, '.claude', 'CLAUDE.md'), RULE_MD, 'Claude Code'),
    },
    {
      id: 'cursor', name: 'Cursor',
      detect: () => isDir(path.join(HOME, '.cursor')),
      mcp: () => upsertJsonMcp(path.join(HOME, '.cursor', 'mcp.json'), 'mcpServers', 'Cursor'),
      rule: () => upsertBlock(path.join(HOME, '.cursor', 'rules', 'vision-adapter.mdc'), RULE_MDC, 'Cursor'),
    },
    {
      id: 'cline', name: 'Cline',
      detect: () => isDir(path.join(APPDATA, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev')),
      mcp: () => upsertJsonMcp(path.join(APPDATA, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'), 'mcpServers', 'Cline'),
      rule: () => upsertBlock(path.join(HOME, 'Documents', 'Cline', 'Rules', 'vision-adapter.md'), RULE_MD, 'Cline'),
    },
    {
      id: 'windsurf', name: 'Windsurf',
      detect: () => isDir(path.join(HOME, '.codeium', 'windsurf')),
      mcp: () => upsertJsonMcp(path.join(HOME, '.codeium', 'windsurf', 'mcp_config.json'), 'mcpServers', 'Windsurf'),
      rule: () => upsertBlock(path.join(HOME, '.codeium', 'windsurf', 'memories', 'global_rules.md'), RULE_MD, 'Windsurf'),
    },
    {
      id: 'gemini', name: 'Gemini CLI',
      detect: () => isDir(path.join(HOME, '.gemini')),
      mcp: () => upsertJsonMcp(path.join(HOME, '.gemini', 'settings.json'), 'mcpServers', 'Gemini CLI'),
      rule: () => upsertBlock(path.join(HOME, '.gemini', 'GEMINI.md'), RULE_MD, 'Gemini CLI'),
    },
    {
      id: 'codex', name: 'OpenAI Codex',
      detect: () => isDir(path.join(HOME, '.codex')),
      mcp: () => upsertTomlMcp(path.join(HOME, '.codex', 'config.toml'), 'Codex'),
      rule: () => upsertBlock(path.join(HOME, '.codex', 'AGENTS.md'), RULE_MD, 'Codex'),
    },
    {
      id: 'vscode', name: 'VS Code',
      detect: () => isDir(path.join(APPDATA, 'Code', 'User')),
      mcp: () => upsertJsonMcp(path.join(APPDATA, 'Code', 'User', 'mcp.json'), 'servers', 'VS Code'),
      rule: null,
    },
    {
      id: 'deepseek-harness', name: 'DeepSeek Harness',
      detect: () => isDir(DSH_ROOT) || !!process.env.DSH_HOME,
      mcp: () => upsertDshYamlMcp(path.join(DSH_ROOT, 'cordis.patch.yml'), 'DeepSeek Harness'),
      rule: () => upsertBlock(path.join(DSH_ROOT, 'AGENTS.md'), RULE_MD, 'DeepSeek Harness'),
    },
  ];
}

// WorkBuddy 规则注入：动态发现所有 user-*-personal/MEMORY.md
function workbuddyRule() {
  const dirs = [];
  try {
    fs.readdirSync(WB_ROOT, { withFileTypes: true }).forEach(function (ent) {
      if (ent.isDirectory() && /^user-.*-personal$/.test(ent.name)) {
        dirs.push(path.join(WB_ROOT, ent.name, 'MEMORY.md'));
      }
    });
  } catch (e) { log('WARN 无法扫描 WorkBuddy 用户目录: ' + e.message); }
  if (!dirs.length) { log('WARN 未发现 WorkBuddy user-*-personal 目录，跳过其规则注入'); return; }
  dirs.forEach(function (f) { upsertBlock(f, RULE_MD, 'WorkBuddy'); });
}

function installNode() {
  if (!HAS_EMBEDDED_NODE) {
    log('[i] 未发现内嵌 Node，回退使用 PATH 中的 node（目标机需预装 Node.js 18+）');
    return;
  }
  if (copyFile(NODE_SRC, NODE_DST)) {
    NODE_CMD = NODE_DST;
    log('OK   内嵌 Node 已安装 -> ' + NODE_DST + '（目标机零 Node 依赖）');
  }
}

function main() {
  log('版本: v' + VERSION);
  log('安装包目录: ' + SOURCE);
  log('用户主目录: ' + HOME);
  log('WorkBuddy 根: ' + WB_ROOT);
  log('模式: ' + (FORCE_ALL ? '强制全部 agent' : '探测已安装 agent') + (HAS_EMBEDDED_NODE ? ' + 内嵌 Node' : ' + PATH Node'));

  // 0. 若 WorkBuddy 根目录是安装器首次创建，打标记，避免下次误判为 WorkBuddy 已安装
  if (!WB_ROOT_PREEXISTING) {
    ensureDir(WB_ROOT);
    try { fs.writeFileSync(WB_CREATED_MARKER, 'created by Universal Vision Adapter installer\n', 'utf8'); }
    catch (e) { log('WARN 无法写入根目录标记: ' + e.message); }
  }

  // 1. 安装内嵌 Node（必须在写 MCP 配置之前，确定 NODE_CMD）
  installNode();

  // 2. 复制服务与技能
  copyFile(path.join(SOURCE, 'vision-mcp', 'server.cjs'), SERVER);
  const skillSrc = path.join(SOURCE, 'skills', 'universal-vision', 'SKILL.md');
  if (exists(skillSrc)) copyFile(skillSrc, path.join(SKILL_DIR, 'SKILL.md'));

  // 3. 遍历所有 agent：探测 -> 注入 MCP -> 注入规则
  const defs = agentDefs();
  const detected = [];
  defs.forEach(function (a) {
    const present = FORCE_ALL || a.detect();
    if (!present) { log('SKIP 未探测到 ' + a.name + '（可加 --all 强制写入）'); return; }
    detected.push(a.name);
    try { if (a.mcp) a.mcp(); } catch (e) { stats.errors.push(a.name + ' mcp: ' + e.message); }
    if (a.workbuddyRule) { workbuddyRule(); }
    else if (a.rule) { try { a.rule(); } catch (e) { stats.errors.push(a.name + ' rule: ' + e.message); } }
  });

  // 4. 汇总
  log('---- 安装汇总 ----');
  log('探测到 agent (' + detected.length + '): ' + (detected.join(', ') || '无'));
  log('MCP 注册成功 (' + stats.agents.length + '): ' + (stats.agents.join(', ') || '无'));
  log('规则注入成功 (' + stats.rules.length + '): ' + (stats.rules.join(', ') || '无'));
  if (stats.errors.length) log('失败 (' + stats.errors.length + '): ' + stats.errors.join(' | '));
  log('完成。重启对应 agent 后自动生效。');
}

// ---- UI prompt modes（bat 通过 Node 输出中文，规避 cmd 中文解析坑）----
function uiBanner() {
  console.log('');
  console.log('  ============================================================');
  console.log('   Universal Vision Adapter / 通用视觉适配层 多 Agent 一键安装 v' + VERSION);
  console.log('  ============================================================');
  console.log('');
}
function uiInfo() {
  console.log('  [i] Node.js     : ' + process.execPath);
  console.log('  [i] 安装包目录 : ' + SOURCE);
  console.log('  [i] 用户主目录 : ' + HOME);
  console.log('  [i] 内嵌 Node   : ' + (HAS_EMBEDDED_NODE ? '已发现，将随包安装' : '未发现，回退 PATH'));
  console.log('');
}
function uiDone(rc) {
  console.log('');
  if (String(rc) === '0') {
    console.log('  [完成] 安装成功。重启对应 agent 后视觉能力自动生效。');
    console.log('         支持：WorkBuddy / Claude / Cursor / Cline / Windsurf / Gemini / Codex / VS Code / DeepSeek Harness');
  } else {
    console.log('  [失败] 安装脚本返回错误码 ' + rc + '，请检查上方日志。');
  }
  console.log('');
  console.log('  窗口保持打开，方便查看完整日志。');
  console.log('  按任意键退出...');
}

const mode = process.argv[2];
if (mode === '--banner') uiBanner();
else if (mode === '--info') uiInfo();
else if (mode === '--done') uiDone(process.argv[3]);
else main();
