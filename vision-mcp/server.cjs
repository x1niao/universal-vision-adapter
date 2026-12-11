/**
 * WorkBuddy Universal Vision Adapter - MCP stdio server
 *
 * 设计目标：路径无关 + 输入形式无关。所有路径基于 __dirname 反推，
 * 整个 ~/.workbuddy 可随用户/盘符自由搬迁；图片可来自本地路径、base64、data URI 或 http(s) URL。
 *
 * 工具：describe_image / ocr_image / image_caption / image_to_text / vision_status
 * 降级链：VL 模型（读 models.json 自带 url+apiKey） -> Tesseract（含小图放大预处理） -> ocr.py -> 元数据
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const { execFileSync } = require('child_process');

// ===== 动态路径（核心：不写死任何用户目录 / 盘符）=====
const WB_ROOT = process.env.WORKBUDDY_HOME
  ? path.resolve(process.env.WORKBUDDY_HOME)
  : path.resolve(__dirname, '..');
const MODELS_PATH = path.join(WB_ROOT, 'models.json');
const OCR_PY = path.join(WB_ROOT, 'skills', 'image-ocr', 'ocr.py');

// ===== Tesseract 探测（环境变量 -> 常见路径 -> PATH）=====
function findTesseract() {
  const candidates = [];
  if (process.env.TESSERACT_PATH) candidates.push(process.env.TESSERACT_PATH);
  candidates.push('C:/Program Files/Tesseract-OCR/tesseract.exe');
  candidates.push('C:/Program Files (x86)/Tesseract-OCR/tesseract.exe');
  candidates.push(path.join(os.homedir(), 'AppData/Local/Programs/Tesseract-OCR/tesseract.exe'));
  candidates.push('/usr/bin/tesseract');
  candidates.push('/usr/local/bin/tesseract');
  candidates.push('tesseract'); // PATH
  for (const c of candidates) {
    if (!c) continue;
    try {
      execFileSync(c, ['--version'], { stdio: 'ignore', timeout: 5000 });
      return c;
    } catch (e) { /* 继续探测下一个 */ }
  }
  return null;
}
let _tess = undefined;
function getTesseract() {
  if (_tess === undefined) _tess = findTesseract();
  return _tess;
}

// ===== VL 模型加载（从 models.json 动态读取，绝不写死密钥）=====
let vlModels = [];
function loadVlModels() {
  vlModels = [];
  try {
    const models = JSON.parse(fs.readFileSync(MODELS_PATH, 'utf8'));
    if (Array.isArray(models)) {
      vlModels = models.filter(function (m) {
        return m && m.supportsImages === true && typeof m.url === 'string' && m.url;
      });
    }
  } catch (e) { /* 无 models.json 则仅 OCR 降级 */ }
  return vlModels;
}
loadVlModels();

// ===== HTTP POST（支持 http / https）=====
function httpPostJson(fullUrl, apiKey, body, timeoutMs) {
  timeoutMs = timeoutMs || 90000;
  return new Promise(function (resolve, reject) {
    let parsed;
    try { parsed = new URL(fullUrl); }
    catch (e) { reject(new Error('无效的模型 URL: ' + fullUrl)); return; }
    const lib = parsed.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    };
    if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;
    const options = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + (parsed.search || ''),
      method: 'POST',
      headers: headers,
      timeout: timeoutMs,
    };
    const req = lib.request(options, function (res) {
      let data = '';
      res.on('data', function (chunk) { data += chunk; });
      res.on('end', function () { resolve({ status: res.statusCode, body: data }); });
    });
    req.on('error', reject);
    req.on('timeout', function () { req.destroy(new Error('请求超时')); });
    req.write(payload);
    req.end();
  });
}

function mimeFromPath(imagePath) {
  const ext = path.extname(imagePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.bmp') return 'image/bmp';
  return 'image/png';
}

// ===== 调用 VL 模型直接看图 =====
async function callVLModel(imagePath, question) {
  let buf;
  try { buf = fs.readFileSync(imagePath); }
  catch (e) { throw new Error('无法读取图片文件: ' + e.message); }
  const imageBase64 = buf.toString('base64');
  const mime = mimeFromPath(imagePath);
  loadVlModels();
  if (!vlModels.length) throw new Error('models.json 中没有 supportsImages=true 的模型');

  const errors = [];
  for (const m of vlModels) {
    const body = {
      model: m.id,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: question || '请详细描述这张图片的内容。' },
          { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + imageBase64 } },
        ],
      }],
      max_tokens: 2048,
      temperature: 0.1,
    };
    try {
      const resp = await httpPostJson(m.url, m.apiKey || '', body, 90000);
      if (resp.status === 200) {
        const parsed = JSON.parse(resp.body);
        const choice = parsed.choices && parsed.choices[0];
        const content = choice && choice.message ? choice.message.content : JSON.stringify(parsed);
        return { text: content, provider: 'vl:' + (m.name || m.id) };
      }
      errors.push((m.id || m.name) + ': HTTP ' + resp.status);
    } catch (e) {
      errors.push((m.id || m.name) + ': ' + e.message);
    }
  }
  throw new Error('所有 VL 模型调用均失败: ' + errors.join(' | '));
}

// ===== OCR 降级 =====
// 小图放大预处理：12px 小字截图实测原图识别错误、放大 2 倍后完全正确。
// 设计：纯 Node 读尺寸（零依赖）+ PowerShell System.Drawing 放大（Windows 内置），
// 任何异常静默回退原图，绝不破坏原有降级链。
const UPSCALE_MIN_DIM = 2200;   // 最大边小于此值视为小图（与 Tesseract_OCR 项目一致）
const UPSCALE_SCALE = 2;        // 放大倍数

// 只读文件头获取 PNG/JPEG/GIF/BMP 尺寸，无需第三方图像库
function imageDimensions(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(64);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n >= 24) {
        // PNG: 8字节签名 + IHDR(4) + 宽(4) + 高(4)
        if (buf.slice(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
          return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
        }
        // GIF: 'GIF8' + 宽(2) + 高(2)
        if (buf.slice(0, 4).toString() === 'GIF8') {
          return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
        }
        // BMP: 'BM' + 宽(4) @18 + 高(4) @22
        if (buf.slice(0, 2).toString() === 'BM') {
          return { w: buf.readInt32LE(18), h: Math.abs(buf.readInt32LE(22)) };
        }
        // JPEG: 扫描 SOF 标记获取尺寸
        if (buf[0] === 0xFF && buf[1] === 0xD8) {
          const full = fs.readFileSync(file);
          let i = 2;
          while (i < full.length - 9) {
            if (full[i] !== 0xFF) { i++; continue; }
            const m = full[i + 1];
            if (m === 0xC0 || m === 0xC1 || m === 0xC2 || m === 0xC3 ||
                m === 0xC5 || m === 0xC6 || m === 0xC7 || m === 0xC9 ||
                m === 0xCA || m === 0xCB || m === 0xCD || m === 0xCE || m === 0xCF) {
              return { w: full.readUInt16BE(i + 7), h: full.readUInt16BE(i + 5) };
            }
            if (m === 0xD8 || m === 0xD9 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
            const len = full.readUInt16BE(i + 2);
            if (len < 2) break;
            i += 2 + len;
          }
        }
      }
    } finally { fs.closeSync(fd); }
  } catch (e) { /* 尺寸读取失败则视为大图，不放大 */ }
  return null;
}

// 用 PowerShell + System.Drawing（Windows 内置）放大图片，成功返回临时文件路径，失败返回 null
function upscaleImage(file) {
  const dim = imageDimensions(file);
  if (!dim || !dim.w || !dim.h) return null;
  if (Math.max(dim.w, dim.h) >= UPSCALE_MIN_DIM) return null; // 大图无需放大
  try {
    const ps = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    if (!fs.existsSync(ps)) return null; // 非 Windows 环境静默跳过
    const out = tempImagePath('.png');
    // 内嵌脚本：与 Tesseract_OCR/ocr_preprocess.ps1 同款高质量双三次插值
    const script = [
      '$ErrorActionPreference="Stop"',
      'Add-Type -AssemblyName System.Drawing',
      '$img=[System.Drawing.Image]::FromFile(' + JSON.stringify(file) + ')',
      'try{',
      '  $nw=' + Math.round(dim.w * UPSCALE_SCALE) + '; $nh=' + Math.round(dim.h * UPSCALE_SCALE),
      '  $bmp=New-Object System.Drawing.Bitmap($nw,$nh)',
      '  try{',
      '    $g=[System.Drawing.Graphics]::FromImage($bmp)',
      '    try{',
      '      $g.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
      '      $g.PixelOffsetMode=[System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality',
      '      $g.SmoothingMode=[System.Drawing.Drawing2D.SmoothingMode]::HighQuality',
      '      $g.DrawImage($img,0,0,$nw,$nh)',
      '    }finally{$g.Dispose()}',
      '    $bmp.Save(' + JSON.stringify(out) + ',[System.Drawing.Imaging.ImageFormat]::Png)',
      '  }finally{$bmp.Dispose()}',
      '}finally{$img.Dispose()}',
    ].join('\n');
    execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'ignore', timeout: 30000,
    });
    return fs.existsSync(out) && fs.statSync(out).size > 0 ? out : null;
  } catch (e) { return null; }
}

function runTesseract(imagePath, lang) {
  const tess = getTesseract();
  if (!tess) return null;
  // 小图先放大再识别；放大失败自动回退原图
  const upscaled = upscaleImage(imagePath);
  const target = upscaled || imagePath;
  try {
    const out = execFileSync(tess, [target, 'stdout', '-l', lang, '--psm', '6'], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 60000,
    });
    return (out || '').trim() || null;
  } catch (e) { return null; }
  finally {
    if (upscaled) { try { fs.unlinkSync(upscaled); } catch (e) { /* 忽略清理失败 */ } }
  }
}

function ocrImage(imagePath, lang) {
  lang = lang || 'chi_sim+eng';
  const t = runTesseract(imagePath, lang);
  if (t) return { text: t, provider: 'tesseract' };
  if (fs.existsSync(OCR_PY)) {
    try {
      const out = execFileSync('python', [OCR_PY, imagePath, '--json'], {
        encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, timeout: 60000,
      });
      const r = JSON.parse(out);
      if (r && r.text) return { text: r.text, provider: 'ocr-py' };
    } catch (e) { /* 继续 */ }
  }
  return { text: null, provider: null, error: 'OCR 不可用（未找到 Tesseract，且 ocr.py 无凭据或调用失败）' };
}

// ===== 图片来源解析（本地路径 / base64 / data URI / http URL）=====
function validateImage(p) {
  if (!p || typeof p !== 'string') throw new Error('无效的图片路径');
  const resolved = path.resolve(p);
  if (!fs.existsSync(resolved)) throw new Error('图片不存在: ' + resolved);
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) throw new Error('不是图片文件: ' + resolved);
  if (stat.size > 20 * 1024 * 1024) throw new Error('图片超过 20MB，请先缩小后再处理: ' + resolved);
  return resolved;
}

function tempImagePath(ext) {
  return path.join(os.tmpdir(), 'uvision-' + process.pid + '-' + Date.now() + '-' +
    Math.random().toString(36).slice(2) + (ext || '.png'));
}

function extFromMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.indexOf('jpeg') !== -1) return '.jpg';
  if (m.indexOf('webp') !== -1) return '.webp';
  if (m.indexOf('gif') !== -1) return '.gif';
  if (m.indexOf('bmp') !== -1) return '.bmp';
  return '.png';
}

function writeBase64Image(b64, mime) {
  if (typeof b64 !== 'string' || !b64.trim()) throw new Error('image_base64 内容为空');
  const m = b64.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.*)$/s);
  const realB64 = m ? m[2] : b64;
  const realMime = m ? m[1] : mime;
  const p = tempImagePath(extFromMime(realMime));
  fs.writeFileSync(p, Buffer.from(realB64, 'base64'));
  return { path: p, temp: true };
}

function downloadImage(urlStr) {
  return new Promise(function (resolve, reject) {
    let u;
    try { u = new URL(urlStr); }
    catch (e) { reject(new Error('无效的 image_url: ' + urlStr)); return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(new Error('image_url 仅支持 http/https 协议')); return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { timeout: 30000 }, function (res) {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('图片下载失败: HTTP ' + res.statusCode)); return;
      }
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        const buf = Buffer.concat(chunks);
        const ext = extFromMime(res.headers['content-type'] || '');
        const p = tempImagePath(ext);
        try { fs.writeFileSync(p, buf); resolve({ path: p, temp: true }); }
        catch (e) { reject(new Error('保存下载图片失败: ' + e.message)); }
      });
    });
    req.on('error', reject);
    req.on('timeout', function () { req.destroy(new Error('图片下载超时')); });
  });
}

// 统一解析参数中的图片来源
async function resolveImageSource(args) {
  args = args || {};

  // 统一识别 data URI / http(s) / 本地路径 / 裸 base64，兼容不同 agent 的传参习惯
  async function resolveFlexible(value, fieldName) {
    const s = String(value || '').trim();
    if (!s) throw new Error(fieldName + ' 内容为空');
    if (/^data:image\//i.test(s)) return writeBase64Image(s, null);
    if (/^https?:\/\//i.test(s)) return await downloadImage(s);
    // 关键：有些 agent 把本地路径塞进 image / image_url，必须先识别为文件
    const local = path.resolve(s);
    if (fs.existsSync(local) && fs.statSync(local).isFile()) return { path: local, temp: false };
    if (/^[A-Za-z0-9+/=\s]+$/.test(s)) return writeBase64Image(s, null);
    throw new Error(fieldName + ' 无法识别：请提供本地路径、data URI、http(s) URL 或 base64');
  }

  if (args.image_url) return await resolveFlexible(args.image_url, 'image_url');
  if (args.image_base64) return writeBase64Image(args.image_base64, args.mime);
  if (args.image) return await resolveFlexible(args.image, 'image');
  if (args.image_path) return { path: path.resolve(args.image_path), temp: false };
  throw new Error('缺少图片参数：请提供 image_path / image_base64 / image / image_url 之一');
}

// 材料化 + 校验 + 处理后清理临时文件
async function withImage(args, fn) {
  const src = await resolveImageSource(args);
  try {
    const valid = validateImage(src.path);
    return await fn(valid);
  } finally {
    if (src.temp) { try { fs.unlinkSync(src.path); } catch (e) { /* 忽略清理失败 */ } }
  }
}

// ===== 工具实现 =====
async function describeImageAsync(args) {
  return withImage(args, async function (resolved) {
    const question = args.question;
    const parts = ['[视觉适配] 图片: ' + resolved];
    try {
      const vl = await callVLModel(resolved, question);
      if (vl.text) {
        parts.push('[VL 视觉描述 | ' + vl.provider + ']');
        parts.push(vl.text);
        const ocr = ocrImage(resolved);
        if (ocr.text) parts.push('[OCR 文字辅助] ' + ocr.text);
        return parts.join('\n');
      }
    } catch (e) {
      parts.push('[VL 降级] ' + e.message);
    }
    const ocr = ocrImage(resolved);
    if (ocr.text) parts.push('[OCR 文字] ' + ocr.text);
    else parts.push('[提示] ' + (ocr.error || 'OCR 未返回文字'));
    if (question) parts.push('[用户问题] ' + question);
    loadVlModels();
    parts.push('[可用视觉模型] ' + (vlModels.length
      ? vlModels.map(function (m) { return m.name || m.id; }).join(', ')
      : '无'));
    parts.push('[状态] VL 不可用，已降级为 OCR / 元数据');
    return parts.join('\n');
  });
}

async function ocrText(args) {
  return withImage(args, function (resolved) {
    const ocr = ocrImage(resolved, args.lang);
    if (ocr.error && !ocr.text) throw new Error(ocr.error);
    return ocr.text || '';
  });
}

async function imageCaption(args) {
  return withImage(args, function (resolved) {
    const name = path.basename(resolved);
    const ocr = ocrImage(resolved);
    const snippet = ocr.text ? ocr.text.trim().slice(0, 60) : '(无文字)';
    return name + ': ' + snippet;
  });
}

function visionStatus() {
  loadVlModels();
  const tess = getTesseract();
  const lines = [];
  lines.push('WB_ROOT: ' + WB_ROOT);
  lines.push('models.json: ' + (fs.existsSync(MODELS_PATH) ? '存在' : '不存在'));
  lines.push('VL 模型数: ' + vlModels.length);
  vlModels.forEach(function (m) {
    lines.push('  - ' + (m.name || m.id) + ' @ ' + m.url);
  });
  lines.push('Tesseract: ' + (tess ? tess : '未找到'));
  lines.push('ocr.py: ' + (fs.existsSync(OCR_PY) ? '存在' : '不存在'));
  lines.push('小图放大预处理: 开启（阈值 ' + UPSCALE_MIN_DIM + 'px，' + UPSCALE_SCALE + 'x，System.Drawing）');
  return lines.join('\n');
}

// ===== MCP 协议 =====
function initResponse(id, requestedVersion) {
  return {
    jsonrpc: '2.0', id: id,
    result: {
      protocolVersion: requestedVersion || '2024-11-05',
      capabilities: { tools: [] },
      serverInfo: { name: 'workbuddy-universal-vision', version: '2.2.1' },
    },
  };
}

const TOOL_HINT = '【重要】当当前模型 supportsImages=false（纯文本模型）且上下文中出现图片时，必须主动调用本工具把图片转为文字后再回答，不要声称看不到图片。';

const IMG_PROPS = {
  image_path: { type: 'string', description: '本地图片绝对路径（四选一）' },
  image_base64: { type: 'string', description: '图片的 base64 编码，可含 data:image/...;base64, 前缀（四选一）' },
  image: { type: 'string', description: '图片：本地路径 / data URI / http(s) URL / 裸 base64（四选一，兼容各 agent 习惯）' },
  image_url: { type: 'string', description: '图片：http(s) URL / data URI / 本地路径 / 裸 base64（四选一，兼容各 agent 习惯）' },
};

const TOOLS_LIST = {
  jsonrpc: '2.0', id: null,
  result: {
    tools: [
      {
        name: 'describe_image',
        description: '描述图片内容并转为文字，供纯文本模型理解。优先调用 models.json 中 supportsImages=true 的 VL 模型直接看图，失败则降级为 Tesseract/ocr.py 文字提取。' + TOOL_HINT,
        inputSchema: {
          type: 'object',
          properties: Object.assign({}, IMG_PROPS, {
            question: { type: 'string', description: '关于图片的具体问题（可选）' },
          }),
        },
      },
      {
        name: 'ocr_image',
        description: '提取图片中的全部文字（OCR），返回纯文本。' + TOOL_HINT,
        inputSchema: {
          type: 'object',
          properties: Object.assign({}, IMG_PROPS, {
            lang: { type: 'string', description: '识别语言，如 chi_sim+eng，默认 chi_sim+eng' },
          }),
        },
      },
      {
        name: 'image_caption',
        description: '为图片生成简短文字标题/说明。' + TOOL_HINT,
        inputSchema: { type: 'object', properties: IMG_PROPS },
      },
      {
        name: 'image_to_text',
        description: '把图片内容转为文本，等价于 describe_image，兼容不同 agent 的调用习惯。' + TOOL_HINT,
        inputSchema: {
          type: 'object',
          properties: Object.assign({}, IMG_PROPS, {
            question: { type: 'string', description: '关于图片的具体问题（可选）' },
          }),
        },
      },
      {
        name: 'vision_status',
        description: '诊断视觉适配层状态：WB_ROOT、可用 VL 模型、Tesseract 探测结果、ocr.py 是否存在。',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
  },
};

function handleRequest(line) {
  let req;
  try { req = JSON.parse(line); }
  catch (e) {
    return JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    return JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  }
  const id = req.id;
  if (req.method === 'initialize') {
    const pv = req.params && req.params.protocolVersion;
    return JSON.stringify(initResponse(id, pv));
  }
  if (req.method === 'initialized') return null;
  if (req.method === 'tools/list') return JSON.stringify(Object.assign({}, TOOLS_LIST, { id: id }));
  if (req.method === 'tools/call') {
    const params = req.params || {};
    const name = params.name;
    const args = params.arguments || {};
    // 在 async 内部完整捕获异常，确保错误响应携带原始 id
    const p = (async function () {
      try {
        let resultText;
        switch (name) {
          case 'describe_image':
          case 'image_to_text':
            resultText = await describeImageAsync(args);
            break;
          case 'ocr_image':
            resultText = await ocrText(args);
            break;
          case 'image_caption':
            resultText = await imageCaption(args);
            break;
          case 'vision_status':
            resultText = visionStatus();
            break;
          default:
            return JSON.stringify({ jsonrpc: '2.0', id: id, error: { code: -32601, message: 'Method not found: ' + name } });
        }
        return JSON.stringify({
          jsonrpc: '2.0', id: id,
          result: { content: [{ type: 'text', text: resultText }] },
        });
      } catch (e) {
        return JSON.stringify({
          jsonrpc: '2.0', id: id,
          error: { code: -32603, message: e && e.message ? e.message : String(e) },
        });
      }
    })();
    return p;
  }
  return JSON.stringify({ jsonrpc: '2.0', id: id, error: { code: -32601, message: 'Method not found: ' + req.method } });
}

const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', function (line) {
  const resp = handleRequest(line);
  if (resp && resp.then) {
    resp.then(function (r) { if (r) process.stdout.write(r + '\n'); })
      .catch(function (e) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: null, error: { code: -32603, message: e.message },
        }) + '\n');
      });
  } else if (resp) {
    process.stdout.write(resp + '\n');
  }
});
