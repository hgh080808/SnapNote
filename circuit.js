/* circuit.js — 电路图编辑器核心
 *
 * 思路：AI 不画图，用户自己拖元件连线；图由这份网表数据程序生成，
 * 所以线条规范、放大不糊、改一个参数整张图重画。
 *
 * 数据结构（net）：
 *   { v:1, parts:[{id,type,x,y,rot,label,value}], wires:[{id,from:[partId,pinIdx],to:[partId,pinIdx]}] }
 * 存进笔记正文时编码成一行：![电路图](circuit:BASE64)
 */
(function (global) {
  'use strict';

  var VB_W = 900, VB_H = 560;

  // 元件库。局部坐标，中心 (0,0)。pins 是引脚局部坐标，旋转后用于连线和命中。
  // draw(color) 返回 SVG 片段，不含 transform（由渲染层套）。
  var PARTS = {
    R: {
      zh: '电阻', en: 'Resistor', cat: 'passive', pins: [[-40, 0], [40, 0]],
      draw: function (c) {
        return '<path d="M-40 0 H-24 M24 0 H40 M-24 -11 H24 V11 H-24 Z" fill="none" stroke="' + c + '" stroke-width="2"/>';
      }
    },
    C: {
      zh: '电容', en: 'Capacitor', cat: 'passive', pins: [[-40, 0], [40, 0]],
      draw: function (c) {
        return '<path d="M-40 0 H-7 M7 0 H40 M-7 -19 V19 M7 -19 V19" fill="none" stroke="' + c + '" stroke-width="2"/>';
      }
    },
    L: {
      zh: '电感', en: 'Inductor', cat: 'passive', pins: [[-40, 0], [40, 0]],
      draw: function (c) {
        return '<path d="M-40 0 H-26 a6.5 6.5 0 0 1 13 0 a6.5 6.5 0 0 1 13 0 a6.5 6.5 0 0 1 13 0 a6.5 6.5 0 0 1 13 0 H40" fill="none" stroke="' + c + '" stroke-width="2"/>';
      }
    },
    SW: {
      zh: '开关', en: 'Switch', cat: 'passive', pins: [[-40, 0], [40, 0]],
      draw: function (c) {
        return '<path d="M-40 0 H-18 M18 0 H40 M-18 0 L16 -15" fill="none" stroke="' + c + '" stroke-width="2"/>' +
          '<circle cx="-18" cy="0" r="3.5" fill="' + c + '"/><circle cx="18" cy="0" r="3.5" fill="' + c + '"/>';
      }
    },
    D: {
      zh: '二极管', en: 'Diode', cat: 'semi', pins: [[-40, 0], [40, 0]],
      draw: function (c) {
        return '<path d="M-40 0 H-14 M12 -15 V15 M12 0 H40" fill="none" stroke="' + c + '" stroke-width="2"/>' +
          '<path d="M-14 -14 L12 0 L-14 14 Z" fill="' + c + '"/>';
      }
    },
    LED: {
      zh: '发光二极管', en: 'LED', cat: 'semi', pins: [[-40, 0], [40, 0]],
      draw: function (c) {
        return '<path d="M-40 0 H-14 M12 -15 V15 M12 0 H40" fill="none" stroke="' + c + '" stroke-width="2"/>' +
          '<path d="M-14 -14 L12 0 L-14 14 Z" fill="' + c + '"/>' +
          '<path d="M20 -22 L32 -30 M26 -30 H32 V-24 M26 -12 L38 -20 M32 -20 H38 V-14" fill="none" stroke="' + c + '" stroke-width="1.6"/>';
      }
    },
    Q: {
      zh: '三极管', en: 'Transistor', cat: 'semi', pins: [[-40, 0], [40, -30], [40, 30]],
      draw: function (c) {
        return '<circle cx="0" cy="0" r="25" fill="none" stroke="' + c + '" stroke-width="2"/>' +
          '<path d="M-40 0 H-10 M-10 -17 V17 M-10 -8 L16 -22 M16 -22 H40 M-10 8 L16 22 M16 22 H40" fill="none" stroke="' + c + '" stroke-width="2"/>' +
          '<path d="M16 22 L7 17 L11 28 Z" fill="' + c + '"/>';
      }
    },
    OP: {
      zh: '运放', en: 'Op amp', cat: 'semi', pins: [[-44, -16], [-44, 16], [48, 0]],
      draw: function (c) {
        return '<path d="M-28 -26 L-28 26 L32 0 Z" fill="none" stroke="' + c + '" stroke-width="2"/>' +
          '<path d="M-44 -16 H-28 M-44 16 H-28 M32 0 H48" fill="none" stroke="' + c + '" stroke-width="2"/>' +
          '<text x="-22" y="-11" fill="' + c + '" font-size="16">−</text>' +
          '<text x="-22" y="23" fill="' + c + '" font-size="16">+</text>';
      }
    },
    VCC: {
      zh: '电源正极', en: 'VCC', cat: 'power', pins: [[0, 18]],
      draw: function (c) {
        return '<path d="M0 18 V-10 M-13 -10 H13" fill="none" stroke="' + c + '" stroke-width="2"/>' +
          '<text x="18" y="-12" fill="' + c + '" font-size="14">VCC</text>';
      }
    },
    GND: {
      zh: '接地', en: 'Ground', cat: 'power', pins: [[0, -18]],
      draw: function (c) {
        return '<path d="M0 -18 V2 M-16 2 H16 M-11 8 H11 M-6 14 H6" fill="none" stroke="' + c + '" stroke-width="2"/>';
      }
    },
    NODE: {
      zh: '连接点', en: 'Junction', cat: 'power', pins: [[0, 0]],
      draw: function (c) { return '<circle cx="0" cy="0" r="5.5" fill="' + c + '"/>'; }
    },
    PORT: {
      zh: '端口', en: 'Port', cat: 'power', pins: [[-36, 0]],
      draw: function (c) {
        return '<path d="M-36 0 H-9" fill="none" stroke="' + c + '" stroke-width="2"/>' +
          '<circle cx="-9" cy="0" r="5.5" fill="none" stroke="' + c + '" stroke-width="2"/>';
      }
    },
    TXT: {
      zh: '文字', en: 'Text', cat: 'power', pins: [],
      draw: function (c, p) {
        return '<text x="0" y="0" text-anchor="middle" fill="' + c + '" font-size="16">' + esc(p && p.value || '文字') + '</text>';
      }
    },
    AND: {
      zh: '与门', en: 'AND', cat: 'logic', pins: [[-44, -12], [-44, 12], [26, 0]],
      draw: gateDraw('AND')
    },
    OR: {
      zh: '或门', en: 'OR', cat: 'logic', pins: [[-44, -12], [-44, 12], [26, 0]],
      draw: gateDraw('OR')
    },
    NOT: {
      zh: '非门', en: 'NOT', cat: 'logic', pins: [[-44, 0], [28, 0]],
      draw: gateDraw('NOT')
    },
    NAND: {
      zh: '与非门', en: 'NAND', cat: 'logic', pins: [[-44, -12], [-44, 12], [32, 0]],
      draw: gateDraw('NAND')
    },
    NOR: {
      zh: '或非门', en: 'NOR', cat: 'logic', pins: [[-44, -12], [-44, 12], [32, 0]],
      draw: gateDraw('NOR')
    },
    XOR: {
      zh: '异或门', en: 'XOR', cat: 'logic', pins: [[-44, -12], [-44, 12], [26, 0]],
      draw: gateDraw('XOR')
    }
  };

  var CATS = [
    { id: 'passive', zh: '无源元件', en: 'Passive' },
    { id: 'semi', zh: '半导体', en: 'Semiconductors' },
    { id: 'power', zh: '电源与连接', en: 'Power & nodes' },
    { id: 'logic', zh: '逻辑门', en: 'Logic gates' }
  ];

  function gateDraw(kind) {
    return function (c) {
      var s = '<path d="M-44 -12 H-32 M-44 12 H-32" fill="none" stroke="' + c + '" stroke-width="2"/>';
      if (kind === 'AND' || kind === 'NAND') {
        s += '<path d="M-32 -22 H-10 A22 22 0 0 1 -10 22 H-32 Z" fill="none" stroke="' + c + '" stroke-width="2"/>';
      } else if (kind === 'NOT') {
        s += '<path d="M-32 -22 L-32 22 L12 0 Z" fill="none" stroke="' + c + '" stroke-width="2"/>' +
          '<circle cx="18" cy="0" r="6" fill="none" stroke="' + c + '" stroke-width="2"/>';
      } else {
        s += '<path d="M-32 -22 Q-4 -22 16 0 Q-4 22 -32 22 Q-20 0 -32 -22 Z" fill="none" stroke="' + c + '" stroke-width="2"/>';
        if (kind === 'XOR') s += '<path d="M-38 -22 Q-26 0 -38 22" fill="none" stroke="' + c + '" stroke-width="2"/>';
      }
      if (kind === 'NAND' || kind === 'NOR') {
        s += '<circle cx="28" cy="0" r="6" fill="none" stroke="' + c + '" stroke-width="2"/>' +
          '<path d="M22 0 H34" fill="none" stroke="' + c + '" stroke-width="2"/>';
      } else {
        s += '<path d="M12 0 H28" fill="none" stroke="' + c + '" stroke-width="2"/>';
      }
      return s;
    };
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
    });
  }

  function uid() { return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  function newNet() { return { v: 1, parts: [], wires: [] }; }

  function addPart(net, type, x, y) {
    if (!PARTS[type]) return null;
    var p = { id: uid(), type: type, x: Math.round(x), y: Math.round(y), rot: 0, label: '', value: '' };
    net.parts.push(p);
    return p;
  }

  function removePart(net, id) {
    net.parts = net.parts.filter(function (p) { return p.id !== id; });
    net.wires = net.wires.filter(function (w) { return w.from[0] !== id && w.to[0] !== id; });
  }

  function addWire(net, from, to) {
    if (!from || !to) return null;
    if (from[0] === to[0] && from[1] === to[1]) return null;
    var dup = net.wires.some(function (w) {
      return (w.from[0] === from[0] && w.from[1] === from[1] && w.to[0] === to[0] && w.to[1] === to[1]) ||
        (w.to[0] === from[0] && w.to[1] === from[1] && w.from[0] === to[0] && w.from[1] === to[1]);
    });
    if (dup) return null;
    var w = { id: uid(), from: from.slice(), to: to.slice() };
    net.wires.push(w);
    return w;
  }

  function rotate(lx, ly, deg) {
    var r = (deg || 0) * Math.PI / 180;
    return [lx * Math.cos(r) - ly * Math.sin(r), lx * Math.sin(r) + ly * Math.cos(r)];
  }

  // 引脚全局坐标
  function pinPos(part, pinIdx) {
    if (!part || !PARTS[part.type]) return null;
    var lp = PARTS[part.type].pins[pinIdx];
    if (!lp) return null;
    var q = rotate(lp[0], lp[1], part.rot);
    return { x: part.x + q[0], y: part.y + q[1] };
  }

  function partById(net, id) {
    for (var i = 0; i < net.parts.length; i++) if (net.parts[i].id === id) return net.parts[i];
    return null;
  }

  // 正交折线：先水平到中点，再垂直，再水平。同水平/垂直时走直线。
  function wirePath(a, b) {
    var dx = Math.abs(b.x - a.x), dy = Math.abs(b.y - a.y);
    var f = function (n) { return Math.round(n * 10) / 10; };
    if (dy < 6) return 'M' + f(a.x) + ' ' + f(a.y) + ' H' + f(b.x);
    if (dx < 6) return 'M' + f(a.x) + ' ' + f(a.y) + ' V' + f(b.y);
    var mx = (a.x + b.x) / 2;
    return 'M' + f(a.x) + ' ' + f(a.y) + ' H' + f(mx) + ' V' + f(b.y) + ' H' + f(b.x);
  }

  /* 渲染。opts:
   *   editor  — 加 data-id / data-pin、引脚圆点、选中高亮
   *   selected — 选中对象 id
   *   color   — 线条颜色，默认 currentColor
   */
  function render(net, opts) {
    opts = opts || {};
    var color = opts.color || 'currentColor';
    var editor = !!opts.editor;
    var sel = opts.selected || '';
    net = normalize(net);
    var out = [];

    if (editor) {
      out.push('<defs><pattern id="ckgrid" width="20" height="20" patternUnits="userSpaceOnUse">' +
        '<path d="M20 0 H0 V20" fill="none" stroke="' + color + '" stroke-width="0.5" opacity="0.13"/></pattern></defs>');
      out.push('<rect x="0" y="0" width="' + VB_W + '" height="' + VB_H + '" fill="url(#ckgrid)" data-canvas-bg="1"/>');
    }

    // 连线在下层
    net.wires.forEach(function (w) {
      var a = pinPos(partById(net, w.from[0]), w.from[1]);
      var b = pinPos(partById(net, w.to[0]), w.to[1]);
      if (!a || !b) return;
      var hi = editor && sel === w.id;
      out.push('<path class="ck-wire" d="' + wirePath(a, b) + '" fill="none" stroke="' +
        color + '" stroke-width="' + (hi ? 3.5 : 2) + '"' +
        (editor ? ' data-wire="' + w.id + '"' : '') + '/>');
      // 端点连接点
      [a, b].forEach(function (q) {
        out.push('<circle class="ck-joint" cx="' + Math.round(q.x) + '" cy="' + Math.round(q.y) +
          '" r="3.5" fill="' + color + '"/>');
      });
    });

    // 元件
    net.parts.forEach(function (p) {
      var def = PARTS[p.type];
      if (!def) return;
      var hi = editor && sel === p.id;
      if (hi) {
        out.push('<rect x="' + (p.x - 52) + '" y="' + (p.y - 46) + '" width="104" height="92" rx="6" ' +
          'fill="none" stroke="' + color + '" stroke-width="1" stroke-dasharray="4 3" opacity="0.55"/>');
      }
      out.push('<g class="ck-part" transform="translate(' + p.x + ' ' + p.y + ') rotate(' + (p.rot || 0) + ')"' +
        (editor ? ' data-part="' + p.id + '"' : '') + '>' + def.draw(color, p) + '</g>');
      // 编辑模式下的引脚命中点：放在旋转组外，用全局坐标，方便点击
      if (editor) {
        def.pins.forEach(function (_, i) {
          var q = pinPos(p, i);
          out.push('<circle class="ck-pin" cx="' + Math.round(q.x) + '" cy="' + Math.round(q.y) +
            '" r="9" fill="none" stroke="' + color + '" stroke-width="1.5" ' +
            'data-pin-part="' + p.id + '" data-pin="' + i + '"/>');
        });
      }
      // 标签统一画在元件下方，不跟着旋转（旋转后文字倒过来没法读）
      var label = [p.label, p.value].filter(Boolean).join(' ');
      if (label && p.type !== 'TXT') {
        out.push('<text class="ck-label" data-for="' + p.id + '" x="' + p.x + '" y="' + (p.y + 42) +
          '" text-anchor="middle" fill="' + color + '" font-size="13">' + esc(label) + '</text>');
      }
    });

    // 不设 width/height 百分比：SVG 在 flex 容器里百分比高度会解析成 0，
    // 退回 18px 默认尺寸。用 CSS position:absolute + inset:0 撑满由样式层负责。
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + VB_W + ' ' + VB_H +
      '" preserveAspectRatio="xMidYMid meet">' + out.join('') + '</svg>';
  }

  function normalize(net) {
    if (!net || typeof net !== 'object') return newNet();
    return {
      v: 1,
      parts: Array.isArray(net.parts) ? net.parts.filter(function (p) {
        return p && PARTS[p.type] && isFinite(+p.x) && isFinite(+p.y);
      }).map(function (p) {
        return { id: String(p.id || uid()), type: p.type, x: +p.x, y: +p.y,
          rot: ((+p.rot || 0) % 360 + 360) % 360, label: String(p.label || ''), value: String(p.value || '') };
      }) : [],
      wires: Array.isArray(net.wires) ? net.wires.filter(function (w) {
        return w && Array.isArray(w.from) && Array.isArray(w.to) && w.from.length === 2 && w.to.length === 2;
      }).map(function (w) {
        return { id: String(w.id || uid()), from: [String(w.from[0]), +w.from[1]], to: [String(w.to[0]), +w.to[1]] };
      }) : []
    };
  }

  function encode(net) {
    var bytes = new TextEncoder().encode(JSON.stringify(normalize(net)));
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
    } catch (e) { return newNet(); }
  }

  var MARKER_RE = /^!\[电路图\]\(circuit:([A-Za-z0-9+/=]+)\)$/;
  function marker(net) { return '![电路图](circuit:' + encode(net) + ')'; }
  function markerNet(line) {
    var m = MARKER_RE.exec(String(line == null ? '' : line).trim());
    return m ? decode(m[1]) : null;
  }

  global.Circuit = {
    version: 1, VB_W: VB_W, VB_H: VB_H,
    PARTS: PARTS, CATS: CATS,
    newNet: newNet, normalize: normalize, render: render,
    addPart: addPart, removePart: removePart, addWire: addWire,
    partById: partById, pinPos: pinPos, wirePath: wirePath, rotate: rotate,
    encode: encode, decode: decode, marker: marker, markerNet: markerNet, uid: uid
  };
})(window);
