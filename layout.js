/* 简记 SnapNote - 版面规划（先划区、定顺序，再识别）
 *
 * 为什么需要这一层：把整块板书一次性丢给视觉模型时，模型要同时做三件事——
 * 找区域、排顺序、认字。区域一多它就开始偷懒：把左右两栏交替串成一行、
 * 漏掉中间的某几行、或者在长板书上被输出长度截断。
 *
 * 拆开之后分工明确：
 *   1) 划区 + 阅读顺序：AI 判断语义（哪块是标题、哪块是一整段、先读哪栏），
 *      失败时退回本地检测框的几何聚类（不花云端请求）；
 *   2) 精确定位：AI 只报"第几列到第几列、第几行到第几行"（网格坐标），
 *      再把这些格子吸附到本地检测出的真实文字行上，得到贴紧内容的框；
 *   3) 逐区识别：每个区域单独放大后识别，字更大、行更少、不跨栏。
 *
 * 为什么不用 0~1000 的像素坐标：实测模型会把 x 轴压缩（左右两栏报成 20~180
 * 而不是 120~520），y 轴却是对的——语言模型做比例换算不可靠。改成"数格子"之后
 * 它只需要读图上印着的数字，不再做任何算术。
 */
window.Layout = (function () {
  'use strict';

  var MAX_REGIONS = 8;       // 区域太多等于没划，而且每区一次请求，对免费额度太狠
  var GRID = 10;             // 规划网格：10×10
  var MIN_SIDE = 22;         // 单边小于 2.2% 的框直接丢掉（多半是噪点）

  function num(v) { var n = Number(v); return isFinite(n) ? n : null; }

  // 把任意形态的 bbox 归一成 [x0,y0,x1,y1]（0~1000）
  function normBox(b) {
    if (!b) return null;
    var x0, y0, x1, y1;
    if (Array.isArray(b) && b.length >= 4) {
      x0 = num(b[0]); y0 = num(b[1]); x1 = num(b[2]); y1 = num(b[3]);
    } else if (typeof b === 'object') {
      if (num(b.x0) != null || num(b.x1) != null) {
        x0 = num(b.x0); y0 = num(b.y0); x1 = num(b.x1); y1 = num(b.y1);
      } else if (num(b.x) != null) {
        x0 = num(b.x); y0 = num(b.y); x1 = x0 + num(b.w); y1 = y0 + num(b.h);
      } else if (num(b.left) != null) {
        x0 = num(b.left); y0 = num(b.top); x1 = num(b.right); y1 = num(b.bottom);
      }
    }
    if ([x0, y0, x1, y1].some(function (v) { return v == null; })) return null;
    if (x0 > x1) { var t = x0; x0 = x1; x1 = t; }
    if (y0 > y1) { var t2 = y0; y0 = y1; y1 = t2; }
    if (x1 <= 1.5 && y1 <= 1.5) { x0 *= 1000; x1 *= 1000; y0 *= 1000; y1 *= 1000; }
    return [Math.max(0, Math.min(1000, x0)), Math.max(0, Math.min(1000, y0)),
      Math.max(0, Math.min(1000, x1)), Math.max(0, Math.min(1000, y1))];
  }

  function area(b) { return Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]); }
  function inter(a, b) {
    var w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
    var h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
    return w > 0 && h > 0 ? w * h : 0;
  }
  function iou(a, b) {
    var i = inter(a, b);
    return i ? i / (area(a) + area(b) - i) : 0;
  }

  /* ---------- 网格坐标 ---------- */
  // cells = [左列, 上行, 右列, 下行]，取值 0~9，都含端点
  function cellsToBox(c) {
    if (!Array.isArray(c) || c.length < 4) return null;
    var a = [num(c[0]), num(c[1]), num(c[2]), num(c[3])];
    if (a.some(function (v) { return v == null; })) return null;
    if (a[0] > a[2]) { var t = a[0]; a[0] = a[2]; a[2] = t; }
    if (a[1] > a[3]) { var t2 = a[1]; a[1] = a[3]; a[3] = t2; }
    a = a.map(function (v) { return Math.max(0, Math.min(GRID - 1, Math.round(v))); });
    var u = 1000 / GRID;
    return [a[0] * u, a[1] * u, (a[2] + 1) * u, (a[3] + 1) * u];
  }

  // 给规划图叠一层带数字的网格：模型只需要照着读数字，不用自己估比例
  function gridImage(canvas, maxSide) {
    maxSide = maxSide || 1000;
    var s = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
    var c = document.createElement('canvas');
    c.width = Math.round(canvas.width * s);
    c.height = Math.round(canvas.height * s);
    var x = c.getContext('2d');
    x.imageSmoothingQuality = 'high';
    x.drawImage(canvas, 0, 0, c.width, c.height);
    var W = c.width, H = c.height;
    var fs = Math.max(11, Math.round(W / 55));
    x.font = 'bold ' + fs + 'px sans-serif';
    x.textAlign = 'center'; x.textBaseline = 'middle';
    x.lineWidth = Math.max(1, W / 700);
    for (var i = 0; i <= GRID; i++) {
      var gx = Math.round(W * i / GRID), gy = Math.round(H * i / GRID);
      x.strokeStyle = 'rgba(255,40,40,0.55)';
      x.beginPath(); x.moveTo(gx, 0); x.lineTo(gx, H); x.stroke();
      x.beginPath(); x.moveTo(0, gy); x.lineTo(W, gy); x.stroke();
      if (i < GRID) {
        // 列号标在上边与下边，行号标在左边与右边，四个边都有，避免被内容挡住
        var cx = Math.round(W * (i + 0.5) / GRID);
        var cy = Math.round(H * (i + 0.5) / GRID);
        label(x, String(i), cx, fs + 2, fs);
        label(x, String(i), cx, H - fs - 2, fs);
        label(x, String(i), fs + 2, cy, fs);
        label(x, String(i), W - fs - 2, cy, fs);
      }
    }
    function label(ctx, txt, px, py, size) {
      ctx.lineWidth = Math.max(2, size / 6);
      ctx.strokeStyle = 'rgba(0,0,0,0.85)';
      ctx.strokeText(txt, px, py);
      ctx.fillStyle = '#fff';
      ctx.fillText(txt, px, py);
    }
    return c;
  }

  /* ---------- 校验 ---------- */
  function sanitize(regions) {
    if (!Array.isArray(regions) || !regions.length) return null;
    var out = [];
    for (var i = 0; i < regions.length; i++) {
      var r = regions[i] || {};
      var b = normBox(r.box || r.bbox || r.rect || null);
      if (!b) continue;
      if (b[2] - b[0] < MIN_SIDE || b[3] - b[1] < MIN_SIDE) continue;
      var dup = false;
      for (var k = 0; k < out.length; k++) if (iou(out[k].box, b) > 0.82) { dup = true; break; }
      if (dup) continue;
      out.push({ box: b, type: String(r.type || r.kind || 'text').slice(0, 12).toLowerCase() });
    }
    if (!out.length) return null;
    if (out.length === 1 && area(out[0].box) > 700 * 700) return null;
    if (out.length > MAX_REGIONS) out = out.slice(0, MAX_REGIONS);
    return out;
  }

  /* ---------- AI 规划 ---------- */
  // 返回 [{box,type,role}]（已吸附），失败返回 null
  async function planFromCloud(canvas, boxes) {
    if (!window.CloudOCR || !window.CloudOCR.planLayout) return null;
    var gi = gridImage(canvas);
    var cells = await window.CloudOCR.planLayout(gi.toDataURL('image/jpeg', 0.92));
    if (!cells || !cells.length) return null;

    var regions = [];
    for (var i = 0; i < cells.length && regions.length < MAX_REGIONS; i++) {
      var r = cells[i] || {};
      var raw = r.cells || r.cell || r.grid || r.box || null;
      var b = Array.isArray(raw) && raw.length === 4 && Math.max.apply(null, raw) <= GRID
        ? cellsToBox(raw) : normBox(raw);
      if (!b) continue;
      if (b[2] - b[0] < MIN_SIDE || b[3] - b[1] < MIN_SIDE) continue;
      regions.push({
        box: b, type: String(r.type || r.kind || 'text').slice(0, 12).toLowerCase(),
        role: String(r.role || r.label || '').slice(0, 24)
      });
    }
    if (!regions.length) return null;
    regions = dedupe(snapToBoxes(regions, boxes));
    regions = repair(regions, boxes);
    return regions.length >= 2 ? regions : null;
  }

  // 修 AI 规划的两种典型毛病（实测都会出现）：
  // 1) 把左右两栏当成"一整块"（一个区域吞掉 80% 的框）→ 按本地几何拆开，顺序不变；
  // 2) 框在空白处（一个文字框都没有）→ 直接丢掉，别为空白发一次请求。
  // 原则：AI 负责"怎么分组、按什么顺序"，边界和拆分交给本地几何，两者互补。
  function repair(regions, boxes) {
    if (!boxes || !boxes.length) return regions;
    var W = boxes[0]._W || 1, H = boxes[0]._H || 1;
    var total = boxes.length;
    var out = [];
    regions.forEach(function (r) {
      var inside = [];
      boxes.forEach(function (b) {
        var cx = (b.x + b.w / 2) / W * 1000, cy = (b.y + b.h / 2) / H * 1000;
        if (cx >= r.box[0] - 10 && cx <= r.box[2] + 10 && cy >= r.box[1] - 10 && cy <= r.box[3] + 10) inside.push(b);
      });
      // 图形区（电路图 / 逻辑门 / 波形）里常常一个文字检测框都没有：
      // 按"空白区域"丢掉的话，整张电路图就永远进不了笔记，必须整块保留。
      if (!inside.length && r.type !== 'figure') return;
      if (r.type !== 'figure' && inside.length > Math.max(5, total * 0.5)) {
        var split = planFromBoxes({ boxes: inside, width: W, height: H });
        if (split && split.length >= 2) {
          split.forEach(function (sr) {
            out.push({ box: sr.box, type: r.type, role: r.role, snapped: sr.lines, lines: sr.lines, split: true });
          });
          return;
        }
      }
      r.snapped = inside.length;
      out.push(r);
    });
    return out.length ? out : regions;
  }

  // 把网格框吸附到检测出的真实文字行上：
  // 网格只能告诉我们"这块大概在哪个格子"，真正贴紧内容还得靠检测框。
  // 同时把已归属的框标记掉，避免相邻区域把同一行读两遍。
  function snapToBoxes(regions, boxes) {
    if (!boxes || !boxes.length) return regions;
    var claimed = {};
    return regions.map(function (r) {
      // 图形区要整块裁剪，吸附到文字行会把图边缘切掉；也不占用别人的文字框
      if (r.type === 'figure') return Object.assign({}, r, { snapped: 0, lines: 0 });
      var hit = [];
      for (var i = 0; i < boxes.length; i++) {
        if (claimed[i]) continue;
        var b = boxes[i];
        var cx = (b.x + b.w / 2) / (b._W || 1) * 1000;
        var cy = (b.y + b.h / 2) / (b._H || 1) * 1000;
        var tol = 1.2;   // 允许一点点越界（格子切在字边上很常见）
        if (cx >= r.box[0] - tol * 10 && cx <= r.box[2] + tol * 10 &&
            cy >= r.box[1] - tol * 10 && cy <= r.box[3] + tol * 10) {
          hit.push(i);
        }
      }
      if (!hit.length) return Object.assign({}, r, { snapped: 0, lines: 0 });
      hit.forEach(function (i) { claimed[i] = 1; });
      var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, sx = 1;
      hit.forEach(function (i) {
        var b = boxes[i];
        x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
        x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
        sx = b._W || sx;
      });
      var sy = boxes[hit[0]]._H || sx;
      return Object.assign({}, r, {
        box: [x0 / sx * 1000, y0 / sy * 1000, x1 / sx * 1000, y1 / sy * 1000],
        snapped: hit.length, lines: hit.length
      });
    }).filter(function (r) {
      if ((r.box[2] - r.box[0]) < MIN_SIDE || (r.box[3] - r.box[1]) < MIN_SIDE) return false;
      return true;
    });
  }

  // 区域去重：AI 有时把"标题 + 第一段"和"第一段"都框一遍，直接识别会让同一行出现两三次。
  // 规则：与已保留区域重叠超过 35%，或被已保留区域包住 60% 以上，就丢掉。
  function dedupe(regions) {
    var keep = [];
    regions.forEach(function (r) {
      for (var i = 0; i < keep.length; i++) {
        var a = keep[i].box, b = r.box;
        var ov = inter(a, b);
        if (!ov) continue;
        if (ov / area(b) > 0.6 || iou(a, b) > 0.35) return;
      }
      keep.push(r);
    });
    return keep;
  }

  /* ---------- 本地规划（几何聚类，不花云端请求） ---------- */
  // 真实板书实测：检测框本身很准，所以"哪几行属于同一块"用几何就能算：
  // 先按"没有任何框跨过的竖带"切列，再在每列内按行间距切段。
  function planFromBoxes(res) {
    if (!res || !res.boxes || !res.boxes.length) return null;
    var W = res.width || 1, H = res.height || 1;
    var boxes = res.boxes.filter(function (b) { return b.w > 4 && b.h > 4; });
    if (boxes.length < 4) return null;
    boxes.forEach(function (b) { b._W = W; b._H = H; });

    var hs = boxes.map(function (b) { return b.h; }).sort(function (a, b) { return a - b; });
    var medH = hs[Math.floor(hs.length / 2)] || 20;

    // 1) 切列：一定注意要在"框"上找竖缝，不能在"行"上找——
    //    同一高度上左右两栏的两个框会被聚成一行，那个"行"横跨整幅，竖缝就消失了。
    function gutter(bs) {
      if (bs.length < 4) return [bs];
      var minX = Infinity, maxX = -Infinity;
      bs.forEach(function (b) { minX = Math.min(minX, b.x); maxX = Math.max(maxX, b.x + b.w); });
      var span = maxX - minX;
      if (span < W * 0.2) return [bs];
      var step = Math.max(2, span / 200), best = null, bestW = 0;
      for (var x = minX + span * 0.12; x <= minX + span * 0.88; x += step) {
        var cross = false;
        for (var i = 0; i < bs.length; i++) { var b = bs[i]; if (b.x < x && b.x + b.w > x) { cross = true; break; } }
        if (cross) continue;
        var a = x, c = x;
        while (a > minX) {
          var hitA = false;
          for (var j = 0; j < bs.length; j++) { var bj = bs[j]; if (bj.x < a && bj.x + bj.w > a) { hitA = true; break; } }
          if (hitA) break;
          a -= step;
        }
        while (c < maxX) {
          var hitC = false;
          for (var k = 0; k < bs.length; k++) { var bk = bs[k]; if (bk.x < c && bk.x + bk.w > c) { hitC = true; break; } }
          if (hitC) break;
          c += step;
        }
        if (c - a > bestW) { bestW = c - a; best = (a + c) / 2; }
      }
      if (!best || bestW < W * 0.05) return [bs];
      var L = [], R = [];
      bs.forEach(function (b) { ((b.x + b.w / 2) < best ? L : R).push(b); });
      if (L.length < 2 || R.length < 2) return [bs];
      return gutter(L).concat(gutter(R));
    }
    var cols = gutter(boxes);

    // 2) 每列内聚行，再按行间距切段
    var regions = [];
    cols.forEach(function (bs, ci) {
      var lines = [];
      bs.slice().sort(function (a, b) { return (a.y + a.h / 2) - (b.y + b.h / 2); }).forEach(function (b) {
        var hit = null;
        for (var i = lines.length - 1; i >= 0 && i >= lines.length - 6; i--) {
          var L = lines[i];
          var ov = Math.min(L.y1, b.y + b.h) - Math.max(L.y0, b.y);
          if (ov > Math.min(L.h, b.h) * 0.55) { hit = L; break; }
        }
        if (!hit) lines.push({ y0: b.y, y1: b.y + b.h, h: b.h, x0: b.x, x1: b.x + b.w, n: 1 });
        else {
          hit.y0 = Math.min(hit.y0, b.y); hit.y1 = Math.max(hit.y1, b.y + b.h);
          hit.x0 = Math.min(hit.x0, b.x); hit.x1 = Math.max(hit.x1, b.x + b.w);
          hit.h = Math.min(hit.h, b.h); hit.n++;
        }
      });
      lines.forEach(function (L) { L.cy = (L.y0 + L.y1) / 2; });
      lines.sort(function (a, b) { return a.cy - b.cy; });

      var cur = null;
      lines.forEach(function (L) {
        var brk = cur && (L.y0 - cur.y1) > Math.max(medH * 1.3, L.h * 0.8);
        if (!cur || brk) {
          if (cur) regions.push(cur);
          cur = { col: ci, n: 0, y0: L.y0, y1: L.y1, x0: L.x0, x1: L.x1 };
        }
        cur.n++;
        cur.y0 = Math.min(cur.y0, L.y0); cur.y1 = Math.max(cur.y1, L.y1);
        cur.x0 = Math.min(cur.x0, L.x0); cur.x1 = Math.max(cur.x1, L.x1);
      });
      if (cur) regions.push(cur);
    });
    if (!regions.length) return null;

    // 3) 单行小段并回同列相邻段（避免一行标题、一行结论各占一次请求）
    regions.sort(function (a, b) { return (a.col - b.col) || (a.y0 - b.y0); });
    var merged = [];
    regions.forEach(function (r) {
      var prev = merged[merged.length - 1];
      var small = r.n <= 1;
      if (prev && small && prev.col === r.col && (r.y0 - prev.y1) < medH * 1.6) {
        prev.n += r.n;
        prev.y0 = Math.min(prev.y0, r.y0); prev.y1 = Math.max(prev.y1, r.y1);
        prev.x0 = Math.min(prev.x0, r.x0); prev.x1 = Math.max(prev.x1, r.x1);
      } else merged.push(r);
    });

    // 超过上限：把行数最少的并进前一块（直接丢会丢内容）
    while (merged.length > MAX_REGIONS) {
      var mi = 1, mv = Infinity;
      for (var i = 1; i < merged.length; i++) if (merged[i].n < mv) { mv = merged[i].n; mi = i; }
      var a = merged[mi - 1], b = merged[mi];
      a.n += b.n;
      a.y0 = Math.min(a.y0, b.y0); a.y1 = Math.max(a.y1, b.y1);
      a.x0 = Math.min(a.x0, b.x0); a.x1 = Math.max(a.x1, b.x1);
      merged.splice(mi, 1);
    }
    if (merged.length < 2) return null;

    return merged.map(function (r, i) {
      return {
        box: [r.x0 / W * 1000, r.y0 / H * 1000, r.x1 / W * 1000, r.y1 / H * 1000],
        type: (r.n === 1 && (r.x1 - r.x0) > W * 0.3) ? 'title' : 'text',
        lines: r.n, order: i, source: 'local'
      };
    });
  }

  /* ---------- 裁剪 ---------- */
  // 放大是关键：一块区域在整页里可能只占 300px 高，模型看到的就是"一团字"；
  // 单独裁出来放大 2~3 倍后，同样的笔画有了 3 倍像素，认字率完全不同。
  function crop(canvas, region, targetLong) {
    var W = canvas.width, H = canvas.height;
    var b = region.box;
    var padX = (b[2] - b[0]) * 0.010, padY = (b[3] - b[1]) * 0.018;
    var x0 = Math.max(0, (b[0] - padX) / 1000 * W);
    var y0 = Math.max(0, (b[1] - padY) / 1000 * H);
    var x1 = Math.min(W, (b[2] + padX) / 1000 * W);
    var y1 = Math.min(H, (b[3] + padY) / 1000 * H);
    var w = Math.max(8, x1 - x0), h = Math.max(8, y1 - y0);
    // 放大到"每个字够高"就停，不是越大越好：实测把 490px 宽的一栏硬拉到 2000px
    // （4 倍插值）后，模型开始读糊字、还会凭空补出"二、定积分的应用"这种不存在的行。
    // 上限 1.6 倍，刚好补足小字，又不至于把笔画插值成色块。
    var s = Math.max(1, Math.min(targetLong / Math.max(w, h), 1.6));
    var out = document.createElement('canvas');
    out.width = Math.round(w * s);
    out.height = Math.round(h * s);
    var ctx = out.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(canvas, x0, y0, w, h, 0, 0, out.width, out.height);
    return out;
  }

  /* ---------- 主入口 ---------- */
  // 先拿本地检测框（既是吸附目标，也是 AI 失败时的兜底），再请 AI 划区定序。
  async function plan(canvas, hooks) {
    hooks = hooks || {};
    var det = null;
    try {
      det = await window.PPOCR.detectOnly(canvas);
      det.boxes.forEach(function (b) { b._W = det.width; b._H = det.height; });
    } catch (e) { console.warn('[layout] 本地检测失败', e); }

    var regions = null, source = '';
    if (window.CloudOCR && window.CloudOCR.hasCredentials && window.CloudOCR.hasCredentials()) {
      try {
        if (hooks.onStep) hooks.onStep('让 AI 划分区域…');
        regions = await planFromCloud(canvas, det && det.boxes);
        if (regions && regions.length >= 2) {
          source = 'ai';
          if (hooks.onStep) {
            var snapped = regions.filter(function (r) { return r.snapped; }).length;
            hooks.onStep('AI 划出 ' + regions.length + ' 个区域' + (snapped ? '（已对齐文字行）' : ''));
          }
        } else regions = null;
      } catch (e) {
        console.warn('[layout] AI 规划失败，改用本地几何', e);
        regions = null;
      }
    }
    if (!regions) {
      try {
        if (hooks.onStep) hooks.onStep('划分区域（本地几何）…');
        regions = det ? planFromBoxes(det) : null;
        if (regions) source = 'local';
      } catch (e) { console.warn('[layout] 本地规划失败', e); }
    }
    if (!regions || regions.length < 2) return null;
    regions.forEach(function (r, i) { r.order = i; r.source = source; });
    return { regions: regions, source: source };
  }

  return {
    plan: plan,
    planFromBoxes: planFromBoxes,
    planFromCloud: planFromCloud,
    gridImage: gridImage,
    cellsToBox: cellsToBox,
    snapToBoxes: snapToBoxes,
    dedupe: dedupe,
    repair: repair,
    sanitize: sanitize,
    crop: crop,
    normBox: normBox
  };
})();
