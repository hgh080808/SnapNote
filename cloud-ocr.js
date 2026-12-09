/* 简记 SnapNote - 云端视觉大模型 OCR 模块
 * 手写粉笔字是本地 Tesseract 的弱项，视觉大模型能"看懂"连笔手写与公式。
 * 采用 OpenAI 兼容 chat/completions 协议，图片以 base64 直传。
 * 预设服务商：智谱 GLM-4V-Flash(永久免费) / 硅基流动 Qwen2.5-VL / 阿里百炼 qwen-vl / 自定义。
 * 密钥仅保存在本机 localStorage，照片只发送给用户所选服务商。
 */
window.CloudOCR = (function () {
  'use strict';

  var K = {
    provider: 'sn_vlm_provider',
    apiKey: 'sn_vlm_key',
    model: 'sn_vlm_model',
    endpoint: 'sn_vlm_endpoint'
  };

  // 预设服务商（均为 OpenAI 兼容接口）
  // cors: 该服务商是否允许浏览器直接跨域调用（已实测 OPTIONS 预检头）。
  // 智谱未开放 CORS，只有 Electron 主进程代理能绕过，浏览器版硬用它必然失败。
  var PRESETS = {
    zhipu: {
      name: '智谱 GLM-4.6V-Flash（免费 · 推荐）',
      endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
      model: 'glm-4.6v-flash',
      // 主模型排队时退而求其次的免费模型；仅在"访问量过大"时使用
      fallbackModel: 'glm-4v-flash',
      keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
      cors: false,
      maxTokens: 4096
    },
    siliconflow: {
      name: '硅基流动 Qwen2.5-VL（有免费额度）',
      endpoint: 'https://api.siliconflow.cn/v1/chat/completions',
      model: 'Qwen/Qwen2.5-VL-72B-Instruct',
      keyUrl: 'https://cloud.siliconflow.cn/account/ak',
      cors: true,
      maxTokens: 4096
    },
    dashscope: {
      name: '阿里百炼 qwen-vl-flash（限时免费）',
      endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      model: 'qwen-vl-flash',
      keyUrl: 'https://bailian.console.aliyun.com/',
      cors: true,
      maxTokens: 2048
    },
    custom: {
      name: '自定义（OpenAI 兼容）',
      endpoint: '',
      model: '',
      keyUrl: '',
      cors: true,
      maxTokens: 4096
    }
  };

  // 是否运行在 Electron 里（可走主进程代理，绕过跨域）
  function hasProxy() {
    return !!(window.electronAPI && window.electronAPI.cloudFetch);
  }

  function ls(k, v) {
    try {
      if (v === undefined) return localStorage.getItem(k) || '';
      localStorage.setItem(k, v);
    } catch (e) { return ''; }
    return '';
  }

  // 浏览器环境下智谱不通（无 CORS），默认选一个跨域可用的服务商，避免"填了密钥却一直失败"
  function defaultProvider() {
    return hasProxy() ? 'zhipu' : 'siliconflow';
  }

  function getConfig() {
    var p = ls(K.provider) || defaultProvider();
    var preset = PRESETS[p] || PRESETS[defaultProvider()];
    return {
      provider: p,
      apiKey: ls(K.apiKey),
      model: ls(K.model) || preset.model,
      endpoint: ls(K.endpoint) || preset.endpoint,
      preset: preset
    };
  }

  function saveConfig(c) {
    if (c.provider !== undefined) ls(K.provider, c.provider);
    if (c.apiKey !== undefined) ls(K.apiKey, c.apiKey);
    if (c.model !== undefined) ls(K.model, c.model);
    if (c.endpoint !== undefined) ls(K.endpoint, c.endpoint);
  }

  function hasCredentials() {
    var c = getConfig();
    return !!(c.apiKey && c.endpoint && c.model);
  }

  function getPresets() { return PRESETS; }

  // 切换服务商时应用其默认 endpoint/model
  function applyPreset(p) {
    var preset = PRESETS[p];
    if (!preset) return getConfig();
    saveConfig({ provider: p, endpoint: preset.endpoint, model: preset.model });
    return getConfig();
  }

  // 统一 fetch：Electron 用主进程代理绕过 CORS，否则浏览器直连
  async function fetchJson(url, opts) {
    // 桌面版优先走主进程代理（不受跨域限制）。代理失败时不能再静默吞掉原因：
    // 之前 catch 里直接回退浏览器直连，一旦直连也被跨域拦下，用户只看到"连不上"。
    var proxyErr = null;
    if (window.electronAPI && window.electronAPI.cloudFetch) {
      try {
        var r = await window.electronAPI.cloudFetch(url, opts);
        if (typeof r === 'string') return JSON.parse(r);
        return r;
      } catch (e) { proxyErr = e; }
    }
    var res;
    try {
      res = await fetch(url, opts);
    } catch (e) {
      if (proxyErr) {
        throw new Error('主进程代理失败（' + String(proxyErr && (proxyErr.message || proxyErr)).slice(0, 120) +
          '），浏览器直连也失败（' + String(e && e.message || e).slice(0, 80) + '）');
      }
      throw e;
    }
    var txt = await res.text();
    if (!res.ok) throw new Error('HTTP ' + res.status + '：' + txt.slice(0, 160));
    try { return JSON.parse(txt); }
    catch (e) { throw new Error('响应不是JSON：' + txt.slice(0, 160)); }
  }

  // 免费视觉模型在白天/晚高峰经常回"该模型当前访问量过大"（智谱 1305）、429、503。
  // 这不是密钥错，也不是断网，纯粹是排队——隔几秒重发基本就过了。
  // 之前一次就放弃，用户看到的就是"云端 AI 无法连接"，所以这里必须自己重试。
  var busyUntil = 0;   // 主模型排队的时间窗（毫秒时间戳），期间直接走备用模型
  var BUSY_RE = /访问量过大|稍后再试|请稍后|繁忙|拥堵|并发|busy|overload|too many|rate.?limit|429|503|1305/i;
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function isBusy(msg) { return BUSY_RE.test(String(msg || '')); }

  // 压缩图片为 base64。视觉模型对手写连笔的识别高度依赖分辨率：
  // 之前默认 1600 会让半幅画面里的板书只剩几十个像素宽，笔画直接糊掉，这是识别度低的主因之一。
  function compressForCloud(dataUrl, maxSide) {
    maxSide = maxSide || 2400;
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () {
        var longest = Math.max(img.width, img.height);
        // 已经够小就原样送出，只重编码为 JPEG（不做任何二值化/锐化，绝不破坏笔画）
        var s = Math.min(1, maxSide / longest);
        var c = document.createElement('canvas');
        c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
        var ctx = c.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, c.width, c.height);
        var out = c.toDataURL('image/jpeg', s < 1 ? 0.92 : 0.95);
        resolve(out.split(',')[1] || out);
      };
      img.onerror = function () { resolve((dataUrl.split(',')[1]) || dataUrl); };
      img.src = dataUrl;
    });
  }

  // 板书识别专用提示词。要点：强制逐行、公式 LaTeX、禁解释、看不清就标 ? 而不是编。
  // 第 3 条是踩坑换来的：模型习惯把整段推导写成 \begin{aligned}...&...\\...\end{aligned}，
  // 而下游是逐行渲染的，& 和 \\ 一出现 KaTeX 就整条报错，页面上就是一片红字。
  var PROMPT = '这是一张课堂板书照片（多为老师手写的粉笔字，也可能是白板笔或纸张）。' +
    '请把图中的文字完整、准确地转写成纯文本。\n' +
    '硬性要求：\n' +
    '1. 逐行转写，严格保持原图的行序与分行。不要把两行并成一行，也不要凭空断行；\n' +
    '2. 数学内容一律用 LaTeX：行内公式 $...$，独立成行的公式单独占一行并用 $$...$$ 包住。' +
    '例如分数 \\frac{a}{b}、积分 \\int_{a}^{b} f(x)\\,dx、上下标 x^{2}、极限 \\lim_{x\\to 0}、' +
    '求和 \\sum_{i=1}^{n}、向量 \\vec{a}、导数 f\'(x)、增量 \\Delta x；\n' +
    '2a. 矩阵、行列式、表格这类成块的结构必须整体转写，绝对不能拆散成一行一行或丢掉括号：\n' +
    '   - 圆括号矩阵用 \\begin{pmatrix} 元素 & 元素 \\\\ 元素 & 元素 \\end{pmatrix}；\n' +
    '   - 方括号矩阵用 \\begin{bmatrix} ... \\end{bmatrix}；\n' +
    '   - 行列式用 \\begin{vmatrix} ... \\end{vmatrix}（竖线），不要用 |a b; c d| 这种简写；\n' +
    '   - 表格 / 行列对齐的数据用 \\begin{array}{cc} ... \\end{array}，保留列名与单元格；\n' +
    '   以上环境整块写在同一行 $$...$$ 内；环境内部的 & 分列、双反斜杠换行是必需的，必须保留。' +
    '看不清的元素写 ?，保持行列数与原图一致；\n' +
    '2b. 模拟电路 / 数字电路板书：电路元件角标（V_{BE}、V_{CC}、I_{C}、R_{in}、R_{f}、A_{v}、g_{m}）、' +
    '频率与相位（\\omega、\\Omega、\\tau、\\varphi）、容抗 1/(j\\omega C)、感抗 j\\omega L、分贝 20\\lg|H(j\\omega)|、' +
    '传递函数 H(s)=\\frac{V_{o}(s)}{V_{i}(s)} 一律转成 LaTeX；数电逻辑用 \\land（与）、\\lor（或）、\\neg（非）、' +
    '\\oplus（异或）、\\odot（同或）、\\overline{}（取反 / 与非）；真值表用 \\begin{array}{c|c}...\\end{array}、' +
    '卡诺图用 \\begin{array}{cccc}...\\end{array} 整块转写并保留每格 0/1，整块写在同一行 $$...$$ 内。\n' +
    '   电路图、逻辑门符号、波形图、晶体管图形本身无法转成文字，不要试图用 LaTeX 画出来；' +
    '这些图形会由程序直接裁成图片插进笔记，你只转写图旁边的标注文字、元件参数、节点编号，' +
    '不要在图形位置输出「[电路图]」这类占位文字；\n' +
    '3. 多行推导必须拆成多行：每一步单独占一行、各自用 $$...$$ 包住。禁止使用 \\begin{aligned}、' +
    '\\begin{align} 这类对齐环境，也禁止在普通公式里用 & 对齐或双反斜杠换行；' +
    '第 2a 条允许的矩阵/行列式/表格环境除外；\n' +
    '4. 微分符号统一写 \\mathrm{d}（如 \\int u\\,\\mathrm{d}v），不要写成 \\mathbf{d}；' +
    '不要用 \\quad 之类的空白填充来假装对齐；\n' +
    '5. 只输出转写出的文字本身。不要任何解释、前言、结语、标题、markdown 代码块围栏；\n' +
    '6. 看不清或不确定的字用「?」代替，宁可标 ? 也不要猜。整行实在无法辨认就输出 ?；\n' +
    '7. 图中的箭头、括号、圈注、图注文字也要转写，按其在图中的位置穿插到对应行；\n' +
    '8. 手写连笔请按语义还原成正确的常用词（例如读起来像「微元去」的写法应还原为「微元法」），' +
    '但不要补充原图没有的内容；\n' +
    '9. 中英文混排按原样保留，英文单词不要拆开；例题编号按图中原样写（如「例13」「例题 2」），' +
    '不要把「例」字吞掉只留数字。';


  // 切片附加说明：告诉模型这只是整块板书的一段，边缘有重叠
  function bandPrompt(i, n) {
    return PROMPT + '\n\n补充：本次给的是同一块板书的一个横向切片（第 ' + i + '/' + n + ' 段）。' +
      '切片上下边缘与相邻段有重叠内容，请照常转写你实际看到的全部文字，多出来的重叠部分不必省略，也不要自行补全被切断的半行。';
  }

  // 解析模型返回内容：兼容 content 为字符串或 [{type:text,...}] 数组
  function extractContent(msg) {
    var c = msg && msg.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      return c.map(function (part) {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      }).join('');
    }
    return '';
  }

  // 清洗输出：去代码块围栏、去首尾空行
  function cleanOutput(text) {
    if (!text) return '';
    text = text.replace(/^\s*```[A-Za-z]*\s*\n?/, '').replace(/\n?```\s*$/, '');
    text = text.replace(/\r/g, '');
    // 模型在 aligned 环境里会用 \quad 当"对齐填充"，一输出就是几万个字符（实测单块
    // 能刷到 3000+ 字全是 \quad）。这种填充没有任何信息，还会把真正的公式挤出去。
    text = text.replace(/(?:\\q?quad\s*){3,}/g, '\\quad ');
    text = text.replace(/[ \t]{3,}/g, ' ');
    // 整行只有对齐命令/空白的，直接删掉
    text = text.split('\n').filter(function (ln) {
      var t = ln.trim();
      if (!t) return true;
      return t.replace(/\\q?quad|\\;|\\,|&|\\\\/g, '').replace(/[\s{}]/g, '').length > 0;
    }).join('\n');
    return text.replace(/\n{3,}/g, '\n\n').trim();
  }

  // 把底层报错翻译成能照着做的中文提示。跨域失败在浏览器里只表现为 "Failed to fetch"，
  // 用户完全看不出是 CORS，所以这里必须自己判。
  function mapError(e, cfg) {
    var m = String((e && e.message) || e || '');
    var noProxy = !hasProxy();
    if (/Failed to fetch|NetworkError|Load failed|Network request failed|CORS|跨域/i.test(m)) {
      if (noProxy && cfg && /bigmodel\.cn/.test(cfg.endpoint || '')) {
        return new Error('浏览器无法直连智谱（对方未开放跨域 CORS）。请改用「硅基流动」或「阿里百炼」，或改用 Windows 桌面版。');
      }
      return new Error('网络请求被拦截（可能是跨域或代理）。若在浏览器中使用，请换一个允许跨域的服务商；桌面版会自动走本地代理。');
    }
    if (/\b401\b|invalid[_ ]?api[_ ]?key|令牌|鉴权|认证失败|Unauthorized/i.test(m)) {
      return new Error('API Key 无效或已过期，请重新复制（注意不要带空格）。');
    }
    // 先判额度：额度用尽是充值问题，说成"排队"会让人白等
    if (/余额|额度|配额|欠费|quota|insufficient/i.test(m)) {
      return new Error('免费额度已用尽或账户欠费：' + m.slice(0, 80) + '。请到服务商后台确认额度。');
    }
    if (isBusy(m)) {
      return new Error('服务商当前排队（' + m.slice(0, 60) + '）。这和你的密钥、网络都无关，纯粹是免费模型人多；已自动重试仍没排上，请等 1~2 分钟再试，或在设置里换用「硅基流动 / 阿里百炼」。');
    }
    if (/\b404\b|model.*not.*found|no such model/i.test(m)) {
      return new Error('模型名不存在，请检查模型名是否为 ' + ((cfg && cfg.model) || '') + '。');
    }
    return e;
  }

  // 聊天接口的统一调用：发请求 → 解析 → 失败按"排队"重试。
  // 智谱有时用 HTTP 429 报忙，有时 HTTP 200 + error.code=1305，两条路都要认。
  async function requestChat(cfg, body, tries) {
    tries = tries || 4;
    var last = null;
    for (var i = 0; i < tries; i++) {
      try {
        var j = await fetchJson(cfg.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.apiKey },
          body: JSON.stringify(body)
        });
        if (j && j.error) {
          var em = (j.error && (j.error.message || j.error.msg)) || JSON.stringify(j.error);
          var code = String((j.error && j.error.code) || '');
          throw new Error('HTTP ' + (code || 'error') + '：' + em);
        }
        return j;
      } catch (e) {
        last = e;
        if (!isBusy(String((e && e.message) || e)) || i === tries - 1) throw mapError(e, cfg);
        await sleep(1200 * Math.pow(1.8, i)); // 1.2s / 2.2s / 3.9s
      }
    }
    throw mapError(last, cfg);
  }

  // 各模型的 max_tokens 上限不一样，超了直接 400 拒绝（智谱错误码 1210：
  // "max_tokens参数非法：限制数值范围[1,1024]"）。实测 glm-4v-flash 上限就是 1024，
  // 而预设里写的是 4096——所以"主模型排队 → 自动降级"这条路上，降级请求必然 400，
  // 用户看到的就是降级也没用。这里按模型夹一下，别让降级成为死路。
  var TOKEN_CAP = { 'glm-4v-flash': 1024, 'glm-4v': 1024, 'glm-4v-plus': 1024, 'qwen-vl-flash': 2048 };
  function clampTokens(model, want) {
    var cap = TOKEN_CAP[model];
    return cap ? Math.min(want, cap) : want;
  }

  // 测试连接用的探针图：320x120 白底黑字（1x1 的纯色图会被部分服务商判为无效图片）
  function makeProbeImage() {
    try {
      var c = document.createElement('canvas');
      c.width = 320; c.height = 120;
      var ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 320, 120);
      ctx.fillStyle = '#111';
      ctx.font = 'bold 44px sans-serif';
      ctx.fillText('TEST 123', 24, 72);
      return c.toDataURL('image/jpeg', 0.9).split(',')[1];
    } catch (e) {
      return 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+gX7nAAAAAElFTkSuQmCC';
    }
  }

  // 测试连接：发一张小图，验证密钥/端点/模型可用
  async function testConnection() {
    var c = getConfig();
    if (!c.apiKey) throw new Error('请先填写 API Key');
    if (!c.endpoint || !c.model) throw new Error('端点或模型未配置');
    var body = {
      model: c.model,
      messages: [{ role: 'user', content: [
        { type: 'text', text: '图里写了什么？只回答图中的字符。' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + makeProbeImage() } }
      ]}],
      max_tokens: 32,
      temperature: 0
    };
    // 自检只是探活，排队时重试两轮就够，别把自检拖成两分钟
    var j = await requestChat(c, body, 3);
    if (j.choices && j.choices.length) {
      var t = extractContent(j.choices[0].message);
      return { ok: true, reply: (t || '').trim().slice(0, 40) };
    }
    throw new Error('响应格式异常：' + JSON.stringify(j).slice(0, 120));
  }

  // 统一的一次"看图说话"：负责配置校验、压缩、请求、排队重试、模型降级。
  // prompt 由调用方决定（整页转写 / 切片 / 单区域 / 版面规划）。
  async function askVision(dataUrl, prompt, opt) {
    opt = opt || {};
    var c = getConfig();
    if (!c.apiKey) throw new Error('请先填写 API Key');
    if (!c.endpoint || !c.model) throw new Error('端点或模型未配置');
    if (!hasProxy() && c.preset && c.preset.cors === false) {
      // 提前拦下，别让用户等到请求超时才看到一个看不懂的 fetch 失败
      throw new Error('当前服务商不允许浏览器直连（跨域被拒）。请在「服务商」里改选硅基流动或阿里百炼，或改用 Windows 桌面版。');
    }
    var base64 = await compressForCloud(dataUrl, opt.maxSide || 2400);
    var maxTok = Math.max(1024, opt.maxTokens || (c.preset && c.preset.maxTokens) || 4096);
    var fb = c.preset && c.preset.fallbackModel;
    // 主模型正在排队时，这一页剩下的请求不必每次都先去撞墙：
    // 一张板书要发"1 次规划 + 每个区域各 1 次"，每次白等 3 轮 429 就是十几秒。
    var skipMain = !!(fb && fb !== c.model && Date.now() < busyUntil);
    var first = skipMain ? fb : c.model;
    var body = {
      model: first,
      messages: [{ role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + base64 } }
      ]}],
      temperature: 0,
      max_tokens: clampTokens(first, maxTok)
    };
    var j = null, e0 = null;
    try {
      j = await requestChat(c, body, skipMain ? 2 : 3);
    } catch (e) {
      e0 = e;
      if (isBusy(String((e && e.message) || e))) busyUntil = Date.now() + 90000;
      // 服务商嫌 token 太多：夹到下限再来一次，别因为一个数字参数就整页识别失败
      if (/1210|max_tokens|参数非法|invalid.*token/i.test(String((e && e.message) || e)) && body.max_tokens > 1024) {
        body.max_tokens = 1024;
        try { j = await requestChat(c, body, 2); } catch (e3) { e0 = e3; }
      }
    }
    if (!j) {
      // 换一个模型再试一次（主↔备），备用模型往往就是"不忙"的那个
      var alt = (first === c.model) ? fb : c.model;
      if (alt && alt !== first) {
        if (alt === c.model) busyUntil = 0;             // 回到主模型，重新给机会
        body.model = alt;
        body.max_tokens = clampTokens(alt, maxTok);
        try {
          j = await requestChat(Object.assign({}, c, { model: alt }), body, 2);
          if (alt !== c.model && typeof window.toast === 'function') {
            window.toast('主模型排队中，已自动改用 ' + alt + ' 识别', 4000);
          }
        } catch (e2) { throw e0 || e2; }
      } else throw e0;
    }
    var msg = j.choices && j.choices[0] && j.choices[0].message;
    if (!msg) throw new Error('响应无内容：' + JSON.stringify(j).slice(0, 120));
    // glm-4.6v-flash 是"先想再答"的推理模型：审校这种要动脑的任务，它会把 2048 个
    // token 全用在 reasoning 上，正文直接是空字符串，finish_reason=length。
    // 用户看到的就是"AI 没发现错误"，其实它一个字都没来得及说。
    // 所以撞到"被长度截断 + 正文为空"就把预算翻倍再来一次。
    for (var guard = 0; guard < 2; guard++) {
      var ch0 = j.choices && j.choices[0];
      var m0 = ch0 && ch0.message;
      if (!m0) break;
      var c0 = extractContent(m0);
      if (c0 && c0.trim()) break;
      if (ch0.finish_reason !== 'length') break;
      var want = Math.min((body.max_tokens || 1024) * 2, 8192);
      var next = clampTokens(body.model, want);
      if (next <= (body.max_tokens || 0)) break;
      body.max_tokens = next;
      try {
        j = await requestChat(Object.assign({}, c, { model: body.model }), body, 2);
      } catch (e) { break; }
    }
    msg = j.choices && j.choices[0] && j.choices[0].message;
    if (!msg) throw new Error('响应无内容：' + JSON.stringify(j).slice(0, 120));
    var finalText = extractContent(msg);
    if (!finalText || !finalText.trim()) {
      // 空正文不能当成"没发现问题"——那会让用户以为笔记是对的
      var fr = j.choices && j.choices[0] && j.choices[0].finish_reason;
      throw new Error(fr === 'length'
        ? '模型把输出额度全用在思考上了，没给出结果。请重试；若反复出现，在设置里把模型换成 glm-4v-flash。'
        : '模型没有返回任何内容，请重试');
    }
    return {
      text: cleanOutput(finalText),
      truncated: !!(j.choices[0] && j.choices[0].finish_reason === 'length')
    };
  }

  // 识别单张图片，返回纯文本（含 LaTeX 公式）
  // bandInfo: 可选 {i, n} —— 表示这是整块板书的第 i/n 段横切片
  async function recognizeImage(dataUrl, bandInfo) {
    var prompt = (bandInfo && bandInfo.n > 1) ? bandPrompt(bandInfo.i, bandInfo.n) : PROMPT;
    var r = await askVision(dataUrl, prompt);
    var out = r.text;
    // 被 max_tokens 截断时补一个标记，避免用户以为识别结果就这些
    if (r.truncated) out += '\n\n…（输出达到长度上限被截断，板书可能不完整）';
    return out;
  }

  /* ============ 版面规划：先划区、定顺序 ============ */
  // 只让模型干"看图分区"这一件事，输出极短（十几个框），几乎不会被长度限制拖累，
  // 也不容易像整页转写那样越读越乱。
  //
  // 坐标**不让模型自己换算**：实测它会把这个横向画面的 x 轴整体压缩（左右两栏报成
  // 20~180 而不是 120~520），而 y 轴却是对的。语言模型做比例算术就是不可靠。
  // 改成图上已经印好 10×10 网格和数字，它只要照着念"第几列到第几列、第几行到第几行"。
  var PLAN_PROMPT = '这是一张课堂板书或手写笔记的照片，**图上已经叠加了 10×10 的网格**。现在只做版面分析，不要转写文字。\n' +
    '网格说明：列号 0~9 从左到右，行号 0~9 从上到下，数字印在图片的上边、下边、左边、右边。\n' +
    '任务：\n' +
    '1. 把内容划分成若干区域。一个区域 = 语义上连续的一块（一段板书、一个公式块、一张插图、一行标题）；' +
    '矩阵、行列式、表格要整块框成同一个区域（标为 formula 或 table），不要按行拆成多个区域；' +
    '电路图、逻辑门图、波形图、晶体管符号图、卡诺图格子图要整块框成 figure，' +
    '框到图形外轮廓即可，不要把图旁的文字也框进去；\n' +
    '2. 按正常人阅读的顺序排列区域：多栏时先读完整一栏再读下一栏，同栏内从上到下；\n' +
    '3. 每个区域用「第几列到第几列、第几行到第几行」表示范围（首尾都包含），不需要精确到格子边缘；\n' +
    '4. 只输出 JSON 数组，不要解释、不要 markdown 代码块、不要前后缀文字。\n' +
    '格式：[{"cells":[左列,上行,右列,下行],"type":"title|text|formula|figure|table","role":"一句话说明"}] \n' +
    '示例：{"cells":[0,0,4,1]} 表示"第 0 列到第 4 列、第 0 行到第 1 行"这一块。\n' +
    '硬性要求：不要重复框同一块内容；不要用一个区域覆盖整页；区域数量 2~10 个。';

  // 视觉模型在 JSON 里写 LaTeX 时几乎不会按 JSON 规矩转义：
  //   {"原文":"\int_0^1 x"}   → \i 不是合法转义，JSON.parse 直接抛
  //   {"原文":"\frac{a}{b}"}  → \f 是合法转义（换页符！），能解析成功，但内容被悄悄改坏
  // 后者更危险：不报错，公式变成了一个换页符 + "rac{a}{b}"。
  // 这里按"字符串内"逐个反斜杠判断，把 LaTeX 命令的反斜杠补成 \\。
  function fixJsonBackslashes(s) {
    var out = '', inStr = false;
    for (var i = 0; i < s.length; i++) {
      var c = s[i];
      if (c === '\\' && inStr) {
        var n = s[i + 1];
        if (n === undefined) { out += '\\\\'; continue; }
        if (n === '\\' || n === '"' || n === '/') { out += '\\' + n; i++; continue; }
        if (n === 'u') {
          // \uXXXX 才是真的 unicode 转义；\underline 这种是 LaTeX
          if (/^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) { out += '\\u'; i++; continue; }
          out += '\\\\'; continue;
        }
        if ('bfnrt'.indexOf(n) >= 0) {
          // 歧义：\n 可能是真换行，也可能是 \nabla 的开头。
          // 后面紧跟字母就按 LaTeX 处理（\frac \begin \theta \rho \neq 全落在这条）
          if (/[a-zA-Z]/.test(s[i + 2] || '')) { out += '\\\\'; continue; }
          out += '\\' + n; i++; continue;
        }
        out += '\\\\'; continue;   // \int \sqrt \cdot \leq ...
      }
      if (c === '"') inStr = !inStr;
      out += c;
    }
    return out;
  }

  // 从模型的自由输出里把 JSON 数组抠出来（它会很自然地加"以下是结果："这类前缀）
  function extractJsonArray(text) {
    var s = String(text || '');
    s = s.replace(/```(?:json)?/gi, '').replace(/```/g, '');
    var a = s.indexOf('['), b = s.lastIndexOf(']');
    if (a < 0 || b <= a) return null;
    var body = s.slice(a, b + 1);
    try { return JSON.parse(body); } catch (e) {}
    // LaTeX 反斜杠没转义：这是最常见的一种，先修它
    try { return JSON.parse(fixJsonBackslashes(body)); } catch (e) {}
    // 常见毛病：尾逗号、中文引号、单引号
    var fixed = body
      .replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
      .replace(/,\s*([\]}])/g, '$1')
      .replace(/'([^']*)'/g, '"$1"');
    try { return JSON.parse(fixed); } catch (e) {}
    try { return JSON.parse(fixJsonBackslashes(fixed)); } catch (e) { return null; }
  }

  // 返回原始区域数组（未校验），校验和吸附交给 Layout
  async function planLayout(dataUrl) {
    // 规划不需要高分辨率：压到 1000 长边既省时间，又足够看清网格与版面结构
    var r = await askVision(dataUrl, PLAN_PROMPT, { maxSide: 1000, maxTokens: 1024 });
    var arr = extractJsonArray(r.text);
    if (!arr) {
      // 有些模型会包一层 {"regions":[...]}
      var m = String(r.text || '').match(/\{[\s\S]*\}/);
      if (m) {
        try {
          var o = JSON.parse(m[0].replace(/,\s*([\]}])/g, '$1'));
          arr = o.regions || o.blocks || o.areas || o.layout || null;
        } catch (e) {}
      }
    }
    return Array.isArray(arr) ? arr : null;
  }

  // 区域的附加说明：告诉模型"这只是整块板书的一小块，别脑补别的内容"
  function regionPrompt(i, n, type) {
    var kind = { title: '标题', formula: '公式', figure: '插图', table: '表格' }[type] || '文字';
    return PROMPT + '\n\n补充：这是一整块板书的第 ' + i + '/' + n + ' 个区域（已按阅读顺序切分出来的一小块，' +
      '类型：' + kind + '）。只转写本区域里能看到的全部内容，不要补全区域外的内容，' +
      '也不要在开头加"第几部分"之类的说明。区域边缘被切掉一半的字可以不写。';
  }

  // 识别一个规划好的区域
  async function recognizeRegion(dataUrl, info) {
    info = info || {};
    var r = await askVision(dataUrl, regionPrompt(info.i || 1, info.n || 1, info.type));
    return r.text;
  }


  /* ============ 补全缺失 / 查错修正 ============ */
  // 这两件事都是"拿识别结果回去问模型"，但目标完全不同：
  //   补全 = 找物理上缺失的部分（被挡住、被裁掉），往空里填；
  //   查错 = 找逻辑上不对的部分（算错、写错、认错），把错的改掉。
  // 共同点是**不许整篇重写**：只报"原文片段 → 改后片段"的局部替换。
  // 整篇重写看着省事，实际上是让模型把已经正确的部分也重打一遍，
  // 一旦它换个说法，用户原来核对过的地方就被悄悄改掉了，还查不出来。

  // 模型给的字段名很随机（原文/片段/original/from…），统一收成一套
  function normSuggestion(o) {
    if (!o || typeof o !== 'object') return null;
    var pick = function () {
      for (var i = 0; i < arguments.length; i++) {
        var k = arguments[i];
        if (o[k] != null && String(o[k]).trim() !== '') return String(o[k]);
      }
      return '';
    };
    var original = pick('原文', '原句', '片段', 'original', 'from', 'old', 'source');
    var replaced = pick('补后', '改为', '修正', 'replaced', 'to', 'new', 'target', 'fixed');
    if (!original || !replaced) return null;
    if (original.trim() === replaced.trim()) return null;
    return {
      original: original,
      replaced: replaced,
      reason: pick('理由', '说明', '原因', 'reason', 'note', 'why'),
      kind: pick('类型', 'type', 'kind', 'category'),
      source: pick('来源', 'source', 'origin'),
      confidence: pick('把握', '置信', 'confidence')
    };
  }

  function parseSuggestions(raw) {
    var arr = extractJsonArray(raw);
    if (!arr) {
      // 有些模型会包一层 {"items":[...]} / {"结果":[...]}
      var m = String(raw || '').match(/\{[\s\S]*\}/);
      if (m) {
        try {
          var o = JSON.parse(m[0].replace(/,\s*([\]}])/g, '$1'));
          arr = o.items || o.suggestions || o.结果 || o.建议 || o.list || null;
        } catch (e) {}
      }
    }
    if (!Array.isArray(arr)) return [];
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var s = normSuggestion(arr[i]);
      if (s) out.push(s);
    }
    return out;
  }

  // 老师的写法样本：编号习惯、术语、公式格式都藏在这里。
  // 补全要"像这位老师写的"，所以得把同批其它页喂进去；但只学写法、不抄内容。
  function styleSample(pages, skipIdx, perPage) {
    perPage = perPage || 700;
    var picks = [];
    for (var i = 0; i < pages.length; i++) {
      if (i === skipIdx) continue;
      // 插图行是一整条 base64，不能喂给模型当"老师的写法样本"
      var t = String((pages[i] && pages[i].text) || '').split('\n')
        .filter(function (l) { return !/^!\[[^\]]*\]\((data:image\/|circuit:|graph:)/.test(l); }).join('\n').trim();
      if (!t) continue;
      picks.push(t.length > perPage ? t.slice(0, perPage) + '…' : t);
      if (picks.length >= 2) break;
    }
    return picks.join('\n---\n');
  }

  function fillPrompt(text, style, pageInfo) {
    return '这是一张课堂板书 / 手写笔记的照片，以及它先前被 OCR 出来的文本。\n' +
      '照片可能存在**物理性的内容缺失**：被讲台、人、书本、投影边框挡住，被照片边缘裁掉，' +
      '被反光冲淡，或者粉笔字被擦掉一半。\n' +
      '你的任务：找出因为这类原因缺失的地方，并按照上下文和这位老师的板书风格把缺失补回来。\n\n' +
      (style ? '【这位老师其它页的板书（只用来学写法：编号习惯、术语、公式格式），不要照抄内容】\n' + style + '\n\n' : '') +
      '【本页 OCR 文本' + (pageInfo || '') + '】\n' + text + '\n\n' +
      '严格输出 JSON 数组，不要任何解释、不要 markdown 代码块：\n' +
      '[{"原文":"与 OCR 文本逐字一致的一小段","补后":"补全后的完整片段","理由":"依据","类型":"遮挡|裁切|反光|擦除"}]\n\n' +
      '硬性规则：\n' +
      '1. 「原文」必须是 OCR 文本里**同一行内连续出现**的一小段，逐字照抄（含标点），不要改写、不要用省略号；\n' +
      '2. 「补后」必须原样包含「原文」的全部字符，只在缺失处插入补出的内容，不要顺带重写完整的部分；\n' +
      '3. 只在**确实看得出缺失**时才补。这些是最典型的缺失信号：\n' +
      '   · 句子断在半句，或断在「，」「、」「（」之后；\n' +
      '   · 公式断在等号 / 加号 / 减号之后，或者只有左边没有右边；\n' +
      '   · 推导链突然终止：最后一行算到一半，没有最终结果；\n' +
      '   · 公式缺右括号、缺 dx、缺上下限，或分式只有分子；\n' +
      '   · 序号跳号（写到 2. 直接跳 4.）、一个词只剩半边（「分部积分公」）；\n' +
      '   特别注意：如果一整行公式算到一半没有最终结果（例如最后停在「=∫x d e^x」），' +
      '把这一整行作为「原文」报出来，「补后」给出补完的整行 —— 这种情况几乎肯定是被挡住了，不要漏报；\n' +
      '4. 补出来的内容要符合上下文语义，也要符合这位老师的写法（例如微分写 \\mathrm{d}x，编号写「例3」）；\n' +
      '   补出来的公式必须是能编译的 LaTeX：上下标写 _{0}^{1}、分式写 \\frac{}{}，不要用空格代替；\n' +
      '5. 「类型」只能填「遮挡」「裁切」「反光」「擦除」中的一个词，不要写多个；\n' +
      '6. 拿不准就不要报。宁可漏报，也不要编造板书里没有的内容。最多 6 条；\n' +
      '7. 没有任何缺失就输出 []。';
  }

  function reviewPrompt(text, style, pageInfo) {
    return '这是一张课堂板书照片和它的 OCR 文本。请像助教一样逐行审校，找出**确定有问题**的地方。\n\n' +
      '检查四类问题：\n' +
      'A. 数学错误：等式两边不成立、积分上下限写反或写错、符号用错（±、≤、∈、偏导与全导）、漏系数或漏负号、' +
      '公式本身记错（如分部积分号写成 +）、分母为零、同一个变量前后指代不一致；\n' +
      'B. 文字错误：错别字、同音字、专业术语写错（例如「微元去」应为「微元法」）、编号重复或跳号；\n' +
      'C. 识别错误：明显是机器认错而不是老师写错（例如 ∫ 认成 J、x 认成 ×、字母 l 认成数字 1、上下标丢失），能对照原图就填「识别」；\n' +
      'D. 格式错误：该是公式的地方被拆成了普通文字、LaTeX 明显残缺（括号不配对、\\frac 少参数）。\n\n' +
      (style ? '【这位老师其它页的板书（用来判断写法习惯，不要照抄内容）】\n' + style + '\n\n' : '') +
      '【本页 OCR 文本' + (pageInfo || '') + '】\n' + text + '\n\n' +
      '严格输出 JSON 数组，不要任何解释、不要 markdown 代码块：\n' +
      '[{"原文":"...","改为":"...","类型":"数学|文字|识别|格式","来源":"板书|识别","说明":"错在哪、依据是什么","把握":"高|中"}]\n\n' +
      '硬性规则：\n' +
      '1. 「原文」必须是文本里**逐字出现**的连续一段（一行内的片段，或连续几行、原样带换行）。' +
      '复制之前先在文本里找到它；找不到就说明你记的不是原文，这条不要报；\n' +
      '2. 「改为」是修正后的完整片段，必须包含原文的全部字符，只改错的地方；\n' +
      '3. 「来源」：板书 = 老师原本就写错了；识别 = OCR 认错了、板书本身是对的；\n' +
      '4. 「类型」只能填「数学」「文字」「识别」「格式」中的一个词，「来源」只能填「板书」或「识别」；\n' +
      '5. **改完必须成立**：落笔前把「改为」代回去验算一遍（等式两边是否相等、上下限是否代对、符号是否抵消）。' +
      '验算不过、或你自己也算不出确定结果的，就不要报这一条 —— 报一个错的修正比漏报更糟；\n' +
      '6. 只报有把握的。「把握=中」也必须给出具体理由；不要为了凑数而报；\n' +
      '7. 本来就正确的内容不要报。全对就输出 []。最多 8 条。';
  }

  // 一页的缺失补全。返回 { suggestions:[], raw:'' }
  async function fillGaps(dataUrl, text, opt) {
    opt = opt || {};
    var body = String(text || '').trim();
    if (!body) return { suggestions: [], raw: '' };
    var r = await askVision(dataUrl, fillPrompt(body, opt.style || '', opt.pageInfo || ''), { maxTokens: 4096 });
    return { suggestions: parseSuggestions(r.text), raw: r.text, truncated: r.truncated };
  }

  // 一页的查错审校
  async function reviewText(dataUrl, text, opt) {
    opt = opt || {};
    var body = String(text || '').trim();
    if (!body) return { suggestions: [], raw: '' };
    var r = await askVision(dataUrl, reviewPrompt(body, opt.style || '', opt.pageInfo || ''), { maxTokens: 4096 });
    return { suggestions: parseSuggestions(r.text), raw: r.text, truncated: r.truncated };
  }

  // 行归一化：只用于判断两段切片的重叠行是否同一行
  function normLine(s) {
    return String(s || '').replace(/[\s，。、；：,.;:\-—_|·`*#>]/g, '').replace(/\$/g, '');
  }

  // 拼接多条带结果：在相邻两段的接缝处找重叠行并去重
  function mergeBands(parts) {
    var lines = [];
    for (var pi = 0; pi < parts.length; pi++) {
      var L = String(parts[pi] || '').split('\n');
      while (L.length && !L[0].trim()) L.shift();
      while (L.length && !L[L.length - 1].trim()) L.pop();
      if (!L.length) continue;
      if (!lines.length) { lines = L.slice(); continue; }
      // 在上一段尾部与下一段头部之间找最大重叠行数（1..4 行）
      var overlap = 0;
      var maxK = Math.min(4, lines.length, L.length);
      for (var k = maxK; k >= 1; k--) {
        var tail = lines.slice(lines.length - k).map(normLine);
        var head = L.slice(0, k).map(normLine);
        var same = true;
        for (var j = 0; j < k; j++) {
          if (!tail[j] || tail[j] !== head[j]) { same = false; break; }
        }
        if (same) { overlap = k; break; }
      }
      lines = lines.concat(L.slice(overlap));
    }
    return cleanOutput(lines.join('\n'));
  }

  // 识别一组切片并按顺序拼接
  async function recognizeBands(bands, hooks) {
    hooks = hooks || {};
    if (!bands || !bands.length) return '';
    if (bands.length === 1) return recognizeImage(bands[0], null);
    var parts = [];
    for (var i = 0; i < bands.length; i++) {
      if (hooks.onBand) { try { hooks.onBand(i, bands.length); } catch (e) {} }
      parts.push(await recognizeImage(bands[i], { i: i + 1, n: bands.length }));
    }
    return mergeBands(parts);
  }

  return {
    getConfig: getConfig,
    saveConfig: saveConfig,
    hasCredentials: hasCredentials,
    getPresets: getPresets,
    applyPreset: applyPreset,
    hasProxy: hasProxy,
    defaultProvider: defaultProvider,
    testConnection: testConnection,
    recognizeImage: recognizeImage,
    recognizeBands: recognizeBands,
    mergeBands: mergeBands,
    planLayout: planLayout,
    recognizeRegion: recognizeRegion,
    fillGaps: fillGaps,
    reviewText: reviewText,
    parseSuggestions: parseSuggestions,
    styleSample: styleSample,
    extractJsonArray: extractJsonArray
  };
})();
