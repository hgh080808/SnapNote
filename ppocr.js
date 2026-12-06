/* 简记 SnapNote - 本地精准 OCR（PP-OCRv5 识别 + PP-OCRv4 检测，onnxruntime-web WASM）
 *
 * 为什么换掉 Tesseract：Tesseract 的中文识别是逐字符切分 + 通用 LSTM，
 * 对手写、连笔、黑板字基本无能为力（实测板书置信度 90% 但内容全是错的，比没识别更糟）。
 * PP-OCR 是中文场景专门训练的检测 + 序列识别（CRNN），PP-OCRv5 更是加了手写样本。
 *
 * 全流程：DB 文本检测 → 连通域取框 → 紧致裁剪 → CRNN 序列识别 → CTC 解码。
 *
 * v2.1 起不再"一条路走到黑"，而是每张图跑多个方案再择优（真实拍摄的照片之所以识别差，
 * 几乎都是下面这几处被单一假设卡死）：
 *   1) 极性：一张图上同时有亮墙和暗黑板时，整图平均亮度判断会判错 → 正反各测一次择优；
 *   2) 检测阈值：单一 thresh 对淡粉笔字漏框、对噪点又误框 → 同一张概率图两组阈值取并集；
 *   3) 裁剪：DB 框含大量行间留白，字被压进 48px 只占一半高度 → 按笔画紧致裁剪；
 *   4) 长行：一行字太长会被压扁（960 上限）→ 分块识别再拼接；
 *   5) 对比度：阴天/逆光拍出来灰蒙蒙 → 识别前做百分位拉伸。
 * 所有开关都可通过 hooks.opts 覆盖，方便离线 A/B 量化每个改动的收益。
 */
window.PPOCR = (function () {
  'use strict';

  var CFG = {
    det: 'vendor/ppocr/det.onnx',
    rec: 'vendor/ppocr/rec.onnx',
    dict: 'vendor/ppocr/dict.txt',
    ortDir: 'vendor/ort/',
    detLimit: 1120,      // 检测输入长边上限，越大越准越慢
    detThresh: 0.3,      // 概率图二值化阈值
    boxThresh: 0.5,      // 文本框平均置信度下限
    unclip: 1.7,         // 文本框外扩比例（DB 的后处理参数）
    recH: 48,            // 识别输入高度（固定）
    recMaxW: 960,        // 单次识别输入宽度上限，超长行分块而不是压扁
    /* —— v2.1 精度开关（默认值由 18 组样本实测确定，别随手改）——
     * perLineSkew 是唯一实测有正收益的：4° 倾角下字错率 7%→2%，且几乎不加时间。
     * 其余几项在"行楷手写 / 清晰印刷"上都会掉点，仅作特定场景的备选，默认关。 */
    polarity: 'auto',    // auto=按整图亮度猜; both=正反都测择优（慢一倍）; normal; invert
    multiThresh: false,  // 两组阈值各取一次框，取并集
    tight: false,        // 识别前按笔画紧致裁剪
    denoise: false,      // 识别前做百分位对比度拉伸
    chunk: false,        // 超长行分块识别
    dual: false,         // 逐框跑两套裁剪参数择优（慢一倍）
    perLineSkew: true,   // 逐行微调倾斜（整页 deskew 只能用同一个角度）
    enhance: false,      // 额外用增强图整页重跑一次择优（慢一倍）
    debug: false
  };

  var ort = null, detS = null, recS = null, dictLines = null, charset = null;
  var initP = null, lastMs = 0;

  function abs(p) { try { return new URL(p, document.baseURI).href; } catch (e) { return p; } }
  function log() { try { console.log.apply(console, ['[PPOCR]'].concat([].slice.call(arguments))); } catch (e) {} }
  function dlog() { if (CFG.debug) log.apply(null, arguments); }

  function optsOf(hooks) {
    var o = {}, k;
    for (k in CFG) o[k] = CFG[k];
    var over = (hooks && hooks.opts) || {};
    for (k in over) if (over[k] !== undefined) o[k] = over[k];
    return o;
  }

  async function fetchBuf(url) {
    var r = await fetch(url);
    if (!r.ok) throw new Error('模型读取失败 HTTP ' + r.status + '：' + url);
    return await r.arrayBuffer();
  }

  // 运行时 + 两个模型 + 字典，一次性加载（约 30MB，首次 1~3s）
  function init(onStep) {
    if (initP) return initP;
    initP = (async function () {
      if (!window.ort) throw new Error('onnxruntime 未加载（vendor/ort/ort.min.js）');
      ort = window.ort;
      ort.env.wasm.wasmPaths = abs(CFG.ortDir);
      ort.env.wasm.numThreads = 1;   // 不开多线程：不需要 crossOriginIsolated，兼容 app://
      ort.env.wasm.proxy = false;
      onStep && onStep('加载本地模型…');
      var bufs = await Promise.all([fetchBuf(abs(CFG.det)), fetchBuf(abs(CFG.rec))]);
      var dictTxt = await (await fetch(abs(CFG.dict))).text();
      dictLines = dictTxt.replace(/\r/g, '').split('\n');
      while (dictLines.length && dictLines[dictLines.length - 1] === '') dictLines.pop();
      onStep && onStep('初始化文本检测…');
      detS = await ort.InferenceSession.create(bufs[0], { executionProviders: ['wasm'] });
      onStep && onStep('初始化文字识别…');
      recS = await ort.InferenceSession.create(bufs[1], { executionProviders: ['wasm'] });
      log('ready, dict=' + dictLines.length);
      return true;
    })().catch(function (e) { initP = null; throw e; });
    return initP;
  }

  function isReady() { return !!(detS && recS); }

  // ---------- 图像工具 ----------
  function toCanvas(src) {
    if (src && src.getContext) return src;
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        var c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        c.getContext('2d').drawImage(img, 0, 0);
        resolve(c);
      };
      img.onerror = function () { reject(new Error('图片解码失败')); };
      img.src = typeof src === 'string' ? src : src.dataUrl;
    });
  }
  function newCanvas(w, h) {
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
    return c;
  }

  // ---------- 极性 ----------
  // 黑板是"浅字深底"，而 PP-OCR 全部按"深字浅底"的文档图训练：直接喂黑板照片，
  // 检测网络会把整块黑板当背景，一个框都出不来。
  // 但"整图平均亮度"这个判据在"亮墙 + 暗黑板"的实拍照片上会失效（墙面占多数时均值仍高），
  // 所以要能正反各测一次、按检测质量择优。
  function meanLuma(canvas) {
    var s = newCanvas(64, 64);
    var cx = s.getContext('2d', { willReadFrequently: true });
    cx.drawImage(canvas, 0, 0, 64, 64);
    var d = cx.getImageData(0, 0, 64, 64).data, sum = 0;
    for (var i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    return sum / (64 * 64);
  }
  function invertCanvas(src) {
    var c = newCanvas(src.width, src.height);
    var x = c.getContext('2d');
    x.filter = 'invert(1)';
    x.drawImage(src, 0, 0);
    x.filter = 'none';
    return c;
  }
  // 灰蒙蒙的照片（阴天、逆光、隔着玻璃拍）：拉伸动态范围再交给检测
  function boostCanvas(src) {
    var c = newCanvas(src.width, src.height);
    var x = c.getContext('2d');
    x.filter = 'grayscale(1) contrast(1.55) brightness(1.04)';
    x.drawImage(src, 0, 0);
    x.filter = 'none';
    return c;
  }

  function buildCandidates(src, o) {
    var list = [];
    function norm() { return { name: 'normal', cv: src }; }
    function inv() { return { name: 'invert', cv: invertCanvas(src) }; }
    if (o.polarity === 'invert') list.push(inv());
    else if (o.polarity === 'normal') list.push(norm());
    else if (o.polarity === 'both') { list.push(norm()); list.push(inv()); }
    else { list.push(meanLuma(src) < 115 ? inv() : norm()); }
    if (o.enhance) {
      var base = list.length === 1 && list[0].name === 'invert' ? invertCanvas(boostCanvas(src)) : boostCanvas(src);
      list.push({ name: 'enhance', cv: base });
    }
    return list;
  }

  // ---------- 检测 ----------
  function detInput(canvas, limit) {
    var W = canvas.width, H = canvas.height;
    var maxSide = Math.max(W, H);
    var scale = maxSide > limit ? limit / maxSide : 1;
    // 两边都要是 32 的整数倍，否则卷积下采样对不齐
    var rw = Math.max(32, Math.round((W * scale) / 32) * 32);
    var rh = Math.max(32, Math.round((H * scale) / 32) * 32);
    var small = newCanvas(rw, rh);
    var ctx = small.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, rw, rh);
    var px = ctx.getImageData(0, 0, rw, rh).data;
    var n = rw * rh;
    var data = new Float32Array(3 * n);
    var mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    for (var i = 0; i < n; i++) {
      var o = i << 2;
      data[i] = (px[o] / 255 - mean[0]) / std[0];
      data[n + i] = (px[o + 1] / 255 - mean[1]) / std[1];
      data[2 * n + i] = (px[o + 2] / 255 - mean[2]) / std[2];
    }
    return { tensor: new ort.Tensor('float32', data, [1, 3, rh, rw]), w: rw, h: rh };
  }

  // 概率图 → 连通域 → 文本框（按行合并）
  function postDet(prob, W, H, scaleX, scaleY, srcW, srcH, detThresh, boxThresh, unclip) {
    var n = W * H, mask = new Uint8Array(n);
    for (var i = 0; i < n; i++) mask[i] = prob[i] > detThresh ? 1 : 0;
    var seen = new Uint8Array(n), stack = new Int32Array(n), boxes = [];
    for (var s = 0; s < n; s++) {
      if (!mask[s] || seen[s]) continue;
      var sp = 0; stack[sp++] = s; seen[s] = 1;
      var x0 = s % W, x1 = x0, y0 = (s / W) | 0, y1 = y0, cnt = 0, sum = 0;
      while (sp) {
        var p = stack[--sp]; cnt++;
        var px = p % W, py = (p / W) | 0;
        sum += prob[p];
        if (px < x0) x0 = px; if (px > x1) x1 = px;
        if (py < y0) y0 = py; if (py > y1) y1 = py;
        for (var dy = -1; dy <= 1; dy++) {
          var ny = py + dy; if (ny < 0 || ny >= H) continue;
          for (var dx = -1; dx <= 1; dx++) {
            var nx = px + dx; if (nx < 0 || nx >= W) continue;
            var q = ny * W + nx;
            if (mask[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; }
          }
        }
      }
      if (cnt < 8) continue;                       // 噪点
      var score = sum / cnt;
      if (score < boxThresh) continue;
      var bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (bw < 4 || bh < 4) continue;
      // DB 的 unclip：按面积/周长估外扩量，太薄的字（笔画）才不会把边缘切掉
      var d = (bw * bh) * unclip / (2 * (bw + bh));
      d = Math.min(d, bh * 0.6);
      var bx0 = Math.max(0, (x0 - d) / scaleX), by0 = Math.max(0, (y0 - d) / scaleY);
      var bx1 = Math.min(srcW, (x1 + 1 + d) / scaleX), by1 = Math.min(srcH, (y1 + 1 + d) / scaleY);
      boxes.push({ x: bx0, y: by0, w: bx1 - bx0, h: by1 - by0, score: score });
    }
    return mergeBoxes(boxes, srcH);
  }

  // 同一行的相邻框合并（DB 常把一行断成几截，尤其字距大的板书）
  function mergeBoxes(boxes, srcH) {
    // 关键：先剔除"整块区域"型的框（侧边白墙、桌面、深色背景被检测成超大字块）。
    // 这类框高度接近整张图，如果不先扔掉，合并时会因为"高度越大判得越松"把旁边所有正常行
    // 都吸进来，最后整块被判成异常框清理掉 —— 表现就是整行文字凭空消失。
    boxes = boxes.filter(function (b) {
      return b.h > 6 && b.w > 6 && b.h < srcH * 0.26 && b.w < srcH * 12;
    });
    boxes.sort(function (a, b) { return a.y - b.y; });
    var out = [];
    for (var i = 0; i < boxes.length; i++) {
      var b = boxes[i], merged = false;
      for (var j = 0; j < out.length; j++) {
        var o = out[j];
        var ov = Math.min(o.y + o.h, b.y + b.h) - Math.max(o.y, b.y);
        var minH = Math.min(o.h, b.h);
        if (ov > minH * 0.55) {                        // 竖直方向属同一行
          var hr = Math.max(o.h, b.h) / Math.max(1, Math.min(o.h, b.h));
          if (hr > 2.2) continue;                      // 字高差一倍以上，不是同一行
          var gap = Math.max(b.x, o.x) - Math.min(b.x + b.w, o.x + o.w);
          if (gap < minH * 1.1) {                      // 水平方向相邻（不超过一个字高）
            var nx = Math.min(o.x, b.x), ny = Math.min(o.y, b.y);
            var nr = Math.max(o.x + o.w, b.x + b.w), nb = Math.max(o.y + o.h, b.y + b.h);
            if (nb - ny > srcH * 0.3) continue;        // 合出来比一行还高，说明不是同一行
            o.x = nx; o.y = ny; o.w = nr - nx; o.h = nb - ny;
            o.score = (o.score + b.score) / 2;
            merged = true; break;
          }
        }
      }
      if (!merged) out.push({ x: b.x, y: b.y, w: b.w, h: b.h, score: b.score });
    }
    return out.filter(function (b) { return b.h > 6 && b.h < srcH * 0.3 && b.w > 6; });
  }

  // 两组阈值的框取并集：低 thresh 捞淡字，高 boxThresh 压噪点，互补
  function unionBoxes(a, b) {
    function iou(p, q) {
      var x0 = Math.max(p.x, q.x), y0 = Math.max(p.y, q.y);
      var x1 = Math.min(p.x + p.w, q.x + q.w), y1 = Math.min(p.y + p.h, q.y + q.h);
      if (x1 <= x0 || y1 <= y0) return 0;
      var inter = (x1 - x0) * (y1 - y0);
      return inter / (p.w * p.h + q.w * q.h - inter);
    }
    var out = a.slice();
    for (var i = 0; i < b.length; i++) {
      var hit = false;
      for (var j = 0; j < out.length; j++) if (iou(out[j], b[i]) > 0.45) { hit = true; break; }
      if (!hit) out.push(b[i]);
    }
    return out;
  }

  async function detect(cv, o) {
    var d = detInput(cv, o.detLimit);
    var dOut = await detS.run({ [detS.inputNames[0]]: d.tensor });
    var prob = dOut[detS.outputNames[0]];
    var pd = prob.dims;                       // [1,1,h,w]
    var sx = d.w / cv.width, sy = d.h / cv.height;
    var boxes = postDet(prob.data, pd[3], pd[2], sx, sy, cv.width, cv.height,
      o.detThresh, o.boxThresh, o.unclip);
    if (o.multiThresh) {
      // 第二组：阈值调高一点（少而精）+ boxThresh 降低（别丢淡字）
      var alt = postDet(prob.data, pd[3], pd[2], sx, sy, cv.width, cv.height,
        Math.min(0.62, o.detThresh + 0.16), Math.max(0.34, o.boxThresh - 0.14), o.unclip);
      boxes = unionBoxes(boxes, alt);
    }
    return boxes;
  }

  // ---------- 识别 ----------
  // 低分辨率探针：把一块区域缩到 ~200px 宽，算出"哪些像素是笔画"。
  // 紧致裁剪和分块切点都靠它，比在全分辨率上扫像素便宜一个量级。
  function probe(cv, sx, sy, sw, sh) {
    var pw = Math.min(Math.max(64, Math.round(sw)), 240);
    var ph = Math.max(10, Math.round(pw * sh / sw));
    if (ph > 140) { ph = 140; pw = Math.max(64, Math.round(ph * sw / sh)); }
    var pc = newCanvas(pw, ph);
    var px = pc.getContext('2d', { willReadFrequently: true });
    px.imageSmoothingQuality = 'high';
    px.drawImage(cv, sx, sy, sw, sh, 0, 0, pw, ph);
    var d = px.getImageData(0, 0, pw, ph).data;
    var n = pw * ph, g = new Uint8Array(n), hist = new Uint32Array(256);
    for (var i = 0; i < n; i++) {
      var q = i << 2;
      var v = (d[q] * 0.299 + d[q + 1] * 0.587 + d[q + 2] * 0.114) | 0;
      g[i] = v; hist[v]++;
    }
    function pct(p) {
      var target = n * p, acc = 0;
      for (var vv = 0; vv < 256; vv++) { acc += hist[vv]; if (acc >= target) return vv; }
      return 255;
    }
    var p5 = pct(0.05), p50 = pct(0.5), p95 = pct(0.95);
    var darkThr = p50 - (p50 - p5) * 0.25;
    var lightThr = p50 + (p95 - p50) * 0.25;
    var darkCnt = 0, lightCnt = 0;
    for (var k = 0; k < n; k++) { if (g[k] < darkThr) darkCnt++; else if (g[k] > lightThr) lightCnt++; }
    return {
      g: g, w: pw, h: ph, flat: (p95 - p5) < 12,
      darker: darkCnt <= lightCnt, darkThr: darkThr, lightThr: lightThr
    };
  }
  function isStroke(pr, v) { return pr.darker ? (v < pr.darkThr) : (v > pr.lightThr); }

  // 在低分辨率探针上定位笔画范围，再按紧致框从原图裁剪。
  // DB 框为了不漏字会外扩，行间留白常常占掉一半高度；不收紧的话
  // 字被压进 48px 只剩十几像素，笔画就化了。
  function tightRect(cv, sx, sy, sw, sh, o) {
    if (!o.tight) return { x: sx, y: sy, w: sw, h: sh };
    var pr = probe(cv, sx, sy, sw, sh);
    if (pr.flat) return { x: sx, y: sy, w: sw, h: sh };         // 纯色区块，没笔画
    var pw = pr.w, ph = pr.h, g = pr.g;
    var rowCnt = new Uint16Array(ph), colCnt = new Uint16Array(pw);
    for (var y = 0; y < ph; y++) {
      for (var x = 0; x < pw; x++) {
        if (isStroke(pr, g[y * pw + x])) { rowCnt[y]++; colCnt[x]++; }
      }
    }
    var rowMin = Math.max(1, Math.round(pw * 0.015));
    var colMin = Math.max(1, Math.round(ph * 0.04));
    var y0 = 0, y1 = ph - 1, x0 = 0, x1 = pw - 1;
    while (y0 < y1 && rowCnt[y0] < rowMin) y0++;
    while (y1 > y0 && rowCnt[y1] < rowMin) y1--;
    // 左右只做有限收敛（短行的标点、下划线都在边上，裁狠了会丢字）
    var colLimit = Math.round(pw * 0.14);
    while (x0 < colLimit && colCnt[x0] < colMin) x0++;
    while (x1 > pw - 1 - colLimit && colCnt[x1] < colMin) x1--;
    if (y1 - y0 < 3 || x1 - x0 < 3) return { x: sx, y: sy, w: sw, h: sh };
    var kx = sw / pw, ky = sh / ph;
    // 上下各留一点余量，别把笔画上下缘切掉
    var padY = Math.max(1, (y1 - y0) * 0.06);
    var ny = Math.max(0, y0 - padY), nh = Math.min(ph, y1 + 1 + padY) - ny;
    return {
      x: sx + x0 * kx, y: sy + ny * ky,
      w: Math.max(2, (x1 + 1 - x0) * kx), h: Math.max(2, nh * ky)
    };
  }

  // 逐行倾斜估计：整页 deskew 只能用一个角度，纸面弯曲、斜拍透视时各行角度并不相同，
  // 残留哪怕 1.5° 也会让笔画和行基线错位。这里在单个框的小图上重算一次角度（±8°），
  // 只对够宽的行生效（太短的框给不出可靠角度）。
  function estimateSkew(cv, rect) {
    var pr = probe(cv, rect.x, rect.y, rect.w, rect.h);
    if (pr.flat) return 0;
    var w = pr.w, h = pr.h, g = pr.g;
    if (w < 48 || h < 12) return 0;
    var E = new Float32Array(w * h), total = 0;
    for (var y = 1; y < h - 1; y++) {
      for (var x = 0; x < w; x++) {
        var v = Math.abs(g[(y + 1) * w + x] - g[(y - 1) * w + x]);
        E[y * w + x] = v; total += v;
      }
    }
    if (total < w * h * 0.5) return 0;              // 几乎没内容
    var cx = w / 2;
    var maxShift = Math.ceil(w / 2 * Math.tan(8 * Math.PI / 180)) + 2;
    var prof = new Float32Array(h + maxShift * 2);
    var best = 0, bestS = -1;
    for (var deg = -8; deg <= 8.0001; deg += 0.5) {
      var tn = Math.tan(deg * Math.PI / 180);
      prof.fill(0);
      for (var xx = 0; xx < w; xx++) {
        var sh = Math.round((xx - cx) * tn) + maxShift;
        for (var yy = 1; yy < h - 1; yy++) prof[yy + sh] += E[yy * w + xx];
      }
      var s = 0, s2 = 0, n = prof.length;
      for (var i = 0; i < n; i++) { var pv = prof[i]; s += pv; s2 += pv * pv; }
      var score = s2 / n - (s / n) * (s / n);       // 行剖面越尖，越说明行对齐
      if (score > bestS) { bestS = score; best = deg; }
    }
    return Math.abs(best) < 0.6 ? 0 : best;
  }

  // 单块裁剪 → [1,3,48,W] 张量
  function recTensor(cv, rect, o) {
    if (rect.w < 2 || rect.h < 2) return null;
    var rh = o.recH;
    var deg = 0;
    if (o.perLineSkew && rect.w > rect.h * 2.2) {
      try { deg = estimateSkew(cv, rect); } catch (e) { deg = 0; }
    }
    // 旋转后四角会转出画布，源区域先上下各留一点余量
    var slop = deg ? Math.round(rect.h * 0.18) : 0;
    var sy2 = Math.max(0, rect.y - slop), sh2 = Math.min(cv.height - sy2, rect.h + slop * 2);
    var rw = Math.max(8, Math.round(rh * rect.w / rect.h));
    if (rw > o.recMaxW) rw = o.recMaxW;
    var c = newCanvas(rw, rh);
    var ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    if (!deg) {
      ctx.drawImage(cv, rect.x, sy2, rect.w, sh2, 0, 0, rw, rh);
    } else {
      // 旋转后四角是透明的，不填底色会变成黑块，反而干扰识别
      ctx.fillStyle = '#f2f2f2'; ctx.fillRect(0, 0, rw, rh);
      var k = rh / rect.h;                          // 统一缩放系数（按原框高）
      ctx.translate(rw / 2, rh / 2);
      ctx.rotate(deg * Math.PI / 180);
      ctx.drawImage(cv, rect.x, sy2, rect.w, sh2,
        -rect.w * k / 2, -sh2 * k / 2, rect.w * k, sh2 * k);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
    }
    var img = ctx.getImageData(0, 0, rw, rh), px = img.data;
    var n = rw * rh;
    if (o.denoise) {
      // 百分位拉伸：灰蒙蒙的粉笔字/隔着玻璃拍的纸，拉伸后笔画才立得起来
      var hist = new Uint32Array(256), i0;
      for (i0 = 0; i0 < n; i0++) {
        var q0 = i0 << 2;
        hist[(px[q0] * 0.299 + px[q0 + 1] * 0.587 + px[q0 + 2] * 0.114) | 0]++;
      }
      function pct(p) {
        var t = n * p, acc = 0;
        for (var v = 0; v < 256; v++) { acc += hist[v]; if (acc >= t) return v; }
        return 255;
      }
      var lo = pct(0.03), hi = pct(0.97);
      if (hi - lo > 12 && (lo > 6 || hi < 249)) {
        var k = 245 / (hi - lo);
        for (i0 = 0; i0 < n; i0++) {
          var q1 = i0 << 2;
          px[q1] = px[q1] * k - lo * k + 5;
          px[q1 + 1] = px[q1 + 1] * k - lo * k + 5;
          px[q1 + 2] = px[q1 + 2] * k - lo * k + 5;
        }
        ctx.putImageData(img, 0, 0);
        px = ctx.getImageData(0, 0, rw, rh).data;
      }
    }
    var data = new Float32Array(3 * n);
    for (var i = 0; i < n; i++) {
      var o2 = i << 2;
      data[i] = (px[o2] / 255 - 0.5) / 0.5;
      data[n + i] = (px[o2 + 1] / 255 - 0.5) / 0.5;
      data[2 * n + i] = (px[o2 + 2] / 255 - 0.5) / 0.5;
    }
    return new ort.Tensor('float32', data, [1, 3, rh, rw]);
  }

  // logits [1,T,C] → 贪心 CTC 解码
  function decode(out) {
    var dims = out.dims;              // [1, T, C]
    var T = dims[1], C = dims[2];
    if (!charset) {
      // 有的模型在字典后多补一个空格类别，按输出类别数判断
      charset = (C === dictLines.length + 2) ? [''].concat(dictLines, [' '])
        : [''].concat(dictLines);
      dlog('charset built: C=' + C + ' size=' + charset.length);
    }
    var d = out.data;
    var prev = -1, text = '', scoreSum = 0, scoreCnt = 0;
    for (var t = 0; t < T; t++) {
      var base = t * C, best = 0, bestV = d[base];
      for (var c = 1; c < C; c++) {
        var v = d[base + c];
        if (v > bestV) { bestV = v; best = c; }
      }
      if (best !== 0 && best !== prev) {
        var ch = charset[best];
        if (ch) { text += ch; scoreSum += bestV; scoreCnt++; }
      }
      prev = best;
    }
    return { text: text, score: scoreCnt ? scoreSum / scoreCnt : 0 };
  }

  // 相邻两块的重叠区会重复输出一段字，拼之前先按"最长重叠"去掉重复
  function joinChunk(acc, add) {
    if (!acc) return add;
    if (!add) return acc;
    var max = Math.min(acc.length, add.length, 12);
    for (var k = max; k > 0; k--) {
      if (acc.slice(acc.length - k) === add.slice(0, k)) return acc + add.slice(k);
    }
    return acc + add;
  }

  // 超长行分块：切点必须落在"没有笔画"的空隙上。按固定比例切、再靠重叠拼接的做法，
  // 接缝正好劈开一个字时会拼出两个残字（实测长句后半段就是被压扁/劈开丢掉的）。
  function splitByStrokes(cv, sx, sy, sw, sh, k, o) {
    if (k <= 1) return [{ x: sx, y: sy, w: sw, h: sh }];
    var cuts = [], gapAt = [];
    try {
      var pr = probe(cv, sx, sy, sw, sh);
      if (!pr.flat) {
        var colCnt = new Uint16Array(pr.w);
        for (var y = 0; y < pr.h; y++) {
          for (var x = 0; x < pr.w; x++) if (isStroke(pr, pr.g[y * pr.w + x])) colCnt[x]++;
        }
        var step = pr.w / k;
        for (var i = 1; i < k; i++) {
          var ideal = Math.round(i * step);
          var win = Math.max(4, Math.round(step * 0.3));
          var lo = Math.max(1, ideal - win), hi = Math.min(pr.w - 2, ideal + win);
          var bestX = ideal, bestV = Infinity;
          for (var xx = lo; xx <= hi; xx++) {
            var v = colCnt[xx] + colCnt[xx - 1] + colCnt[xx + 1];
            if (v < bestV) { bestV = v; bestX = xx; }
          }
          cuts.push(sw * bestX / pr.w);
          gapAt.push(bestV === 0);
        }
      }
    } catch (e) { cuts = []; }
    if (!cuts.length) for (var j = 1; j < k; j++) cuts.push(sw * j / k);
    cuts.sort(function (a, b) { return a - b; });
    // 切点落在笔画的空隙上时不需要重叠；重叠会让接缝处的字被读两遍（实测拼出
    // "f (b)f(b)" 这种重复），而没有重叠也不会切到字。
    var ov = sw * 0.012;
    var arr = [], prev = 0;
    for (var c = 0; c < cuts.length; c++) {
      var pad = gapAt[c] ? 0 : ov;
      var x0 = Math.max(0, prev - (c ? pad : 0));
      var x1 = Math.min(sw, cuts[c] + pad);
      if (x1 - x0 > 4) arr.push({ x: sx + x0, y: sy, w: x1 - x0, h: sh });
      prev = cuts[c];
    }
    var lx0 = Math.max(0, prev - (gapAt[gapAt.length - 1] ? 0 : ov));
    if (sw - lx0 > 4) arr.push({ x: sx + lx0, y: sy, w: sw - lx0, h: sh });
    return arr.length ? arr : [{ x: sx, y: sy, w: sw, h: sh }];
  }

  // 识别一个框；超长行按块识别再拼接（压扁会直接把字挤没）
  async function recBoxOne(cv, box, o, variant) {
    var oo = { recH: o.recH, recMaxW: o.recMaxW, chunk: o.chunk,
      perLineSkew: o.perLineSkew,
      tight: variant.tight, denoise: variant.denoise };
    return await recBox(cv, box, oo);
  }

  // 逐框择优：紧致裁剪/对比度拉伸对"低对比+噪声"的照片有效，但对清晰的手写行会
  // 切断笔画。整张图一刀切必然顾此失彼，所以每个框跑两套参数，取更像话的那份。
  async function recBoxBest(cv, box, o) {
    var a = { tight: o.tight, denoise: o.denoise };
    if (!o.dual) return await recBoxOne(cv, box, o, a);
    var b = { tight: !o.tight, denoise: !o.denoise };
    var ra = await recBoxOne(cv, box, o, a);
    var rb = await recBoxOne(cv, box, o, b);
    if (!ra.text) return rb;
    if (!rb.text) return ra;
    // 置信度接近时取更长的（漏字比错字更糟）
    if (Math.abs(ra.score - rb.score) < 0.04) return ra.text.length >= rb.text.length ? ra : rb;
    return ra.score >= rb.score ? ra : rb;
  }

  async function recBox(cv, box, o) {
    var pad = Math.max(2, Math.round(box.h * 0.08));
    var sx = Math.max(0, box.x - pad), sy = Math.max(0, box.y - pad);
    var sw = Math.min(cv.width - sx, box.w + pad * 2);
    var sh = Math.min(cv.height - sy, box.h + pad * 2);
    if (sw < 2 || sh < 2) return { text: '', score: 0 };
    var want = o.recH * sw / sh;
    var chunks = (!o.chunk || want <= o.recMaxW * 1.02)
      ? [{ x: sx, y: sy, w: sw, h: sh }]
      : splitByStrokes(cv, sx, sy, sw, sh, Math.min(6, Math.ceil(want / o.recMaxW)), o);
    var text = '', scoreSum = 0, scoreCnt = 0, weights = 0;
    for (var ci = 0; ci < chunks.length; ci++) {
      var rect = tightRect(cv, chunks[ci].x, chunks[ci].y, chunks[ci].w, chunks[ci].h, o);
      var t = recTensor(cv, rect, o);
      if (!t) continue;
      var r = await recS.run({ [recS.inputNames[0]]: t });
      var res = decode(r[recS.outputNames[0]]);
      if (!res.text) continue;
      text = joinChunk(text, res.text);
      scoreSum += res.score * Math.max(1, res.text.length);
      weights += Math.max(1, res.text.length);
      scoreCnt++;
    }
    return { text: text, score: weights ? scoreSum / weights : 0 };
  }

  function joinLine(items) {
    var s = '';
    for (var i = 0; i < items.length; i++) {
      var t = items[i].text;
      if (!t) continue;
      if (!s) { s = t; continue; }
      // 中文之间不加空格，英文/数字之间保留空格
      var a = s.charAt(s.length - 1), b = t.charAt(0);
      var cjkA = /[\u3000-\u9fff\uff00-\uffef]/.test(a), cjkB = /[\u3000-\u9fff\uff00-\uffef]/.test(b);
      s += (cjkA || cjkB) ? t : ' ' + t;
    }
    return s;
  }

  // 跑一个候选（一种极性/增强）的完整流程
  async function runPass(cv, o, hooks) {
    var t0 = Date.now();
    var boxes = await detect(cv, o);
    dlog('boxes=' + boxes.length + ' det=' + (Date.now() - t0) + 'ms');
    if (!boxes.length) return { text: '', conf: 0, items: [], mass: 0, boxes: 0 };
    if (hooks.onStep) hooks.onStep('识别文字…');
    boxes.sort(function (a, b) { return (a.y + a.h / 2) - (b.y + b.h / 2); });
    var items = [], done = 0;
    for (var i = 0; i < boxes.length; i++) {
      var r;
      try { r = await recBoxBest(cv, boxes[i], o); } catch (e) { r = null; }
      if (r && r.text) items.push({ text: r.text, score: r.score, box: boxes[i] });
      done++;
      if (hooks.onProgress) hooks.onProgress(done, boxes.length);
    }
    var lay = layoutText(items);
    var scoreSum = 0, wsum = 0, mass = 0;
    items.forEach(function (it) {
      var w = Math.max(1, it.text.length);
      scoreSum += it.score * w; wsum += w; mass += it.score * w;
    });
    // 置信度不能只看加权平均：整页只要有一两行干净的（标题、编号），
    // 平均值就被拉起来了。实测一张手写板书整页读成乱码，平均仍有 61.9 分，
    // 恰好高过界面"请重点校对"的 60 分线——用户完全收不到警告。
    // 中位数反映的是"一半的行有多差"，才是真实手感；两者混合取保守值。
    var mean = wsum ? scoreSum / wsum : 0;
    var sorted = items.map(function (it) { return it.score; }).sort(function (a, b) { return a - b; });
    var median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
    var conf = Math.round(Math.min(mean, median * 0.92 + mean * 0.08) * 1000) / 10;
    return {
      text: lay.lines.join('\n'),
      conf: conf,
      mean: Math.round(mean * 1000) / 10,
      items: items, mass: mass, boxes: boxes.length, columns: lay.columns
    };
  }

  // 按行聚类：中心高度差小于半个字高算同一行
  function clusterLines(items) {
    var lines = [];
    items.forEach(function (it) {
      var cy = it.box.y + it.box.h / 2;
      var line = null;
      for (var k = lines.length - 1; k >= 0 && k >= lines.length - 4; k--) {
        if (Math.abs(lines[k].cy - cy) < it.box.h * 0.5) { line = lines[k]; break; }
      }
      if (!line) { line = { cy: cy, h: it.box.h, items: [] }; lines.push(line); }
      line.items.push(it);
      line.cy = (line.cy * (line.items.length - 1) + cy) / line.items.length;
    });
    lines.sort(function (a, b) { return a.cy - b.cy; });
    var out = [];
    lines.forEach(function (ln) {
      ln.items.sort(function (a, b) { return a.box.x - b.box.x; });
      var txt = joinLine(ln.items);
      if (txt) out.push(txt);
    });
    return out;
  }

  // 双栏版面：教材、笔记常有左右两栏，按"从上到下"读会把两栏交替串成一行。
  // 判据：存在一条竖带，没有任何框跨过它，且两侧各自都够成几行 —— 单栏文字每行
  // 都横跨整幅宽度，不会出现这种空隙，所以不会误伤正常版面。
  function splitColumns(items) {
    if (items.length < 6) return [items];
    var x0 = Infinity, x1 = -Infinity;
    for (var i = 0; i < items.length; i++) {
      var b = items[i].box;
      if (b.x < x0) x0 = b.x;
      if (b.x + b.w > x1) x1 = b.x + b.w;
    }
    var span = x1 - x0;
    if (span < 200) return [items];
    var bestA = -1, bestB = -1, bestW = 0;
    // 只在中间 60% 的区域找缝隙，边缘的空隙没意义
    for (var x = x0 + span * 0.2; x <= x0 + span * 0.8; x += Math.max(2, span / 200)) {
      var crossing = 0;
      for (var j = 0; j < items.length; j++) {
        var bb = items[j].box;
        if (bb.x <= x && bb.x + bb.w >= x) { crossing = 1; break; }
      }
      if (crossing) continue;
      // 向两侧扩张成连续空带
      var a = x, bnd = x;
      while (a > x0) {
        var hitA = false;
        for (var k = 0; k < items.length; k++) {
          var bk = items[k].box;
          if (bk.x <= a && bk.x + bk.w >= a) { hitA = true; break; }
        }
        if (hitA) break;
        a -= Math.max(2, span / 200);
      }
      bnd = x;
      while (bnd < x1) {
        var hitB = false;
        for (var m = 0; m < items.length; m++) {
          var bm = items[m].box;
          if (bm.x <= bnd && bm.x + bm.w >= bnd) { hitB = true; break; }
        }
        if (hitB) break;
        bnd += Math.max(2, span / 200);
      }
      if (bnd - a > bestW) { bestW = bnd - a; bestA = a; bestB = bnd; }
    }
    if (bestW < span * 0.06) return [items];
    var mid = (bestA + bestB) / 2;
    var left = [], right = [];
    items.forEach(function (it) {
      ((it.box.x + it.box.w / 2) < mid ? left : right).push(it);
    });
    if (left.length < 3 || right.length < 3) return [items];
    // 两侧都要有自己的多行，否则只是某行断成了两截
    var rowsL = {}, rowsR = {};
    left.forEach(function (it) { rowsL[Math.round((it.box.y + it.box.h / 2) / Math.max(8, it.box.h))] = 1; });
    right.forEach(function (it) { rowsR[Math.round((it.box.y + it.box.h / 2) / Math.max(8, it.box.h))] = 1; });
    if (Object.keys(rowsL).length < 2 || Object.keys(rowsR).length < 2) return [items];
    var lc = splitColumns(left), rc = splitColumns(right);
    return lc.concat(rc);
  }

  function layoutText(items) {
    var groups = splitColumns(items);
    var out = [];
    for (var g = 0; g < groups.length; g++) {
      var lines = clusterLines(groups[g]);
      for (var i = 0; i < lines.length; i++) out.push(lines[i]);
    }
    return { lines: out, columns: groups.length };
  }

  // 只做检测，不做识别：给版面规划用。
  // 检测（DB）在真实板书上实测很稳（每行都能框到），而识别才是弱项，
  // 所以"先划区、再识别"里的几何部分完全可以让本地承担，不花一次云端请求。
  async function detectOnly(canvas, hooks) {
    hooks = hooks || {};
    var o = optsOf(hooks);
    await init(hooks.onStep);
    var src = canvas && canvas.getContext ? canvas : await toCanvas(canvas);
    if (Math.max(src.width, src.height) < 900) {
      var f = Math.min(2.2, 1600 / Math.max(src.width, src.height));
      var up = newCanvas(src.width * f, src.height * f);
      var ux = up.getContext('2d');
      ux.imageSmoothingEnabled = true; ux.imageSmoothingQuality = 'high';
      ux.drawImage(src, 0, 0, up.width, up.height);
      src = up;
    }
    // 与识别同源地处理极性：黑板浅字深底也要框得出来
    var cands = buildCandidates(src, o);
    var all = [];
    for (var i = 0; i < cands.length; i++) {
      var bx;
      try { bx = await detect(cands[i].cv, o); } catch (e) { continue; }
      for (var k = 0; k < bx.length; k++) all.push(bx[k]);
    }
    return { boxes: all, width: src.width, height: src.height,
      scaleX: src.width / canvas.width, scaleY: src.height / canvas.height };
  }

  async function recognize(canvas, hooks) {
    hooks = hooks || {};
    var o = optsOf(hooks);
    await init(hooks.onStep);
    var src = canvas && canvas.getContext ? canvas : await toCanvas(canvas);
    var t0 = Date.now();
    var W = src.width, H = src.height;

    // 小图先放大：检测网络对 40px 以下的字很吃力，手机上截的图/缩略图直接喂进去会漏行
    if (Math.max(W, H) < 900) {
      var f = Math.min(2.2, 1600 / Math.max(W, H));
      var up = newCanvas(W * f, H * f);
      var ux = up.getContext('2d');
      ux.imageSmoothingEnabled = true; ux.imageSmoothingQuality = 'high';
      ux.drawImage(src, 0, 0, up.width, up.height);
      src = up; W = up.width; H = up.height;
      dlog('upscaled x' + f.toFixed(2) + ' → ' + W + 'x' + H);
    }

    var cands = buildCandidates(src, o);
    var results = [];
    for (var i = 0; i < cands.length; i++) {
      if (hooks.onStep && cands.length > 1) hooks.onStep('识别第 ' + (i + 1) + '/' + cands.length + ' 方案…');
      var r;
      try { r = await runPass(cands[i].cv, o, hooks); }
      catch (e) { dlog('pass ' + cands[i].name + ' failed: ' + (e && e.message)); continue; }
      r.name = cands[i].name;
      results.push(r);
      dlog(cands[i].name + ': boxes=' + r.boxes + ' mass=' + r.mass.toFixed(1) + ' conf=' + r.conf);
    }
    if (!results.length) return { text: '', conf: 0, items: [], ms: Date.now() - t0 };

    // 择优：按"置信度 × 字数"的累计质量，读得多且读得准的方案胜出。
    // 反相方案要明显更好才推翻正相（多数照片本来就是深字浅底），避免把好结果换掉。
    var best = results[0];
    for (var j = 1; j < results.length; j++) if (results[j].mass > best.mass) best = results[j];
    var normRes = results.filter(function (x) { return x.name === 'normal'; })[0];
    if (normRes && best.name === 'invert' && best.mass < normRes.mass * 1.15) best = normRes;

    lastMs = Date.now() - t0;
    best.ms = lastMs;
    best.variant = best.name;
    dlog('chosen=' + best.name + ' total=' + lastMs + 'ms');
    return best;
  }

  return {
    init: init,
    isReady: isReady,
    recognize: recognize,
    detectOnly: detectOnly,
    get lastMs() { return lastMs; },
    config: CFG
  };
})();
