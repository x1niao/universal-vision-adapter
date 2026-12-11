---
name: universal-vision
display_name: "通用视觉适配（让纯文本模型支持看图）"
display_name_en: "Universal Vision Adapter"
version: 2.2.1
description_zh: "全局视觉适配层：任何文本模型（即使 supportsImages=false）在收到图片时，先通过全局 MCP 视觉适配器（describe_image/ocr_image/image_to_text）将图片转换为文本再理解；支持视觉的 VL 模型则直接看图。每次 agent 启动自动生效，无需任务设置。安装包路径无关，内嵌 Node，目标机无需预装 Node.js。"
description_en: "Universal vision adapter: text-only models auto-route images through the global MCP vision adapter to text, VL models see images directly. Active on every agent startup without task configuration."
---

# Universal Vision — 通用视觉适配层

**目的**：让任何挂载的任何文本模型（WorkBuddy 或其他 agent，纯文本或多模态）都能支持视觉，启动后自动生效。

**安装**：推荐使用一键包中的 `一键内嵌Node.bat`；常规安装运行 `安装视觉适配.bat`。整目录可复制到任意机器，路径无关，内嵌 Node 使目标机无需预装 Node.js。安装器会复制 `server.cjs`、注册 MCP、注入各 agent 的触发规则。

## 原理（多层降级）

1. **一级 — 原生多模态**：当前模型 `supportsImages=true` 时，直接将图片发给模型看图。
2. **二级 — 文本降级（对纯文本模型）**：当前模型不支持图像时，**主动**调用 MCP 工具 `vision-adapter`，把图片转成文本：
   - `describe_image(image, question?)` — 返回图片的文字 + 描述（文本）
   - `ocr_image(image, lang?)` — 提取图片中的全部文字
   - `image_caption(image)` — 生成简短文本说明
   - `image_to_text(image)` — 与 `describe_image` 等价的兼容入口
   - `vision_status()` — 诊断：WB_ROOT、VL 模型数、Tesseract、ocr.py、小图放大状态

   **图片参数四选一**，兼容各类 agent 传图习惯：
   - `image_path` — 本地路径
   - `image_base64` — 纯 base64，或带 `data:image/...;base64,` 前缀
   - `image` — 本地路径 / data URI / http(s) URL / 裸 base64
   - `image_url` — http(s) URL / data URI / 本地路径 / 裸 base64

   `describe_image` 内部优先用 `models.json` 里 `supportsImages=true` 的 VL 模型（读取其 url + apiKey，不写死任何密钥）直接看图；失败后依次降级为本机 Tesseract OCR（含小图放大预处理：最大边<2200px 时放大 2 倍，显著提升小字/截图识别率）→ `image-ocr` 技能的 `ocr.py` → 图片路径与降级说明。结果是纯文本，**任何模型都能消费**。

## 自动触发规则（无需用户指令）

当任务上下文中出现图片（用户发送/粘贴的附件、本地图片路径、或工具返回的图片路径）时：

- 当前模型支持图像输入 → 直接用视觉理解图片。
- 当前模型**不支持**图像输入 → **主动**调用 MCP 工具 `describe_image`（只需文字时用 `ocr_image`）拿到文本描述，再基于文本回答。**不要**因为“模型不支持图片”而直接放弃或声称看不到图片。

> 判断当前模型是否支持图像：看 `~/.workbuddy/models.json` 中该模型 id 的 `supportsImages` 字段；若不在该文件中（其他 agent 的模型），默认按不支持、走降级路径。

## 手动调用（兜底）

若运行环境未加载 MCP（工具清单里没有 `vision-adapter`），可用本机命令等价调用同一服务。该命令不含任何绝对路径，任意机器可用：

```bash
node -e "require(require('path').join(process.env.WORKBUDDY_HOME||require('path').join(require('os').homedir(),'.workbuddy'),'vision-mcp','server.cjs'))"
# 通过 stdio 发送 JSON-RPC:
#   {"jsonrpc":"2.0","id":1,"method":"tools/list"}
#   {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"describe_image","arguments":{"image_path":"D:/path/to/img.png"}}}
```

正常安装后无需这条命令：MCP 配置的 command 已指向内嵌 `node.exe`，args 为 `server.cjs` 绝对路径；仅 `--no-embed` 回退场景使用上面的动态 `-e` 形式。

无 Tesseract、无 VL 模型、且 `ocr.py` 无凭据时，至少返回图片路径与降级原因，不静默失败。

## 组成文件

| 路径 | 作用 |
|---|---|
| `~/.workbuddy/mcp.json` | MCP 注册：command 为内嵌 node.exe，args 为 server.cjs 绝对路径；无内嵌 Node 时回退 `-e` 动态定位 |
| `~/.workbuddy/vision-mcp/server.cjs` | 视觉适配 MCP 服务实现（stdio JSON-RPC，路径全动态） |
| `~/.workbuddy/skills/universal-vision/SKILL.md` | 本说明书 |
| `~/.workbuddy/skills/image-ocr/ocr.py` | OCR 后端兜底（需凭据） |
| `~/.workbuddy/user-*-personal/MEMORY.md` | WorkBuddy 注入的全局自动触发规则 |
| 其他 agent 的规则文件 | `CLAUDE.md` / `.mdc` / `GEMINI.md` / `AGENTS.md` / `cordis.patch.yml` 等，由 `install.js` 按 agent 注入 |

## 迁移到新机器

1. 复制整个 `OCR一键` 安装包目录（含 `一键内嵌Node.bat`、`bootstrap.js`、`install.js`、`vision-mcp\`、`skills\`、`runtime\`）到目标机器任意位置。
2. 双击 `一键内嵌Node.bat`：自动内嵌 Node、安装到所有已探测 agent、跑自检与看图示例。
3. 重启对应 agent。完成。
4. 若目标机器无 Tesseract、且 `models.json` 无 VL 模型，则只能返回降级说明；建议安装 Tesseract 或在 `models.json` 配置支持图像的模型。

## 验证

调用 `vision_status` 应返回 WB_ROOT、VL 模型列表、Tesseract 探测结果和小图放大状态；`tools/list` 应列出 `describe_image` 等五个工具。一键脚本的看图示例应返回 `VISION 2026 OK`。
