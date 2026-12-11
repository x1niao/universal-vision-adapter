# Universal Vision Adapter

> 让**任何文本模型**（即使 `supportsImages=false`）也能「看图」：图片先转成纯文本，再交给模型理解。
> 一次安装，agent 重启后自动生效，无需每次任务临时设置。

当前版本：server **v2.2.1** / 安装器与一键脚本 **v2.3.2**。

---

## 特性

- **路径无关**：安装包、用户目录、盘符随意搬移，配置与代码不写死路径。
- **多 Agent 通用**：一次安装，自动探测并注入 10 类 agent。
- **零 Node 依赖分发**：内嵌 Node.js v22，目标机无需预装 Node。
- **多层降级**：VL 模型 → Tesseract OCR（含小图放大）→ `ocr.py` → 降级说明，永不静默失败。
- **幂等安装**：重复运行不堆积规则、不覆盖用户已有 MCP 服务。
- **中文体验**：bat 纯 ASCII + CRLF，中文提示由 Node 输出，规避 cmd 编码坑。

## 支持的 Agent

| Agent | MCP 配置 | 规则文件 |
|---|---|---|
| WorkBuddy | `~/.workbuddy/mcp.json` | `user-*-personal/MEMORY.md` |
| Claude Desktop | `%APPDATA%\Claude\claude_desktop_config.json` | — |
| Claude Code | `~/.claude.json` | `~/.claude/CLAUDE.md` |
| Cursor | `~/.cursor/mcp.json` | `.cursor/rules/vision-adapter.mdc` |
| Cline | globalStorage 下的 `cline_mcp_settings.json` | `~/Documents/Cline/Rules/vision-adapter.md` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | `memories/global_rules.md` |
| Gemini CLI | `~/.gemini/settings.json` | `~/.gemini/GEMINI.md` |
| Codex | `~/.codex/config.toml`（TOML） | `~/.codex/AGENTS.md` |
| VS Code | `%APPDATA%\Code\User\mcp.json`（键 `servers`） | — |
| DeepSeek Harness | `~/.dsh/cordis.patch.yml`（YAML patch）或 `DSH_HOME` | `~/.dsh/AGENTS.md` |

## 快速开始

### 从源码安装（本仓库）

1. 本机先装 **Node.js 18+**（仅首次生成内嵌运行时需要）。
2. 把本仓库文件放到同一目录，双击 `一键内嵌Node.bat`。
3. 脚本自动完成三步：把当前 Node 内嵌到 `runtime/` → 安装到所有已探测 agent → 启动 MCP 自检与看图示例。
4. 看到 `VISION 2026 OK` 即成功，重启对应 agent 后工具自动生效。

> 生成过 `runtime/node.exe` 后，整个目录复制到别的机器就**不再需要预装 Node**。

### 已有分发包

直接双击 `通用视觉适配层_v2.3.2_多Agent一键.exe`，或解压 zip 后运行 `一键内嵌Node.bat`。

### 手动安装

```bash
node install.js            # 只写已探测到的 agent
node install.js --all      # 强制写入全部 10 类
node install.js --no-embed # 不装内嵌 Node，回退 PATH 中的 node
```

环境变量：`WORKBUDDY_HOME` 指定 WorkBuddy 根目录，`DSH_HOME` 指定 DeepSeek Harness 根目录，`USERPROFILE` + `APPDATA` 可模拟其他用户。

## 工具接口

| 工具 | 作用 |
|---|---|
| `describe_image` | 图片转文字描述（VL 优先，失败降级） |
| `ocr_image` | 提取图片中的全部文字 |
| `image_caption` | 生成简短标题 |
| `image_to_text` | 等价于 `describe_image` |
| `vision_status` | 诊断 WB_ROOT、VL 模型、Tesseract、ocr.py、小图放大状态 |

图片参数四选一：`image_path` / `image_base64` / `image` / `image_url`。后两者统一支持本地路径、data URI、http(s) URL 与裸 base64。

## 目录结构

```
.
├── install.js                       安装器（多 Agent 适配、幂等注入）
├── bootstrap.js                     一键脚本（内嵌 Node → 安装 → 自检）
├── 安装视觉适配.bat                  常规安装入口
├── 一键内嵌Node.bat                  一键安装入口（推荐）
├── vision-mcp/server.cjs            MCP stdio 服务本体
├── skills/universal-vision/SKILL.md agent 侧说明书
├── 开发技术总结.md                   维护/查错/升级文档
└── 兼容性测试记录_2026-12-10.md      多「别人」环境测试记录
```

## 生成可分发二进制

本仓库**不含** `runtime/node.exe`（约 84MB）、zip 与 exe，避免仓库体积过大。

- 运行 `一键内嵌Node.bat` 时，若 `runtime/` 为空，会自动把当前 `node.exe` 复制进去。
- 之后整个目录复制到任意机器即可零依赖运行。
- 打包 zip 用 Python `zipfile`（保留 UTF-8 中文文件名），不要用 PowerShell `Compress-Archive`。
- 打包 exe 用 WinRAR SFX，配置项 `ExecuteFileName="install_vision.bat"`，必须显式列出子目录，详见《开发技术总结》第 9 节。

## 工作原理

```
Agent 遇到图片
  → 规则要求纯文本模型主动调用 MCP
  → vision-adapter 把图片转成文本
  → 模型基于文本回答
```

识别链：`models.json` 中的 VL 模型 → Tesseract OCR（小图先 2x 放大）→ `ocr.py` → 图片路径与降级说明。密钥从 `models.json` 动态读取，不写死在代码里。

## 兼容性

- 5 个隔离「别人」环境（全 Agent、空格路径、中文路径旧配置自愈、环境变量重定向、仅 DeepSeek Harness）。
- 重复安装幂等、bat 双击、yaml/json 解析：**219 PASS / 0 FAIL**。
- 详见 `兼容性测试记录_2026-12-10.md`。

## 平台说明

Windows 为主。小图放大依赖 PowerShell + System.Drawing；非 Windows 环境自动跳过放大，直接用原图识别，功能不中断。

## 文档

- 《开发技术总结》— 架构、接口、部署、排错、打包、升级、变更历史、已知限制。
- 《兼容性测试记录》— 多环境测试矩阵、发现问题与修复、最终结果。
