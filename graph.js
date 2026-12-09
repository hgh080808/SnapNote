/* graph.js — 数学函数图像核心
 *
 * 思路：用户输入函数表达式，程序生成规范 SVG 坐标图（网格 / 坐标轴 / 刻度 / 曲线）。
 * 图由数据生成，不是 AI 画的——线条规范、放大不糊、改表达式整张图重画。
 * 表达式解析自己实现（分词 → 递归下降 → AST → 求值），不用 new Function：
 * 既安全（不执行任意 JS），又能在 CSP 下运行。
 *
 * 数据结构（g）：
 *   { v:1, funcs:[{expr,color,visible}], xmin,xmax,ymin,ymax, grid }
 * 存进笔记正文时编码成一行：![函数图像](graph:BASE64)
 */
(function (global) {
  'use strict';

  var VB_W = 900, VB_H = 560;
  var COLORS = ['#2f6b4f', '#c0392b', '#2c5aa0', '#8e44ad', '#d35400'];

  /* ---------- 表达式解析：分词 ---------- */
  function tokenize(src) {
    var s = String(src == null ? '' : src).trim().toLowerCase()
      .replace(/π/g, 'pi').replace(/×/g, '*').replace(/÷/g, '/')
      .replace(/−/g, '-').replace(/＋/g, '+').replace(/．/g, '.');
    var out = [], i = 0;
    var FN = ['asin', 'acos', 'atan', 'sqrt', 'sin', 'cos', 'tan', 'ln', 'log', 'exp',
      'abs', 'sign', 'floor', 'ceil', 'round', 'min', 'max', 'pow'];
    while (i < s.length) {
      var c = s.charAt(i);
      if (/\s/.test(c)) { i++; continue; }
      if (/[0-9.]/.test(c)) {
        var j = i, dot = 0;
        while (j < s.length && (/[0-9]/.test(s.charAt(j)) || (s.charAt(j) === '.' && dot++ === 0))) j++;
        var num = s.slice(i, j);
        if (num === '.') throw new Error('数字不完整');
        out.push({ t: 'num', v: parseFloat(num) }); i = j; continue;
      }
      if (/[a-z]/.test(c)) {
        var k = i;
        while (k < s.length && /[a-z0-9]/.test(s.charAt(k))) k++;
        var word = s.slice(i, k);
        if (FN.indexOf(word) >= 0) out.push({ t: 'fn', v: word });
        else if (word === 'pi' || word === 'e') out.push({ t: 'num', v: word === 'pi' ? Math.PI : Math.E });
        else if (word === 'x') out.push({ t: 'var' });
        else throw new Error('不认识的符号：' + word);
        i = k; continue;
      }
      if ('+-*/^(),'.indexOf(c) >= 0) { out.push({ t: c }); i++; continue; }
      throw new Error('不认识的字符：' + c);
    }
    return out;
  }

  /* ---------- 递归下降：expr → term → power → unary → atom ---------- */
  function parse(src) {
    var ts = tokenize(src), p = 0;
    function peek() { return ts[p]; }
    function eat(t) { if (ts[p] && ts[p].t === t) { p++; return true; } return false; }
    function expr() {
      var n = term();
      while (peek() && (peek().t === '+' || peek().t === '-')) {
        var op = ts[p++].t; n = { op: op, a: n, b: term() };
      }
      return n;
    }
    function term() {
      var n = unary();
      while (peek() && (peek().t === '*' || peek().t === '/')) {
        var op = ts[p++].t; n = { op: op, a: n, b: unary() };
      }
      return n;
    }
    function unary() {
      if (eat('-')) return { op: 'neg', a: unary() };
      if (eat('+')) return unary();
      return power();
    }
    function power() {
      var n = atom();
      // 右结合：2^3^2 = 2^(3^2)
      if (eat('^')) n = { op: '^', a: n, b: unary() };
      return n;
    }
    function atom() {
      var t = peek();
      if (!t) throw new Error('表达式不完整');
      if (t.t === 'num') { p++; return { op: 'num', v: t.v }; }
      if (t.t === 'var') { p++; return { op: 'var' }; }
      if (eat('(')) {
        var n = expr();
        if (!eat(')')) throw new Error('括号不匹配');
        return n;
      }
      if (t.t === 'fn') {
        var name = t.v; p++;
        if (!eat('(')) throw new Error(name + ' 后面要有括号');
        var args = [expr()];
        while (eat(',')) args.push(expr());
        if (!eat(')')) throw new Error(name + ' 括号不匹配');
        return { op: 'fn', name: name, args: args };
      }
      throw new Error('表达式里有多余的符号');
    }
    var ast = expr();
    if (p < ts.length) throw new Error('表达式末尾有多余内容');
    return ast;
  }

  /* ---------- 求值 ---------- */
  function evaluate(node, x) {
    switch (node.op) {
      case 'num': return node.v;
      case 'var': return x;
      case 'neg': return -evaluate(node.a, x);
      case '+': return evaluate(node.a, x) + evaluate(node.b, x);
      case '-': return evaluate(node.a, x) - evaluate(node.b, x);
      case '*': return evaluate(node.a, x) * evaluate(node.b, x);
      case '/': return evaluate(node.a, x) / evaluate(node.b, x);
      case '^': return Math.pow(evaluate(node.a, x), evaluate(node.b, x));
      case 'fn':
        var a = node.args.map(function (n) { return evaluate(n, x); });
        switch (node.name) {
          case 'sin': return Math.sin(a[0]);
          case 'cos': return Math.cos(a[0]);
          case 'tan': return Math.tan(a[0]);
          case 'asin': return Math.asin(a[0]);
          case 'acos': return Math.acos(a[0]);
          case 'atan': return Math.atan(a[0]);
          case 'sqrt': return Math.sqrt(a[0]);
          case 'ln': return Math.log(a[0]);
          case 'log': return Math.log10 ? Math.log10(a[0]) : Math.log(a[0]) / Math.LN10;
          case 'exp': return Math.exp(a[0]);
          case 'abs': return Math.abs(a[0]);
          case 'sign': return Math.sign(a[0]);
          case 'floor': return Math.floor(a[0]);
          case 'ceil': return Math.ceil(a[0]);
          case 'round': return Math.round(a[0]);
          case 'min': return Math.min.apply(null, a);
          case 'max': return Math.max.apply(null, a);
          case 'pow': return Math.pow(a[0], a[1]);
        }
        return NaN;
    }
    return NaN;
  }

  // 校验表达式：语法错 / 所有采样点都算不出值时报错
  function validate(expr) {
    var ast = parse(expr);
    var ok = 0;
    for (var i = 0; i <= 40; i++) {
      var x = -5 + i * 0.25;
      var y = evaluate(ast, x);
      if (isFinite(y)) ok++;
    }
    if (!ok) throw new Error('这个函数在采样范围内没有有效值');
    return ast;
  }

  /* ---------- 数据规范化 ---------- */
  function newGraph() {
    return { v: 1, funcs: [{ expr: 'sin(x)', color: COLORS[0], visible: true }],
      xmin: -6, xmax: 6, ymin: -4, ymax: 4, grid: true };
  }
  function num(v, d) { v = +v; return isFinite(v) ? v : d; }
  function normalize(g) {
    if (!g || typeof g !== 'object') return newGraph();
    var xmin = num(g.xmin, -6), xmax = num(g.xmax, 6);
    var ymin = num(g.ymin, -4), ymax = num(g.ymax, 4);
    if (xmax - xmin < 0.01) xmax = xmin + 1;
    if (ymax - ymin < 0.01) ymax = ymin + 1;
    var funcs = Array.isArray(g.funcs) ? g.funcs.slice(0, 5).map(function (f, i) {
      return { expr: String(f && f.expr || '').slice(0, 120),
        color: /^#[0-9a-f]{6}$/i.test(f && f.color || '') ? f.color : COLORS[i % COLORS.length],
        visible: f && f.visible !== false };
    }).filter(function (f) { return f.expr.trim(); }) : [];
    if (!funcs.length) funcs = newGraph().funcs;
    return { v: 1, funcs: funcs, xmin: xmin, xmax: xmax, ymin: ymin, ymax: ymax, grid: g.grid !== false };
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function uid() { return Math.random().toString(36).slice(2, 9); }

  /* ---------- 刻度 ---------- */
  function niceStep(span, target) {
    var raw = span / target;
    var mag = Math.pow(10, Math.floor(Math.log10(raw)));
    var r = raw / mag;
    var s = r < 1.5 ? 1 : r < 3 ? 2 : r < 7 ? 5 : 10;
    return s * mag;
  }
  function fmtTick(v, step) {
    if (Math.abs(v) < step * 1e-6) return '0';
    var dec = Math.max(0, -Math.floor(Math.log10(step)) + (step < 1 ? 1 : 0));
    return (+v.toFixed(dec)).toString();
  }

  /* ---------- 渲染 ---------- */
  function render(g, opts) {
    opts = opts || {};
    g = normalize(g);
    var color = opts.color || 'currentColor';
    var m = { l: 58, r: 22, t: 22, b: 48 };
    var w = VB_W - m.l - m.r, h = VB_H - m.t - m.b;
    var sx = function (x) { return m.l + (x - g.xmin) / (g.xmax - g.xmin) * w; };
    var sy = function (y) { return m.t + (g.ymax - y) / (g.ymax - g.ymin) * h; };
    var out = [];

    out.push('<rect x="0" y="0" width="' + VB_W + '" height="' + VB_H + '" fill="none"/>');

    var xs = niceStep(g.xmax - g.xmin, 10), ys = niceStep(g.ymax - g.ymin, 8);
    // 网格
    if (g.grid) {
      var gx = Math.ceil(g.xmin / xs) * xs, gy = Math.ceil(g.ymin / ys) * ys;
      for (var x = gx; x <= g.xmax + xs * 1e-6; x += xs) {
        var px = sx(x);
        out.push('<line x1="' + px.toFixed(1) + '" y1="' + m.t + '" x2="' + px.toFixed(1) +
          '" y2="' + (m.t + h) + '" stroke="' + color + '" stroke-width="0.6" opacity="0.13"/>');
      }
      for (var y = gy; y <= g.ymax + ys * 1e-6; y += ys) {
        var py = sy(y);
        out.push('<line x1="' + m.l + '" y1="' + py.toFixed(1) + '" x2="' + (m.l + w) +
          '" y2="' + py.toFixed(1) + '" stroke="' + color + '" stroke-width="0.6" opacity="0.13"/>');
      }
    }
    // 坐标轴
    var ox = Math.min(Math.max(sx(0), m.l), m.l + w), oy = Math.min(Math.max(sy(0), m.t), m.t + h);
    out.push('<line x1="' + m.l + '" y1="' + oy.toFixed(1) + '" x2="' + (m.l + w) +
      '" y2="' + oy.toFixed(1) + '" stroke="' + color + '" stroke-width="1.4"/>');
    out.push('<line x1="' + ox.toFixed(1) + '" y1="' + m.t + '" x2="' + ox.toFixed(1) +
      '" y2="' + (m.t + h) + '" stroke="' + color + '" stroke-width="1.4"/>');
    // 箭头
    out.push('<path d="M' + (m.l + w - 8) + ' ' + (oy - 4) + ' L' + (m.l + w) + ' ' + oy +
      ' L' + (m.l + w - 8) + ' ' + (oy + 4) + '" fill="none" stroke="' + color + '" stroke-width="1.4"/>');
    out.push('<path d="M' + (ox - 4) + ' ' + (m.t + 8) + ' L' + ox + ' ' + m.t +
      ' L' + (ox + 4) + ' ' + (m.t + 8) + '" fill="none" stroke="' + color + '" stroke-width="1.4"/>');
    out.push('<text x="' + (m.l + w - 2) + '" y="' + (oy - 10) + '" text-anchor="end" fill="' + color +
      '" font-size="13" font-style="italic">x</text>');
    out.push('<text x="' + (ox + 10) + '" y="' + (m.t + 12) + '" fill="' + color +
      '" font-size="13" font-style="italic">y</text>');

    // 刻度数字
    var gx2 = Math.ceil(g.xmin / xs) * xs;
    for (var x2 = gx2; x2 <= g.xmax + xs * 1e-6; x2 += xs) {
      if (Math.abs(x2) < xs * 1e-6) continue;
      out.push('<line x1="' + sx(x2).toFixed(1) + '" y1="' + (oy - 4) + '" x2="' + sx(x2).toFixed(1) +
        '" y2="' + (oy + 4) + '" stroke="' + color + '" stroke-width="1"/>');
      out.push('<text x="' + sx(x2).toFixed(1) + '" y="' + (oy + 17) + '" text-anchor="middle" fill="' +
        color + '" font-size="11">' + fmtTick(x2, xs) + '</text>');
    }
    var gy2 = Math.ceil(g.ymin / ys) * ys;
    for (var y2 = gy2; y2 <= g.ymax + ys * 1e-6; y2 += ys) {
      if (Math.abs(y2) < ys * 1e-6) continue;
      out.push('<line x1="' + (ox - 4) + '" y1="' + sy(y2).toFixed(1) + '" x2="' + (ox + 4) +
        '" y2="' + sy(y2).toFixed(1) + '" stroke="' + color + '" stroke-width="1"/>');
      out.push('<text x="' + (ox - 8) + '" y="' + (sy(y2) + 4).toFixed(1) + '" text-anchor="end" fill="' +
        color + '" font-size="11">' + fmtTick(y2, ys) + '</text>');
    }
    out.push('<text x="' + (ox + 6) + '" y="' + (oy + 16) + '" fill="' + color + '" font-size="11">0</text>');

    // 曲线：逐段采样，遇到无效值 / 跳变 / 出界断开（tan 渐近线、sqrt 定义域外不连线）
    var N = 900;
    g.funcs.forEach(function (f) {
      if (!f.visible) return;
      var ast;
      try { ast = parse(f.expr); } catch (e) { return; }
      var seg = [], parts = [];
      for (var i = 0; i <= N; i++) {
        var x = g.xmin + (g.xmax - g.xmin) * i / N;
        var y;
        try { y = evaluate(ast, x); } catch (e) { y = NaN; }
        var good = isFinite(y) && Math.abs(y) < 1e7;
        if (good) {
          var py = sy(y);
          // 相邻点纵向跨度过大 = 渐近线跳变，断开
          if (seg.length && Math.abs(py - seg[seg.length - 1][1]) > h * 0.8) {
            if (seg.length > 1) parts.push(seg);
            seg = [];
          }
          seg.push([sx(x), py]);
        } else {
          if (seg.length > 1) parts.push(seg);
          seg = [];
        }
      }
      if (seg.length > 1) parts.push(seg);
      parts.forEach(function (pp) {
        var d = pp.map(function (q, i) {
          return (i ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1);
        }).join(' ');
        out.push('<path d="' + d + '" fill="none" stroke="' + f.color + '" stroke-width="2.4" ' +
          'stroke-linecap="round" stroke-linejoin="round"/>');
      });
    });

    // 图例
    g.funcs.forEach(function (f, i) {
      if (!f.visible) return;
      var ly = m.t + 12 + i * 20;
      out.push('<line x1="' + (m.l + w - 118) + '" y1="' + ly + '" x2="' + (m.l + w - 92) +
        '" y2="' + ly + '" stroke="' + f.color + '" stroke-width="2.4"/>');
      out.push('<text x="' + (m.l + w - 86) + '" y="' + (ly + 4) + '" fill="' + color +
        '" font-size="12">y = ' + esc(f.expr) + '</text>');
    });

    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + VB_W + ' ' + VB_H +
      '" preserveAspectRatio="xMidYMid meet">' + out.join('') + '</svg>';
  }

  /* ---------- 编码 / 标记 ---------- */
  function encode(g) {
    var bytes = new TextEncoder().encode(JSON.stringify(normalize(g)));
    var bin = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }
  function decode(s) {
    try {
      var bin = atob(String(s || ''));
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return normalize(JSON.parse(new TextDecoder().decode(bytes)));
    } catch (e) { return newGraph(); }
  }
  var MARKER_RE = /^!\[函数图像\]\(graph:([A-Za-z0-9+/=]+)\)$/;
  function marker(g) { return '![函数图像](graph:' + encode(g) + ')'; }
  function markerGraph(line) {
    var m = MARKER_RE.exec(String(line == null ? '' : line).trim());
    return m ? decode(m[1]) : null;
  }

  global.Graph = {
    version: 1, VB_W: VB_W, VB_H: VB_H, COLORS: COLORS,
    newGraph: newGraph, normalize: normalize, render: render,
    parse: parse, evaluate: evaluate, validate: validate,
    encode: encode, decode: decode, marker: marker, markerGraph: markerGraph, uid: uid
  };
})(window);
