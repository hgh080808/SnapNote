/* 简记 SnapNote - 核心逻辑：真实 OCR + IndexedDB + 图像增强 */
'use strict';

const $ = id => document.getElementById(id);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const delay = ms => new Promise(r => setTimeout(r, ms));

/* ============ IndexedDB ============ */
const DB_NAME = 'snapnote_db', DB_VER = 1;
let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = fn => v => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    const ok = done(resolve), fail = done(reject);
    // 某些环境下 open 既不 success 也不 error，会一直挂着；不设超时就是永远转圈
    const timer = setTimeout(() => fail(new Error('打开本地数据库超时（可能是隐私模式或另一个窗口占用）')), 8000);
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VER);
    } catch (e) {
      // 无痕模式、被策略禁用、file:// 直开等情况会在这里直接抛
      fail(new Error('本地数据库不可用（浏览器可能处于无痕/隐私模式，或禁用了本地存储）'));
      return;
    }
    req.onupgradeneeded = e => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains('photos')) d.createObjectStore('photos', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = e => { db = e.target.result; ok(db); };
    req.onerror = e => fail(e.target.error || new Error('打开本地数据库失败'));
    // 旧窗口占着数据库时 open 会一直挂着不返回，必须显式报出来，否则前端只会看到
    // "Cannot read properties of null (reading 'transaction')" 这种看不懂的错误
    req.onblocked = () => fail(new Error('本地数据库被另一个窗口占用，请关闭其它标签页后重试'));
  });
}
// 统一兜底：所有读写都先确保连接可用，避免 db 为 null 时抛 transaction 错误
let dbOpening = null;
function ensureDB() {
  if (db && db.objectStoreNames) return Promise.resolve(db);
  if (!dbOpening) {
    dbOpening = openDB().catch(e => { dbOpening = null; throw e; });
  }
  return dbOpening;
}
function dbPut(store, obj) {
  return ensureDB().then(() => new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(obj);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  }));
}
function dbGetAll(store) {
  return ensureDB().then(() => new Promise((res, rej) => {
    const tx = db.transaction(store, 'readonly');
    const r = tx.objectStore(store).getAll();
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
}
function dbDelete(store, key) {
  return ensureDB().then(() => new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  }));
}
function dbClear(store) {
  return ensureDB().then(() => new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).clear();
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  }));
}
async function saveMeta(key, value) { await dbPut('meta', { key, value }); }
async function getMeta(key) {
  const all = await dbGetAll('meta');
  const found = all.find(m => m.key === key);
  return found ? found.value : null;
}

/* ============ 状态 ============ */
const state = {
  photos: [],          // {id, batchId, blob, dataUrl, enhancedUrl, selected, text, order}
  notes: [],           // {id, batchId, folderId, title, time, pages:[{h,text,img}]}
  batches: [],         // {id, name, time, folderId, noteId, createdAt} 一次导入 = 一个批次（照片的"文件夹"）
  folders: [],         // {id, name, time} 资料库文件夹（笔记的归类）
  activeBatchId: null,
  currentNoteId: null,
  view: 'workbench',   // workbench | library | settings
  step: 1,             // 工作台当前步：1 导入 / 2 转换 / 3 导出
  libFolder: 'all',    // 资料库当前筛选：all | none | 文件夹 id
  libSel: [],          // 资料库勾选的笔记 id
  sidebarMini: false,
  worker: null,
  workerReady: false,
  ppocrReady: false,       // PP-OCR 本地精准引擎（中文专用，默认优先）
  enginePreloading: false, // 是否正在预加载（避免启动和手动预加载撞一起起两个 worker）
  enginePromise: null,
  engineKind: '',          // '' | 'ppocr' | 'tesseract'
  lang: 'chi_sim+eng',
  autoEnhance: true,
  keepOriginal: true,
  highAccuracy: true,      // 多方案融合识别
  mathEnabled: true,       // 数学公式识别（转 LaTeX + KaTeX 渲染）
  cloudEnabled: false,     // 云端高精度 OCR（可选）
  cloudBands: true,        // 长板书切段精读（识别率更高，请求数增加）
  regionPlan: true,        // 先划区定顺序、再逐区识别（更准，但请求数 = 区域数 + 1）
  autoRefine: true,        // 首次识别后自动接着做「补全缺失 → 检查错误」（需云端）
  cancelled: false,
  lastOcrConfidence: 0
};

function toast(msg, ms = 2200) {
  const el = $('toast');
  el.textContent = msg; el.classList.add('show');
  clearTimeout(el._t); el._t = setTimeout(() => el.classList.remove('show'), ms);
}

/* ============ 图像增强（专业预处理，针对板书优化） ============ */
function loadImage(src) {
  return new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    // 直接 rej 会把 Event 对象抛出去，它没有 message，前端只能显示"undefined"
    i.onerror = () => rej(new Error('图片解码失败：格式可能不受支持（如 HEIC）或文件已损坏'));
    i.src = src;
  });
}
// 灰度化
function toGray(ctx, w, h) {
  const d = ctx.getImageData(0, 0, w, h), p = d.data;
  for (let i = 0; i < p.length; i += 4) {
    const g = p[i] * .299 + p[i + 1] * .587 + p[i + 2] * .114;
    p[i] = p[i + 1] = p[i + 2] = g;
  }
  ctx.putImageData(d, 0, 0);
  return d;
}
// Otsu 全局二值化
function otsuThreshold(imgData) {
  const p = imgData.data, hist = new Array(256).fill(0);
  for (let i = 0; i < p.length; i += 4) hist[p[i]]++;
  const total = p.length / 4;
  let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0, wB = 0, max = 0, th = 0;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > max) { max = v; th = t; }
  }
  return th;
}
// 自适应二值化（积分图，处理光照不均/阴影）
// 关键：自动判断"深色背景浅色字"(黑板粉笔字)还是"浅色背景深色字"(纸张)，
// 保证最终总是"黑字白底"。黑板白字必须反相，否则字会消失、只剩边框——这是之前识别差的根本原因。
function adaptiveThreshold(canvas, radius = 20, C = 6) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  const gray = toGray(ctx, w, h);
  const p = gray.data;
  const integral = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) { row += p[(y * w + x) * 4]; integral[y * w + x] = row + (y > 0 ? integral[(y - 1) * w + x] : 0); }
  }
  // 判断极性：文字/笔画总是画面中的少数前景。
  // 分别按"深底浅字"和"浅底深字"统计前景占比，选前景更少(更接近真实文字量)的那种。
  // 这样即使黑板只占照片一部分也能正确判断。
  let normalFG = 0, invertFG = 0, samples = 0;
  for (let y = 0; y < h; y += Math.max(1, (h / 50) | 0)) {
    for (let x = 0; x < w; x += Math.max(1, (w / 50) | 0)) {
      const x1 = Math.max(0, x - radius), x2 = Math.min(w - 1, x + radius);
      const y1 = Math.max(0, y - radius), y2 = Math.min(h - 1, y + radius);
      const area = (x2 - x1 + 1) * (y2 - y1 + 1);
      let s = integral[y2 * w + x2];
      if (x1 > 0) s -= integral[y2 * w + x1 - 1];
      if (y1 > 0) s -= integral[y1 * w + x2];
      if (x1 > 0 && y1 > 0) s += integral[(y1 - 1) * w + x1 - 1];
      const mean = s / area, g = p[(y * w + x) * 4];
      if (g < mean - C) normalFG++;      // 浅底深字：暗的是笔画
      if (g > mean + C) invertFG++;      // 深底浅字：亮的是笔画
      samples++;
    }
  }
  // 哪种极性产生的前景更少，就更可能是"文字少、背景多"的正确解释
  const invert = invertFG < normalFG;
  const out = new Uint8ClampedArray(p.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const x1 = Math.max(0, x - radius), x2 = Math.min(w - 1, x + radius);
    const y1 = Math.max(0, y - radius), y2 = Math.min(h - 1, y + radius);
    const area = (x2 - x1 + 1) * (y2 - y1 + 1);
    let s = integral[y2 * w + x2];
    if (x1 > 0) s -= integral[y2 * w + x1 - 1];
    if (y1 > 0) s -= integral[y1 * w + x2];
    if (x1 > 0 && y1 > 0) s += integral[(y1 - 1) * w + x1 - 1];
    const mean = s / area;
    const idx = (y * w + x) * 4;
    // 先判定是否为"笔画"：深字浅底取暗离群，浅字深底取亮离群
    const isStroke = invert ? (p[idx] > mean + C) : (p[idx] < mean - C);
    const v = isStroke ? 0 : 255; // 笔画黑，背景白
    out[idx] = out[idx + 1] = out[idx + 2] = v; out[idx + 3] = 255;
  }
  ctx.putImageData(new ImageData(out, w, h), 0, 0);
  return canvas;
}
// 检测并校正倾斜（手机拍黑板的高频问题：斜拍会让识别率暴跌）
// 说明：老实现只找"比周围暗的笔画左缘"，这是"深字浅底"的假设。
// 黑板粉笔字是浅字深底，一个特征点都取不到，于是永远返回 0° —— 倾斜校正实际上从未生效。
// 现在改用"行能量投影"：
//   1) 取垂直梯度 |Δy| 作为能量图（笔画上下缘，不分浅字深底还是深字浅底，对极性不敏感）；
//   2) 按角度对能量图做水平错切（shear），把整行能量累加成一条剖面；
//   3) 文字行水平时剖面最尖锐（方差最大）。用全图能量而不是稀疏点，抗噪且稳。
function deskew(source) {
  deskew.lastAngle = 0;
  try {
    const sw = Math.min(560, source.width);          // 只在小图上测角度，快且不影响精度
    const scale = sw / source.width;
    const sc = document.createElement('canvas');
    sc.width = sw; sc.height = Math.max(1, Math.round(source.height * scale));
    const sx = sc.getContext('2d', { willReadFrequently: true });
    sx.imageSmoothingQuality = 'high';
    sx.drawImage(source, 0, 0, sc.width, sc.height);
    const w = sc.width, h = sc.height;
    if (h < 40 || w < 40) return source;
    const data = sx.getImageData(0, 0, w, h).data;
    const Y = new Float32Array(w * h);
    for (let i = 0, k = 0; i < data.length; i += 4, k++) {
      Y[k] = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
    }
    // 行能量图：上下相邻像素的亮度差
    const E = new Float32Array(w * h);
    let total = 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 0; x < w; x++) {
        const k = y * w + x;
        const g = Math.abs(Y[k + w] - Y[k - w]);
        E[k] = g; total += g;
      }
    }
    if (total < w * h * 0.5) return source;          // 几乎没有内容，不校正
    const cx = w / 2, maxShift = Math.ceil(w / 2 * Math.tan(10 * Math.PI / 180)) + 2;
    const prof = new Float32Array(h + maxShift * 2);
    deskew.debug = { curve: [] };
    let best = 0, bestScore = -1;
    for (let deg = -8; deg <= 8.0001; deg += 0.25) {
      const tan = Math.tan(deg * Math.PI / 180);
      prof.fill(0);
      for (let x = 0; x < w; x++) {
        const sh = Math.round((x - cx) * tan) + maxShift;
        for (let y = 1; y < h - 1; y++) prof[y + sh] += E[y * w + x];
      }
      // 归一化方差：剖面越尖，说明文字行越对齐
      let s = 0, s2 = 0;
      const n = prof.length;
      for (let i = 0; i < n; i++) { const v = prof[i]; s += v; s2 += v * v; }
      const score = (s2 / n) - (s / n) * (s / n);
      deskew.debug.curve.push([+deg.toFixed(2), score]);
      if (score > bestScore) { bestScore = score; best = deg; }
    }
    deskew.lastAngle = best;
    if (Math.abs(best) < 0.4) return source;
    // 用精确的外接尺寸，别用粗估的 pad——白边越多，送模型的无用像素越多
    const rad = Math.abs(best) * Math.PI / 180;
    const cos = Math.cos(rad), sin = Math.sin(rad);
    const W = source.width, H = source.height;
    const out = document.createElement('canvas');
    out.width = Math.ceil(W * cos + H * sin) + 8;
    out.height = Math.ceil(W * sin + H * cos) + 8;
    const ctx = out.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, out.width, out.height);
    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate(best * Math.PI / 180);
    ctx.drawImage(source, -W / 2, -H / 2);
    return out;
  } catch (e) { return source; }
}
// 生成多种预处理版本（供融合识别）
function makeVariants(img) {
  const variants = [];
  // 版本1：灰度+对比度（不二值化，交给 Tesseract 自己处理——对白字黑板最稳）
  const c1 = document.createElement('canvas');
  c1.width = img.width; c1.height = img.height;
  const x1 = c1.getContext('2d');
  x1.filter = 'grayscale(1) contrast(1.6)'; x1.drawImage(img, 0, 0);
  variants.push({ name: '对比度', canvas: c1 });
  // 版本2：自适应二值化（已自动判断极性，输出黑字白底）
  const c2 = document.createElement('canvas');
  c2.width = img.width; c2.height = img.height;
  c2.getContext('2d').drawImage(img, 0, 0);
  adaptiveThreshold(c2);
  variants.push({ name: '自适应', canvas: c2 });
  // 版本3：放大2x + 灰度对比（小字/模糊图，不二值化）
  const c3 = document.createElement('canvas');
  c3.width = img.width * 2; c3.height = img.height * 2;
  const x3 = c3.getContext('2d');
  x3.filter = 'grayscale(1) contrast(1.5)'; x3.drawImage(img, 0, 0, c3.width, c3.height);
  variants.push({ name: '放大灰度', canvas: c3 });
  return variants;
}
// 供显示的增强图：灰度对比增强（保留粉笔字笔画，不做二值化）
// 之前用二值化会把浅色粉笔字当成背景抹掉、只剩边框——这是显示图笔画断裂的原因。
async function enhanceImage(dataUrl) {
  try {
    const img = await loadImage(dataUrl);
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const ctx = c.getContext('2d');
    ctx.filter = 'grayscale(1) contrast(1.5) brightness(1.05)';
    ctx.drawImage(img, 0, 0);
    return c.toDataURL('image/jpeg', 0.92);
  } catch (e) { return dataUrl; }
}
function fileToDataUrl(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = e => res(e.target.result);
    // 同上：onerror 直接当 reject 会抛出无 message 的 Event
    r.onerror = () => rej(new Error('读取文件失败' + (file && file.name ? '：' + file.name : '')));
    r.readAsDataURL(file);
  });
}
function compressDataUrl(dataUrl, maxW = 2600) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      // 板书识别依赖笔画细节：保持高分辨率 + 高质量，不再压到 1400px
      const s = Math.min(1, maxW / img.width);
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      const ctx = c.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL('image/jpeg', 0.94));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

/* ============ 送云端的图像准备（决定云端识别精度的关键） ============ */
// 三个精度杀手：
//   1) 斜拍 —— 笔画整体错位，模型读竖笔和横笔都会误判；
//   2) 大片无用背景 —— 板书只占画面一角，缩进 1600px 后每字只剩几像素；
//   3) 整图缩小 —— 粉笔笔画本来就细，一压缩就糊成一团。
// 处理顺序：倾斜校正 → 缩放到 ≤2400 长边 → 裁掉背景 → 长板书切成横向条带（整行不被切断）。
// 注意：这里绝不做二值化。之前的极性 bug 证明二值化会把浅色粉笔字抹掉。
const CLOUD_SIDE_MAX = 2400;
const CLOUD_BAND_MAX_H = 1000;
const CLOUD_BAND_OVERLAP = 0.12;

// 裁掉四周的无用边带（墙面、桌面、地板）。
// 判据：从每条边往里剥，只要"最外侧一行/列颜色很均匀，且与内侧 6% 处的颜色明显不同"，就说明
// 这一条是环境而不是板书，剥掉；一旦颜色不再变化或边缘本身就不均匀，立刻停。
// 这样对三种情况都成立：黑板占一半（剥掉墙面/桌面）、板书撑满画面（第一行就和内侧一样，不裁）、
// 纸张拍在桌上（剥掉桌面）。剥不动就原样返回，宁可不裁也不切坏板书。
function cropToContent(canvas) {
  const tw = Math.max(64, Math.min(420, canvas.width));
  const s = tw / canvas.width;
  const th = Math.max(1, Math.round(canvas.height * s));
  const c = document.createElement('canvas');
  c.width = tw; c.height = th;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0, tw, th);
  const d = ctx.getImageData(0, 0, tw, th).data;
  const Y = new Float32Array(tw * th);
  for (let i = 0, k = 0; i < d.length; i += 4, k++) Y[k] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;

  // 每行、每列的均值与平均偏差（偏差小 = 这一条颜色均匀）
  const rowMean = new Float32Array(th), rowDev = new Float32Array(th);
  for (let y = 0; y < th; y++) {
    let sum = 0;
    for (let x = 0; x < tw; x++) sum += Y[y * tw + x];
    const m = sum / tw;
    let dev = 0;
    for (let x = 0; x < tw; x++) dev += Math.abs(Y[y * tw + x] - m);
    rowMean[y] = m; rowDev[y] = dev / tw;
  }
  const colMean = new Float32Array(tw), colDev = new Float32Array(tw);
  for (let x = 0; x < tw; x++) {
    let sum = 0;
    for (let y = 0; y < th; y++) sum += Y[y * tw + x];
    const m = sum / th;
    let dev = 0;
    for (let y = 0; y < th; y++) dev += Math.abs(Y[y * tw + x] - m);
    colMean[x] = m; colDev[x] = dev / th;
  }

  const UNIFORM = 11;   // 平均偏差小于此值算"颜色均匀"
  const DIFF = 20;      // 与内侧色差大于此值算"这是环境不是板书"
  // 多点探测：只看 6% 一处会被"很厚的墙面"骗过去（取样点还在墙里，看不出色差），所以往里探到 40%
  const PROBES = [0.06, 0.12, 0.20, 0.30, 0.40];

  function trimFrom(len, mean, dev) {
    // dir=1 从头部剥，dir=-1 从尾部剥
    return function (dir) {
      const step = Math.max(1, Math.round(len * 0.004));
      let cut = 0;
      const limit = Math.floor(len * 0.42);
      while (cut + step * 2 < limit) {
        const idx = dir > 0 ? cut : len - 1 - cut;
        if (dev[idx] > UNIFORM) break;                     // 这一条本身就不均匀，停
        let differs = false;
        for (const p of PROBES) {
          const r = Math.round(len * p);
          const refIdx = dir > 0 ? Math.min(len - 1, idx + r) : Math.max(0, idx - r);
          if (Math.abs(mean[idx] - mean[refIdx]) > DIFF) { differs = true; break; }
        }
        if (!differs) break;                               // 深处颜色都一样了，说明已经在板书上
        cut += step;
      }
      return cut;
    };
  }
  const top = trimFrom(th, rowMean, rowDev)(1);
  const bottom = trimFrom(th, rowMean, rowDev)(-1);
  const left = trimFrom(tw, colMean, colDev)(1);
  const right = trimFrom(tw, colMean, colDev)(-1);

  let x0 = Math.round(left / s), x1 = Math.round((tw - right) / s);
  let y0 = Math.round(top / s), y1 = Math.round((th - bottom) / s);
  const w = x1 - x0, h = y1 - y0;
  // 裁得比 6% 少就没意义；裁得太狠（不足 35%）说明判据可能出错，放弃裁剪
  if (w <= 0 || h <= 0) return canvas;
  if (w * h > canvas.width * canvas.height * 0.94) return canvas;
  if (w < canvas.width * 0.35 || h < canvas.height * 0.35) return canvas;
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  out.getContext('2d').drawImage(canvas, x0, y0, w, h, 0, 0, w, h);
  return out;
}

// 切成横向条带：只横切、不竖切，保证一整行字不会被切断；
// 相邻条带留 12% 重叠，接缝处由 mergeBands 去重。
function splitBands(canvas) {
  const w = canvas.width, h = canvas.height;
  if (h <= CLOUD_BAND_MAX_H * 1.2) return [canvas];
  const n = Math.min(4, Math.max(2, Math.ceil(h / CLOUD_BAND_MAX_H)));
  const overlap = Math.round(h * CLOUD_BAND_OVERLAP);
  const bandH = Math.ceil((h + overlap * (n - 1)) / n);
  const bands = [];
  for (let i = 0; i < n; i++) {
    let y = Math.round(i * (bandH - overlap));
    if (y + bandH > h) y = Math.max(0, h - bandH);
    const bh = Math.min(bandH, h - y);
    const c = document.createElement('canvas');
    c.width = w; c.height = bh;
    c.getContext('2d').drawImage(canvas, 0, y, w, bh, 0, 0, w, bh);
    bands.push(c);
  }
  return bands;
}

// 对外：把一张板书原图变成 1~4 张「最适合模型看」的图
// 顺序：裁掉环境 → 倾斜校正 → 缩放到 2400 → 切条带。
// 先裁再缩放，像素预算全给板书；反过来做等于把预算浪费在墙面上。
// 云端前的统一预处理：裁掉环境 → 纠斜。返回 canvas（未缩放），
// 分区识别要在这张图上裁剪，整页/切段识别要再缩放，所以留 canvas 不直接给 dataUrl。
async function prepCanvas(src) {
  const img = await loadImage(src);
  const base = document.createElement('canvas');
  base.width = img.width; base.height = img.height;
  base.getContext('2d').drawImage(img, 0, 0);
  let work = base;
  // 1. 裁掉墙面/桌面等环境边带（在未校正的原图上做，边缘干净、没有白边干扰）
  try { work = cropToContent(base); } catch (e) { work = base; }
  // 2. 倾斜校正（斜拍会让笔画整体错位，识别率明显下降）
  try { work = deskew(work); } catch (e) { /* 保持原样 */ }
  return work;
}

async function prepareCloudImages(dataUrl) {
  const work = await prepCanvas(dataUrl);
  // 3. 缩放到 ≤2400 长边（不做任何二值化，绝不破坏笔画）
  const s = Math.min(1, CLOUD_SIDE_MAX / Math.max(work.width, work.height));
  const scaled = document.createElement('canvas');
  scaled.width = Math.round(work.width * s);
  scaled.height = Math.round(work.height * s);
  const sx = scaled.getContext('2d');
  sx.imageSmoothingEnabled = true; sx.imageSmoothingQuality = 'high';
  sx.drawImage(work, 0, 0, scaled.width, scaled.height);
  // 4. 长板书切条带
  const bands = splitBands(scaled);
  return {
    bands: bands.map(c => c.toDataURL('image/jpeg', 0.92)),
    width: scaled.width,
    height: scaled.height,
    count: bands.length
  };
}

/* ============ 分区识别：先划区定顺序，再逐区识别 ============ */
// 一次请求让 AI 判断"有哪几块内容、按什么顺序读"，然后每块单独裁剪放大后识别。
// 相比整页一把梭，收益来自三处：多栏不会串行、单块的分辨率被放大、单次输出更短
// 所以不会被 max_tokens 截断。代价是请求数变成"区域数 + 1"。
// 规划失败（模型没给 JSON / 框不合理）时返回 null，由调用方退回整页识别；
// 部分区域识别失败时不整体作废，保住已成功的部分。
async function recognizeViaRegions(src, opts) {
  opts = opts || {};
  const note = m => { if (opts.onNote) opts.onNote(m); };
  let work;
  try { work = await prepCanvas(src); } catch (e) { return null; }
  // 规划阶段用中等分辨率：模型只需要看版面结构和网格，不需要看清笔画
  const pl = await Layout.plan(work, { onStep: note });
  if (!pl || !pl.regions || pl.regions.length < 2) {
    console.warn('[分区识别] 规划不足两个区域，退回整页识别', pl && pl.regions && pl.regions.length);
    return null;
  }
  const n = pl.regions.length;
  note(`识别中（共 ${n} 个区域）…`);
  const parts = [];
  let lastErr = null;
  for (let i = 0; i < n; i++) {
    if (state.cancelled) throw new Error('cancelled');
    note(`识别第 ${i + 1}/${n} 区…`);
    const r = pl.regions[i];
    let part = '', figData = null;
    try {
      const cv = Layout.crop(work, r, 1600);
      if (r.type === 'figure') {
        // 图形区：直接把裁剪出来的原图收进笔记。LaTeX 画不了电路图 / 逻辑门 / 波形，
        // 与其让模型编一段失真描述，不如把照片里那一块原样放进去。质量压到 0.78，
        // 一张图几十 KB，不会把 IndexedDB 里的笔记撑爆。
        figData = cv.toDataURL('image/jpeg', 0.78);
      }
      part = await CloudOCR.recognizeRegion(cv.toDataURL('image/jpeg', 0.94), {
        i: i + 1, n, type: r.type
      });
    } catch (e) {
      lastErr = e;
      console.warn('[分区识别] 第 ' + (i + 1) + ' 区失败', e);
    }
    // 模型习惯把图形区写成「[电路图]」占位；图片本身已经进笔记，别再重复一行占位文字
    const txt = String(part || '').replace(/^\s*\[(?:电路图|波形图|逻辑图|插图|图|figure|diagram)\]\s*$/i, '').trim();
    if (txt) parts.push(txt);
    if (figData) parts.push(imgMarker('电路图', figData));
  }
  if (!parts.length) {
    if (lastErr) throw lastErr;
    return null;
  }
  // 至少一半区域成功才算可用，否则整页重读更稳
  if (parts.length < Math.ceil(n / 2)) {
    console.warn('[分区识别] 成功 ' + parts.length + '/' + n + ' 区，改用整页识别');
    return null;
  }
  const text = parts.join('\n');
  // 规划来源记在文本对象上，方便自检/排查
  state.lastRegionPlan = { source: pl.source, count: n, ok: parts.length };
  return text;
}


/* ============ OCR 引擎（真实识别） ============ */
// 相对路径在 blob worker 里解析不出来：tesseract.js 5 默认把 workerPath 塞进
// `importScripts("...")` 的 blob 里执行，而 blob 的 base URL 是 blob:app://local/xxx，
// app: 这种自定义 scheme 没有层级路径，相对路径直接判为 invalid。
// 桌面版（app://）就是这么报 "The URL 'vendor/tesseract/worker.min.js' is invalid" 的。
// 所以这里一律转成绝对地址，并把 workerBlobURL 关掉，让 worker 的 base URL 是真实脚本地址。
function absUrl(p) {
  try { return new URL(p, document.baseURI).href; } catch (e) { return p; }
}
async function initWorker(force = false) {
  if (state.workerReady && state.worker && !force) return state.worker;
  setEngineStatus('loading', '引擎加载中…');
  try {
    if (state.worker) { await state.worker.terminate().catch(() => {}); state.worker = null; }
    const T = window.Tesseract;
    if (!T) throw new Error('OCR 引擎脚本未加载');
    const base = {
      workerPath: absUrl('vendor/tesseract/worker.min.js'),
      corePath: absUrl('vendor/tesseract/tesseract-core-lstm.wasm.js'),
      langPath: absUrl('assets/tessdata'),
      cacheMethod: 'none',
      gzip: false,
      logger: m => {
        if (m.status === 'recognizing text') {
          updateProgress(Math.round(m.progress * 100), '正在识别文字…');
        }
      }
    };
    // 第一条：worker 直接由 app:// 脚本创建（base URL 正确，内部相对引用也能解析）。
    // 第二条：退回 tesseract 默认的 blob 包装，此时 importScripts 收到的是绝对地址，同样能用。
    const variants = [
      Object.assign({}, base, { workerBlobURL: false }),
      base
    ];
    let worker = null, lastErr = null;
    for (const opt of variants) {
      try { worker = await T.createWorker(state.lang, 1, opt); break; }
      catch (e) { lastErr = e; }
    }
    if (!worker) throw lastErr || new Error('OCR 引擎启动失败');
    // PSM 6：假设为统一文本块，对板书/笔记排版识别更准
    await worker.setParameters({ tessedit_pageseg_mode: 6 });
    state.worker = worker;
    state.workerReady = true;
    setEngineStatus('ready', '引擎已就绪（高精度模式）');
    return worker;
  } catch (e) {
    console.error('OCR init failed', e);
    const m = describeError(e);
    // importScripts/Worker 类失败基本都是路径或协议问题，直接把地址打出来，别让用户猜
    const hint = /importScripts|Worker|invalid|wasm|traineddata|404|Failed to fetch/i.test(m)
      ? '（引擎地址：' + absUrl('vendor/tesseract/worker.min.js') + '）' : '';
    setEngineStatus('', '引擎加载失败：' + m + hint);
    throw e;
  }
}
function setEngineStatus(cls, text) {
  const el = $('engineStatus');
  if (!el) return;
  el.className = 'engine-status ' + cls;
  el.innerHTML = '<i></i>' + text;
}
function engineName(kind) {
  return kind === 'ppocr' ? 'PP-OCR 离线精准' : kind === 'tesseract' ? 'Tesseract 兜底' : '';
}
// 转换页顶部那颗小灯：引擎在后台加载时用户能看见，不用去设置里猜
function updateEngineChip(cls, text) {
  const el = $('engineChip');
  if (!el) return;
  el.className = 'engine-chip' + (cls ? ' ' + cls : '');
  const t = el.querySelector('span');
  if (t) t.textContent = text || '引擎未加载';
  el.title = text || '';
}
/* 启动即预热本地引擎。之前只有点「开始转换」才加载，
 * 用户第一次转换要干等 30MB 模型，设置页那句「首次使用会自动加载」其实没兑现。 */
async function preloadLocalEngine(opts) {
  const o = opts || {};
  if (state.ppocrReady || state.workerReady) {
    const kind = state.ppocrReady ? 'ppocr' : 'tesseract';
    state.engineKind = kind;
    updateEngineChip('ready', '引擎已就绪 · ' + engineName(kind));
    setEngineStatus('ready', '引擎已就绪（' + engineName(kind) + '）');
    if (o.toast) toast('引擎已就绪，可离线识别');
    return kind;
  }
  if (state.enginePreloading && state.enginePromise) return state.enginePromise;
  state.enginePreloading = true;
  updateEngineChip('loading', '正在加载 OCR 引擎…');
  setEngineStatus('loading', '引擎加载中…');
  state.enginePromise = (async () => {
    try {
      const kind = await initLocalEngine(msg => {
        const t = (typeof msg === 'string' && msg.trim()) ? msg.trim() : '正在加载 OCR 引擎…';
        updateEngineChip('loading', t);
        setEngineStatus('loading', t);
      });
      state.engineKind = kind;
      updateEngineChip('ready', '引擎已就绪 · ' + engineName(kind));
      setEngineStatus('ready', '引擎已就绪（' + engineName(kind) + '）');
      if (o.toast) toast('引擎已就绪，可离线识别');
      return kind;
    } catch (e) {
      updateEngineChip('err', '引擎未就绪 · 转换时会重试');
      setEngineStatus('', '引擎加载失败：' + describeError(e));
      if (o.toast) toast('引擎加载失败：' + describeError(e), 5000);
      return '';
    } finally {
      state.enginePreloading = false;
    }
  })();
  return state.enginePromise;
}

/* 本地引擎总入口：PP-OCR 优先，Tesseract 兜底。
 * Tesseract 的中文是"切字 + 通用 LSTM"，板书/手写基本读不动；
 * PP-OCR 是中文专用的文本检测 + CRNN 序列识别，实测同一张退化样本：
 * Tesseract 输出"Ff 在 , [a,b] 一 述 绅 , 人 f d = F(b)"，PP-OCR 输出"若f在[a,b]上连续，则∫f(x)dx=F()"。
 * 两个都离线，都不联网，只是 PP-OCR 模型大 20MB。 */
function initLocalEngine(onStep) {
  if (state.ppocrReady) return Promise.resolve('ppocr');
  // 启动预热和用户点「开始转换」可能几乎同时发生：共用同一个加载过程，
  // 否则两个 PPOCR.init 会抢同一份 wasm，轻则慢一倍，重则 one of the backends fails。
  if (state.engineBoot) return state.engineBoot;
  state.engineBoot = (async () => {
    if (typeof window.PPOCR === 'undefined') { await initWorker(); return 'tesseract'; }
    setEngineStatus('loading', '加载本地精准引擎…');
    try {
      await window.PPOCR.init(onStep);
      state.ppocrReady = true;
      setEngineStatus('ready', '引擎已就绪（PP-OCR 离线精准模式）');
      return 'ppocr';
    } catch (e) {
      console.warn('PP-OCR 初始化失败，回退 Tesseract', e);
      await initWorker();
      return 'tesseract';
    }
  })();
  return state.engineBoot.finally(() => { state.engineBoot = null; });
}
// 用 PP-OCR 识别一张图；返回 null 表示不可用（交给 Tesseract）
async function recognizePPOCR(dataUrl, onNote) {
  if (typeof window.PPOCR === 'undefined') return null;
  const img = await loadImage(dataUrl).catch(() => null);
  if (!img) return null;
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  c.getContext('2d').drawImage(img, 0, 0);
  // 先裁掉环境：板书只占画面一半时，检测网络要把一半像素浪费在桌面/墙面上，
  // 字等于被缩小一半再识别。实测"本子占画面 55%"的照片，裁完错误率 6.4%→2.1%，还快 30%。
  let cropped = c;
  try {
    const cc = cropToContent(c);
    // 裁过头就宁可别裁（面积低于 30%、或尺寸过小都视为不可信）
    if (cc && cc.width * cc.height > c.width * c.height * 0.3 &&
        cc.width > 240 && cc.height > 160) {
      cropped = cc;
    }
  } catch (e) { cropped = c; }
  let base = cropped;
  try { base = deskew(cropped); } catch (e) { base = cropped; }
  state.ppocrReady = true;
  const r = await window.PPOCR.recognize(base, {
    onProgress: (i, n) => { if (onNote && n > 3 && i % 3 === 0) onNote(`已识别 ${i}/${n} 行`); }
  });
  const text = cleanOcrText(r.text || '');
  if (!text) return null;
  state.lastOcrConfidence = r.conf || 0;
  return text;
}
// 清理 OCR 文本
function cleanOcrText(text) {
  text = (text || '').trim();
  // 去掉汉字间多余空格
  text = text.split('\n').map(line => {
    let prev;
    do {
      prev = line;
      line = line.replace(/([一-龥，。、：；（）])[ \t]+(?=[一-龥，。、：；（）])/g, '$1');
    } while (line !== prev);
    return line.replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
  }).join('\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  // 常见 OCR 混淆纠正（板书/数学场景）
  const fixes = [
    [/函\s*数/g, '函数'], [/极\s*限/g, '极限'], [/定\s*义/g, '定义'],
    [/连\s*续/g, '连续'], [/收\s*敛/g, '收敛'], [/矩\s*阵/g, '矩阵'],
    [/向\s*量/g, '向量'], [/线\s*性/g, '线性'], [/空\s*间/g, '空间'],
    [/等\s*式/g, '等式'], [/方\s*程/g, '方程'], [/微\s*分/g, '微分'],
    [/积\s*分/g, '积分'], [/概\s*率/g, '概率'], [/统\s*计/g, '统计']
  ];
  fixes.forEach(([re, to]) => { text = text.replace(re, to); });
  return text.trim();
}

/* ============ 数学公式识别（本地规则引擎 → LaTeX） ============ */
// 判断一行是否像数学公式
function isMathLine(line) {
  const s = (line || '').trim();
  if (!s || s.length > 140) return false;
  // 云端视觉模型输出的 $...$ / $$...$$ 包裹公式
  if (/^\$\$[\s\S]+\$\$$/.test(s) || /^\$[^$]+\$$/.test(s)) return true;
  // 已含 LaTeX 命令
  if (/\\[a-zA-Z]{2,}/.test(s)) return true;
  // 明确的数学符号
  if (/[=≠≤≥≈≡∫∑∏√∞∂∇∈∉⊂⊃⊆⊇∀∃∴∵→↔±×÷∝]/.test(s)) return true;
  // Tesseract 中文模型常把数学符号误认成这些汉字（出现≥2次且含字母/数字）
  if ((s.match(/[二丨八十]/g) || []).length >= 2 && /[a-zA-Z0-9]/.test(s)) return true;
  // 希腊字母
  if (/[αβγδεζηθικλμνξοπρστυφχψωΓΔΘΛΞΠΣΦΨΩ]/.test(s)) return true;
  // Unicode 上下标
  if (/[⁰¹²³⁴⁵⁶⁷⁸⁹₀₁₂₃₄₅₆₇₈₉]/.test(s)) return true;
  // 数学函数名
  if (/\b(sin|cos|tan|cot|sec|csc|log|ln|lg|lim|exp|max|min|sup|inf)\s*\(/.test(s)) return true;
  if (/\b[fgh]\s*\([^)]*\)\s*[=+\-]/.test(s)) return true;
  // 无汉字的赋值式 / 代数式
  if (!/[一-龥]/.test(s)) {
    if (/^[a-zA-Z]\w*\s*=[^=]/.test(s)) return true;
    if (/\d/.test(s) && /[+\-*/^]/.test(s)) return true;
  }
  return false;
}

// 纠正 Tesseract 对数学符号的常见误识别
function normalizeMathSymbols(s) {
  const full = { '＋':'+', '－':'-', '＝':'=', '（':'(', '）':')', '［':'[', '］':']', '＊':'*', '／':'/', '＾':'^' };
  s = s.replace(/[＋－＝（）［］＊／＾]/g, c => full[c] || c);
  // 中文 OCR 模型把数学符号误认成汉字（仅在公式行内安全替换）
  s = s.replace(/二/g, '=').replace(/十/g, '+').replace(/[八丨]/g, '^');
  s = s.replace(/->/g, '→').replace(/[－—–]/g, '-');
  s = s.replace(/\s*([=+\-^])\s*/g, '$1');                // 符号两侧去空格
  s = s.replace(/\bV\s*(?=[\d(a-zA-Z√])/g, '√');       // Vx → √x
  s = s.replace(/\bv\s*(?=\()/g, '√');                   // v(x) → √(x)
  s = s.replace(/(\d)8(?=\s*[,，。）)]|$)/g, '$1∞');      // 数字后 8 → ∞
  s = s.replace(/\b0(?=\s*度)/g, 'θ');
  s = s.replace(/\bE\s+(?=[a-zA-Z])/g, '∈ ');
  s = s.replace(/<=\s*/g, '≤ ').replace(/>=\s*/g, '≥ ').replace(/!=\s*/g, '≠ ');
  s = s.replace(/\bPi\b/g, 'π').replace(/\bpi\b/g, 'π');
  return s;
}

/* ---------- 公式块规整：把"一整坨对齐环境"摊平成"一行一公式" ---------- */
// 视觉模型很爱把多行推导输出成
//   $$\begin{aligned} \int_a^b u\,dv &= uv|_a^b - \int_a^b v\,du \\ &= \ldots \end{aligned}$$
// 这种写法有两个硬伤：
//   1) & 和 \\ 只在 aligned 等环境内部合法。按行渲染时每行都会撞上 & 或 \\，
//      KaTeX 直接报错，页面上就是整片红字（实测一整块板书 7 行全红）。
//   2) 它把"一行一公式"的结构藏进了一个字符串里，点击编辑、复制、导出全都对不上行。
// 所以统一摊平：一个公式一行，渲染 / 编辑 / 导出只认这种形态。
function tidyLatex(s) {
  return String(s == null ? '' : s)
    .replace(/\\q?quad/g, ' ')
    .replace(/\\(?:nonumber|notag|displaylimits)\b/g, '')
    .replace(/\\label\{[^{}]*\}/g, '')
    .replace(/\\(?:displaystyle|textstyle|scriptstyle)\b/g, '')
    .replace(/\\(?:mathbf|textbf|boldsymbol)\{d\}/g, '\\mathrm{d}')
    .replace(/\\mathrm\s*d\s*x/g, '\\mathrm{d}x')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}
// 去掉外层对齐环境；cases/matrix 这类"内部本来就要用 & 和 \\"的环境保留
function stripAlignEnv(s) {
  return String(s || '')
    .replace(/\\begin\{(?:aligned|align\*?|gathered|gather\*?|split|eqnarray\*?|alignedat\*?)\}/g, '')
    .replace(/\\end\{(?:aligned|align\*?|gathered|gather\*?|split|eqnarray\*?|alignedat\*?)\}/g, '');
}
const INNER_ENV_RE = /\\begin\{(?:cases|matrix|pmatrix|bmatrix|vmatrix|Vmatrix|array|smallmatrix|subarray)\}/;
// 一段公式内容 → 若干行 LaTeX
function flattenMath(content) {
  const raw = String(content || '');
  const hasInner = INNER_ENV_RE.test(raw);
  const hasOuter = /\\begin\{(?:aligned|align\*?|gathered|gather\*?|split|eqnarray\*?|alignedat\*?)\}/.test(raw);
  // cases/matrix 里本来就要用 & 和 \\：外层还套着 aligned 时整块交给 KaTeX 渲染，
  // 硬拆会把 cases 的两列/多行拆散，那才是真的把公式改坏。
  if (hasInner) return [tidyLatex(hasOuter ? raw : raw.replace(/\s*\n\s*/g, ' '))].filter(r => r.trim());
  let s = stripAlignEnv(raw);
  const rows = s.split(/\\\\/).map(r => r.replace(/^\s*\[[^\]]*\]\s*/, ''));  // \\[2pt] 的间距参数
  return rows
    .map(r => tidyLatex(String(r).replace(/&/g, ' ')))
    .filter(r => r.replace(/[\s{}]/g, '').length > 0);
}
// 削掉不成对的 $ / $$ 定界符。
// 模型补全和"改为"经常只写右半边：`= u v \vert_a^b - \int_a^b v\,\mathrm{d}u$$`。
// 这半截定界符会让整行既匹配不上公式块、又解析不了，最后把 LaTeX 源码漏到正文里。
// 规则：两端都成对的（$$…$$ / $…$）原样返回；不成对的把两头的 $ 削掉，
// 削完中间还剩 $ 说明这串定界符本来就是烂的，一并清掉，只留公式内容。
function trimMathDelims(s) {
  let t = String(s == null ? '' : s).trim();
  if (!t) return t;
  if (/^\$\$[\s\S]*\$\$$/.test(t) || /^\$[^$]*\$$/.test(t)) return t;
  let prev;
  do {
    prev = t;
    t = t.replace(/^\${1,2}/, '').replace(/\${1,2}$/, '').trim();
  } while (t !== prev);
  if (/(?<!\\)\$/.test(t)) t = t.replace(/(?<!\\)\$/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
  return t;
}
// 把笔记文本切成块：{t:'math', from, to, rows:[latex]} / {t:'text', from, to, text}
// from/to 是原始行号区间，编辑时按区间替换，行号永远对得上。
function mathBlocks(text) {
  const lines = String(text == null ? '' : text).split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const s = lines[i].trim();
    let content = null, to = i;
    if (s.indexOf('$$') === 0) {
      const rest = s.slice(2);
      const sameLine = rest.lastIndexOf('$$');
      if (sameLine >= 0) {
        content = rest.slice(0, sameLine);
      } else {
        const buf = rest ? [rest] : [];
        for (let j = i + 1; j < lines.length; j++) {
          const k = lines[j].indexOf('$$');
          if (k >= 0) { buf.push(lines[j].slice(0, k)); to = j; content = buf.join('\n'); break; }
          buf.push(lines[j]);
        }
      }
    } else if (s.indexOf('\\[') === 0) {
      const rest = s.slice(2);
      const sameLine = rest.lastIndexOf('\\]');
      if (sameLine >= 0) {
        content = rest.slice(0, sameLine);
      } else {
        const buf = [rest];
        for (let j = i + 1; j < lines.length; j++) {
          const k = lines[j].indexOf('\\]');
          if (k >= 0) { buf.push(lines[j].slice(0, k)); to = j; content = buf.join('\n'); break; }
          buf.push(lines[j]);
        }
      }
    }
    if (content != null) {
      const rows = flattenMath(content);
      if (rows.length) { out.push({ t: 'math', from: i, to: to, rows: rows }); i = to + 1; continue; }
    }
    // 半截定界符：开头那层 $$ 被写丢了，只剩 `= uv|_a^b - ∫v\,du$$` 这种尾巴。
    // 不认成公式的话，正文里就直接露出 LaTeX 源码（用户报的就是这个）。
    if (s.indexOf('$$') > 0 && /\$\$\s*$/.test(s) && isMathLine(trimMathDelims(s))) {
      const rows = flattenMath(trimMathDelims(s));
      if (rows.length) { out.push({ t: 'math', from: i, to: i, rows: rows }); i++; continue; }
    }
    out.push({ t: 'text', from: i, to: i, text: lines[i] });
    i++;
  }
  return out;
}
// 保存前调用：把文本整理成"一行一公式"，顺手拆开"文字 + $$公式$$"挤在同一行的情况
function normalizeMathText(text) {
  const out = [];
  mathBlocks(text).forEach(b => {
    if (b.t === 'math') { b.rows.forEach(r => out.push('$$' + r + '$$')); return; }
    const s = String(b.text == null ? '' : b.text);
    const m = s.match(/^(.*?)(\$\$[\s\S]+\$\$)\s*$/);
    if (m && m[1].trim()) {
      out.push(m[1].trim());
      const rows = flattenMath(m[2].slice(2, -2));
      rows.forEach(r => out.push('$$' + r + '$$'));
    } else {
      out.push(s);
    }
  });
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
// 中文句子里夹一段 $公式$ —— 合成一条 LaTeX（文字塞进 \text{}），这样既能渲染又保留可编辑性
function inlineToLatex(line) {
  const parts = String(line || '').split(/(\$[^$\n]+\$)/g).filter(p => p !== '');
  let tex = '', mathN = 0, textLen = 0;
  for (const p of parts) {
    if (/^\$[^$]+\$$/.test(p)) { tex += ' ' + p.slice(1, -1) + ' '; mathN++; }
    else {
      textLen += p.length;
      if (textLen > 48) return null;
      tex += '\\text{' + p.replace(/[\\{}_^&#%]/g, c => '\\' + c) + '}';
    }
  }
  return mathN ? tex.trim() : null;
}

// 一行公式文本 → LaTeX
function mathToLatex(line) {
  let s = (line || '').trim();
  // 剥离云端输出的 $ / $$ 包裹，交给 KaTeX 统一渲染
  if (/^\$\$[\s\S]+\$\$$/.test(s)) s = s.slice(2, -2).trim();
  else if (/^\$[^$]+\$$/.test(s)) s = s.slice(1, -1).trim();
  s = normalizeMathSymbols(s);
  if (s.includes('\\')) return s;   // 已是 LaTeX 源码，原样保留
  const SYM = {
    '×':'\\times ', '÷':'\\div ', '±':'\\pm ', '∓':'\\mp ',
    '≠':'\\neq ', '≤':'\\leq ', '≥':'\\geq ', '≈':'\\approx ',
    '≡':'\\equiv ', '∝':'\\propto ', '∞':'\\infty ',
    '∫':'\\int ', '∑':'\\sum ', '∏':'\\prod ', '∂':'\\partial ',
    '∇':'\\nabla ', '∈':'\\in ', '∉':'\\notin ', '⊂':'\\subset ',
    '⊃':'\\supset ', '⊆':'\\subseteq ', '⊇':'\\supseteq ',
    '∀':'\\forall ', '∃':'\\exists ', '∴':'\\therefore ', '∵':'\\because ',
    '→':'\\to ', '↔':'\\leftrightarrow ', '⇒':'\\Rightarrow ', '⇔':'\\Leftrightarrow ',
    'α':'\\alpha ', 'β':'\\beta ', 'γ':'\\gamma ', 'δ':'\\delta ',
    'ε':'\\varepsilon ', 'ζ':'\\zeta ', 'η':'\\eta ', 'θ':'\\theta ',
    'ι':'\\iota ', 'κ':'\\kappa ', 'λ':'\\lambda ', 'μ':'\\mu ',
    'ν':'\\nu ', 'ξ':'\\xi ', 'π':'\\pi ', 'ρ':'\\rho ',
    'σ':'\\sigma ', 'τ':'\\tau ', 'υ':'\\upsilon ', 'φ':'\\varphi ',
    'χ':'\\chi ', 'ψ':'\\psi ', 'ω':'\\omega ',
    'Γ':'\\Gamma ', 'Δ':'\\Delta ', 'Θ':'\\Theta ', 'Λ':'\\Lambda ',
    'Ξ':'\\Xi ', 'Π':'\\Pi ', 'Σ':'\\Sigma ', 'Φ':'\\Phi ',
    'Ψ':'\\Psi ', 'Ω':'\\Omega '
  };
  Object.keys(SYM).forEach(k => { s = s.split(k).join(SYM[k]); });
  s = s.replace(/\b(sin|cos|tan|cot|sec|csc|log|ln|lg|lim|exp|max|min|sup|inf)\b/g, '\\$1 ');
  // Unicode 上下标
  const ord = '0123456789', sup = '⁰¹²³⁴⁵⁶⁷⁸⁹', sub = '₀₁₂₃₄₅₆₇₈₉';
  s = s.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, m => '^{' + [...m].map(c => ord[sup.indexOf(c)]).join('') + '}');
  s = s.replace(/[₀₁₂₃₄₅₆₇₈₉]+/g, m => '_{' + [...m].map(c => ord[sub.indexOf(c)]).join('') + '}');
  // ^ _ 后加花括号
  s = s.replace(/([_^])\s*([a-zA-Z0-9])(?![a-zA-Z0-9])/g, '$1{$2}');
  s = s.replace(/([_^])\s*([a-zA-Z0-9]{2,})/g, '$1{$2}');
  // 根号
  s = s.replace(/√\s*\(([^)]+)\)/g, '\\sqrt{$1}');
  s = s.replace(/√\s*([a-zA-Z0-9])(?!\{)/g, '\\sqrt{$1}');
  // 分数（保守规则，仅在公式行内应用）
  s = s.replace(/\(([^()]+)\)\s*\/\s*([a-zA-Z0-9\\{}]+)/g, '\\frac{$1}{$2}');
  s = s.replace(/([a-zA-Z0-9])\s*\/\s*([a-zA-Z0-9])/g, '\\frac{$1}{$2}');
  return s.replace(/[ \t]{2,}/g, ' ').trim();
}

// LaTeX → HTML（KaTeX 离线渲染）
// 先严格模式：失败就说明这条源码确实有毛病，返回 null 交给调用方降级成文本，
// 绝不再用 throwOnError:false 直接把红字糊到用户脸上。
function latexToHtml(latex, display) {
  const s = String(latex == null ? '' : latex).trim();
  if (!s) return null;
  const opt = { throwOnError: true, displayMode: !!display, strict: false, trust: false };
  try { return katex.renderToString(s, opt); } catch (e) { /* 继续修 */ }
  const t = tidyLatex(s);
  try { return katex.renderToString(t, opt); } catch (e) { /* 继续修 */ }
  // 最后再试一次宽松模式：让 KaTeX 只把认不出的那一小段标出来，其余照常渲染
  try {
    const html = katex.renderToString(t, { throwOnError: false, displayMode: !!display, strict: false, trust: false });
    return html && html.indexOf('katex-error') < 0 ? html : null;
  } catch (e) { return null; }
}

// 公式行：正文里点公式只是选中文字，改公式要点行尾的图标。
// 图标是空按钮（图形用 CSS 画），不会污染 innerText，复制整行文字时不会带出 "✎"。
function mathEditIcon(raw) {
  const t = raw ? '这条公式没能解析，点这里可以改源码' : '编辑公式';
  return `<button type="button" class="math-edit-btn" data-math-edit="1" title="${t}" aria-label="${t}"></button>`;
}
function mathLineWrap(bodyHtml, attrs, cls, raw) {
  return `<div class="${cls}" ${attrs}><div class="math-line-body">${bodyHtml}</div>${mathEditIcon(raw)}</div>`;
}
// 公式行渲染：能解析就渲染，解析不了就原样显示源码（不再出现整片红字）
// flow=true 表示这是一段多行推导中的一行：左对齐，读起来才像"顺着往下推"。
function mathLineHtml(latex, display, from, to, flow) {
  const html = latexToHtml(latex, display);
  const attrs = `data-line="${from}" data-to="${to}"`;
  const cls = 'math-line' + (flow ? ' flow' : '');
  if (html) return mathLineWrap(html, attrs, cls, false);
  return mathLineWrap(escapeHtml(latex), attrs, cls + ' raw', true);
}

/* ---------- 插图行：电路图 / 逻辑门图 / 波形图 ----------
   KaTeX 画不了电路，所以分区识别出的 figure 区域直接裁剪成图片-inline 存进笔记文本。
   用 Markdown 图片语法存一行：![电路图](data:image/jpeg;base64,...)
   好处是 noteToMd / Word / PDF 三处都能照原样带走，不需要给笔记结构加字段。
   图片行不进 contenteditable——不然一大串 base64 会露在正文里。 */
const IMG_LINE_RE = /^!\[([^\]]*)\]\((data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+)\)$/;
function imgLineInfo(line) {
  const m = IMG_LINE_RE.exec(String(line == null ? '' : line).trim());
  return m ? { label: m[1], url: m[2] } : null;
}
function imgMarker(label, url) {
  return `![${String(label || '电路图').replace(/[\]\r\n]/g, '')}](${url})`;
}
// AI 精修时别把 base64 发给模型：烧 token 还容易让模型把图片行当成乱码改掉。
function stripImgLines(text) {
  return String(text == null ? '' : text).split('\n').filter(l => !imgLineInfo(l) && !Circuit.markerNet(l) && !Graph.markerGraph(l)).join('\n');
}
function imgLabel(label) {
  const t = (window.I18N && I18N.lookup) ? I18N.lookup(label) : null;
  return t || label;
}
function imgLineHtml(info, from) {
  const label = escapeHtml(imgLabel(info.label));
  const tip = escapeHtml((window.I18N && I18N.lookup) ? (I18N.lookup('移除这张图') || '移除这张图') : '移除这张图');
  return `<div class="img-line" data-line="${from}" data-to="${from}">` +
    `<div class="img-line-top"><span class="img-line-label">${label}</span>` +
    `<button type="button" class="img-del" data-img-del="1" title="${tip}" aria-label="${tip}">×</button></div>` +
    `<img class="img-line-pic" src="${info.url}" alt="${label}" loading="lazy"></div>`;
}

/* ---------- 电路图行 ---------- */
function circuitLineHtml(net, from) {
  const tip = escapeHtml((window.I18N && I18N.lookup) ? (I18N.lookup('编辑电路图') || '编辑电路图') : '编辑电路图');
  const del = escapeHtml((window.I18N && I18N.lookup) ? (I18N.lookup('移除这张图') || '移除这张图') : '移除这张图');
  return `<div class="ck-line" data-line="${from}" data-to="${from}">` +
    `<div class="ck-line-top"><span class="ck-line-label">电路图 · ${net.parts.length} 个元件 / ${net.wires.length} 条连线</span><span>` +
    `<button type="button" class="img-del" data-ck-edit="1" title="${tip}" aria-label="${tip}">✎</button> ` +
    `<button type="button" class="img-del" data-img-del="1" title="${del}" aria-label="${del}">×</button></span></div>` +
    `<div class="ck-line-body">${Circuit.render(net)}</div></div>`;
}

/* ---------- 函数图像行 ---------- */
function graphLineHtml(g, from) {
  const tip = escapeHtml((window.I18N && I18N.lookup) ? (I18N.lookup('编辑函数图像') || '编辑函数图像') : '编辑函数图像');
  const del = escapeHtml((window.I18N && I18N.lookup) ? (I18N.lookup('移除这张图') || '移除这张图') : '移除这张图');
  const label = g.funcs.filter(f => f.visible).length + ' 条函数';
  return `<div class="gr-line" data-line="${from}" data-to="${from}">` +
    `<div class="gr-line-top"><span class="gr-line-label">函数图像 · ${label}</span><span>` +
    `<button type="button" class="img-del" data-gr-edit="1" title="${tip}" aria-label="${tip}">✎</button> ` +
    `<button type="button" class="img-del" data-img-del="1" title="${del}" aria-label="${del}">×</button></span></div>` +
    `<div class="gr-line-body">${Graph.render(g)}</div></div>`;
}

// 笔记文本 → 文本行 + 公式行 的 HTML
function renderNoteText(text) {
  const blocks = mathBlocks(text);
  const out = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.t === 'math') {
      // 相邻的几块公式（中间没有文字）视为同一段推导：整段左对齐、行距收紧，
      // 否则每行都渲染成一张独立的居中卡片，读起来是散的。
      let end = i;
      while (end + 1 < blocks.length && blocks[end + 1].t === 'math' && blocks[end + 1].from === blocks[end].to + 1) end++;
      const group = blocks.slice(i, end + 1);
      const total = group.reduce((n, g) => n + g.rows.length, 0);
      if (total > 1) {
        // 多行推导装进一个容器：视觉上是一张卡片里的一串式子，而不是一叠小盒子
        out.push('<div class="math-flow">' +
          group.map(g => g.rows.map(r => mathLineHtml(r, true, g.from, g.to, true)).join('')).join('') +
          '</div>');
      } else {
        out.push(mathLineHtml(group[0].rows[0], true, group[0].from, group[0].to, false));
      }
      i = end;
      continue;
    }
    const line = b.text == null ? '' : String(b.text);
    const editAttrs = `data-line="${b.from}" data-to="${b.from}"`;
    // 插图 / 电路图行优先：整行是一串编码数据，交给 contenteditable 会露出一屏 base64
    const im = imgLineInfo(line);
    if (im) { out.push(imgLineHtml(im, b.from)); continue; }
    const ckn = Circuit.markerNet(line);
    if (ckn) { out.push(circuitLineHtml(ckn, b.from)); continue; }
    const gn = Graph.markerGraph(line);
    if (gn) { out.push(graphLineHtml(gn, b.from)); continue; }
    if (state.mathEnabled) {
      // "13题：$$...$$" 这种"文字 + 公式"挤在一行的（老数据），整行当一条公式渲染，
      // 文字塞进 \text{}，编辑时仍按原始整行给用户改，不会只改掉半行。
      if (line.indexOf('$$') >= 0) {
        const m = line.match(/^([\s\S]*?)\$\$([\s\S]+)\$\$([\s\S]*)$/);
        if (m) {
          const pre = m[1].trim(), post = m[3].trim();
          const tex = (pre ? '\\text{' + texText(pre) + '}\\;' : '') + m[2] + (post ? '\\;\\text{' + texText(post) + '}' : '');
          const html = latexToHtml(tex, true);
          if (html) { out.push(mathLineWrap(html, editAttrs, 'math-line', false)); continue; }
        }
      }
      // 句子里夹 $...$：合成一条 LaTeX 渲染；合不出来就按纯文本走，别丢字
      if (/\$[^$\n]+\$/.test(line)) {
        const tex = inlineToLatex(line);
        const html = tex ? latexToHtml(tex, false) : null;
        // data-inline：告诉编辑器这是"文字+公式"的行，改的时候只动公式那一段
        if (html) { out.push(mathLineWrap(html, editAttrs + ' data-inline="1"', 'math-line', false)); continue; }
      }
      if (isMathLine(line)) {
        const html = latexToHtml(mathToLatex(line), false);
        if (html) { out.push(mathLineWrap(html, editAttrs, 'math-line', false)); continue; }
      }
      // 最后一道网：这一行还带着 LaTeX 命令，说明前面几条路都因为定界符残缺没走通。
      // 把两头的 $ 削掉再试一次——宁可少一层包裹，也绝不让 \int_a^b 这种源码出现在正文里。
      if (/\\[a-zA-Z]{2,}/.test(line)) {
        const bare = trimMathDelims(line);
        const html = bare ? (latexToHtml(bare, false) || latexToHtml(mathToLatex(bare), false)) : null;
        if (html) { out.push(mathLineWrap(html, editAttrs, 'math-line', false)); continue; }
      }
    }
    out.push(`<div class="text-line" data-line="${b.from}" contenteditable="true" spellcheck="false">${escapeHtml(line) || '&nbsp;'}</div>`);
  }
  return out.join('');
}
// \text{} 里要转义的字符
function texText(s) { return String(s).replace(/[\\{}_^&#%$]/g, c => '\\' + c); }

// 评估文本质量（用于多方案择优）
function scoreText(text, confidence) {
  const t = cleanOcrText(text);
  if (!t) return -1;
  const han = (t.match(/[一-龥]/g) || []).length;
  const alpha = (t.match(/[a-zA-Z]/g) || []).length;
  const digit = (t.match(/[0-9]/g) || []).length;
  // 数学符号（=+<>^等）是板书的正常内容，不再当噪声扣分
  const noise = (t.match(/[~`|&@#%]/g) || []).length;
  // 置信度为主，中文字符加分，长度适中加分
  let score = (confidence || 0) * 0.6 + han * 1.2 + alpha * 0.3 + digit * 0.3 - noise * 3;
  score += Math.min(t.length, 200) * 0.15;
  return score;
}
// 多方案融合识别：对同一张图用多种预处理分别识别，选质量最高的结果
async function recognize(dataUrl) {
  // 1) PP-OCR 优先（中文专用，板书/手写显著优于 Tesseract）
  try {
    const t = await recognizePPOCR(dataUrl);
    if (t) return t;
  } catch (e) {
    console.warn('PP-OCR 识别失败，回退 Tesseract', e);
  }
  // 2) Tesseract 兜底
  const worker = await initWorker();
  let img;
  try { img = await loadImage(dataUrl); } catch (e) { img = null; }
  // 先倾斜校正，所有识别都基于校正后的图
  let base = img;
  if (img) {
    try {
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      c.getContext('2d').drawImage(img, 0, 0);
      base = deskew(c);
    } catch (e) { base = img; }
  }
  const candidates = [];
  if (base && state.highAccuracy) {
    const variants = makeVariants(base);
    for (const v of variants) {
      if (state.cancelled) break;
      try {
        // 放大变体用稀疏文本模式（PSM 11），对板书分行更准；其余用统一文本块（PSM 6）
        await worker.setParameters({ tessedit_pageseg_mode: v.name === '放大灰度' ? 11 : 6 });
        const { data } = await worker.recognize(v.canvas);
        candidates.push({ text: cleanOcrText(data.text), conf: data.confidence || 0, score: scoreText(data.text, data.confidence) });
      } catch (e) { console.warn('variant recognize failed', v.name, e); }
    }
    await worker.setParameters({ tessedit_pageseg_mode: 6 }).catch(() => {});
  }
  // 校正图也识别一次作为兜底
  try {
    const { data } = await worker.recognize(base || dataUrl);
    candidates.push({ text: cleanOcrText(data.text), conf: data.confidence || 0, score: scoreText(data.text, data.confidence) });
  } catch (e) { console.warn('original recognize failed', e); }
  if (!candidates.length) return '';
  // 按评分排序，取最优
  candidates.sort((a, b) => b.score - a.score);
  state.lastOcrConfidence = candidates[0].conf;
  return candidates[0].text;
}

/* ============ 进度 UI ============ */
let progStep = 0;
const PROG_STEPS = ['准备引擎', '图像增强', '文字识别', '生成笔记'];
function showProgress(title, steps) {
  $('progTitle').textContent = title;
  const list = (steps && steps.length) ? steps : PROG_STEPS;
  $('progDetail').innerHTML = list.map((s, i) =>
    `<div class="prog-step${i === 0 ? ' on' : ''}" data-step="${i}">${s}</div>`).join('');
  progStep = 0;
  $('overlay').classList.remove('hidden');
  state.cancelled = false;
}
function setProgStep(i) {
  progStep = i;
  $('progDetail').querySelectorAll('.prog-step').forEach((el, idx) => {
    el.className = 'prog-step' + (idx < i ? ' done' : (idx === i ? ' on' : ''));
  });
}
function updateProgress(pct, sub) {
  $('progBar').style.width = pct + '%';
  $('progPct').textContent = pct + '%';
  if (sub) $('progSub').textContent = sub;
}
function hideProgress() { $('overlay').classList.add('hidden'); }

/* ============ 批次（一次导入 = 一个文件夹） ============ */
function activeBatch() { return state.batches.find(b => b.id === state.activeBatchId) || null; }
function batchPhotos(id) {
  const bid = id || state.activeBatchId;
  return state.photos.filter(p => p.batchId === bid).sort((a, b) => (a.order || 0) - (b.order || 0));
}
function batchNote(b) { return b && b.noteId ? state.notes.find(n => n.id === b.noteId) : null; }
function stampName() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function newBatch(name) {
  const b = {
    id: uid(), name: name || ('导入 · ' + stampName()),
    time: stampName(), folderId: null, noteId: null, createdAt: Date.now()
  };
  state.batches.unshift(b);
  state.activeBatchId = b.id;
  // 新的一轮从空白开始：不清的话第 2/3 步会继续显示上一批的笔记，用户以为已经转换过
  state.currentNoteId = null;
  saveMeta('batches', state.batches);
  saveMeta('activeBatchId', b.id);
  saveMeta('currentNoteId', null);
  return b;
}
// 没有批次就先建一个，避免"导入的照片凭空消失"
function ensureBatch() {
  let b = activeBatch();
  if (!b) b = newBatch();
  return b;
}

/* ============ 导入照片 ============ */
// asNew=true：这一次导入单独存成一个批次（照片的"文件夹"），符合"一次导入放一起"的直觉
async function importFiles(files, asNew) {
  const list = Array.from(files || []).filter(f => f.type.startsWith('image/'));
  if (!list.length) return toast('请选择图片文件');
  const batch = asNew === false ? ensureBatch() : newBatch();
  toast(`正在导入 ${list.length} 张照片…`);
  let order = batchPhotos(batch.id).length;
  for (const f of list) {
    try {
      let dataUrl = await fileToDataUrl(f);
      dataUrl = await compressDataUrl(dataUrl);
      const item = {
        id: uid(), batchId: batch.id, blob: f, dataUrl, enhancedUrl: null,
        selected: true, text: '', order: order++
      };
      state.photos.push(item);
      await dbPut('photos', { ...item, blob: null }); // blob 不直接存，存 dataUrl
    } catch (e) { console.warn(e); }
  }
  // 第一次导入时用照片数量补一句说明，别只叫"批次 · 12/06 01:20"
  if (!batch.name || /^批次 · |^导入 · /.test(batch.name)) batch.name = '导入 · ' + stampName();
  saveMeta('batches', state.batches);
  renderPhotos();
  renderNotes();          // 新文件夹没有笔记：顺手把第 2/3 步的残留清掉
  fillExportPanel();
  toast(`已导入 ${list.length} 张，归入「${batch.name}」`);
}

/* ============ 渲染：批次列表 + 照片 ============ */
function renderBatches() {
  const box = $('batchList');
  if (!box) return;
  if (!state.batches.length) {
    box.innerHTML = '<div class="batch-empty">还没有照片文件夹。导入照片会自动建一个。</div>';
    return;
  }
  box.innerHTML = state.batches.map(b => {
    const n = state.photos.filter(p => p.batchId === b.id).length;
    return `<button class="batch-item${b.id === state.activeBatchId ? ' on' : ''}${b.noteId ? ' has-note' : ''}" data-batch="${b.id}">
      <span class="bi-main"><span class="bi-name">${escapeHtml(b.name)}</span>
      <span class="bi-sub">${n} 张 · ${b.time}${b.noteId ? ' · 已转换' : ''}</span></span>
      <span class="bi-edit" data-rename-batch="${b.id}" title="重命名文件夹">✎</span>
      <i class="bi-dot"></i>
    </button>`;
  }).join('');
  box.querySelectorAll('[data-batch]').forEach(el => {
    el.addEventListener('click', e => {
      const re = e.target.closest('[data-rename-batch]');
      if (re) { e.stopPropagation(); renameBatch(re.dataset.renameBatch); return; }
      selectBatch(el.dataset.batch);
    });
    el.addEventListener('dblclick', e => {
      if (e.target.closest('[data-rename-batch]')) return;
      renameBatch(el.dataset.batch);
    });
  });
}
function selectBatch(id) {
  if (!state.batches.some(b => b.id === id)) return;
  state.activeBatchId = id;
  saveMeta('activeBatchId', id);
  const b = activeBatch();
  // 始终对齐到这一批：有笔记就切过去，没有就清空。
  // 以前只在「有笔记」时赋值，切到新文件夹后还留着上一批的 currentNoteId，
  // 第 2/3 步就能点进去看上一轮的产物。
  state.currentNoteId = (b && b.noteId) ? b.noteId : null;
  saveMeta('currentNoteId', state.currentNoteId);
  renderPhotos();
  renderNotes();
  updateWizard();
}
// 照片文件夹改名：按钮、行尾 ✎、双击列表项三处都走这里
async function renameBatch(id) {
  const b = state.batches.find(x => x.id === id);
  if (!b) return;
  const name = await askText('重命名文件夹', '改完只影响显示，照片和笔记都不动', b.name);
  if (name == null || !name.trim() || name.trim() === b.name) return;
  b.name = name.trim();
  await saveMeta('batches', state.batches);
  renderPhotos();
  if (state.step === 2 && $('convBatch')) $('convBatch').textContent = b.name;
  toast('已重命名为「' + b.name + '」');
}
async function deleteBatch(id) {
  const b = state.batches.find(x => x.id === id);
  if (!b) return;
  const n = state.photos.filter(p => p.batchId === id).length;
  if (!confirm(`删除文件夹「${b.name}」？\n这 ${n} 张照片会被删除${b.noteId ? '，转换出的笔记也会一并删除' : ''}。`)) return;
  for (const p of state.photos.filter(x => x.batchId === id)) await dbDelete('photos', p.id);
  state.photos = state.photos.filter(p => p.batchId !== id);
  if (b.noteId) {
    state.notes = state.notes.filter(nt => nt.id !== b.noteId);
    if (state.currentNoteId === b.noteId) state.currentNoteId = null;
    await saveMeta('notes', state.notes);
    await saveMeta('currentNoteId', state.currentNoteId);
  }
  state.batches = state.batches.filter(x => x.id !== id);
  state.activeBatchId = state.batches.length ? state.batches[0].id : null;
  await saveMeta('batches', state.batches);
  await saveMeta('activeBatchId', state.activeBatchId);
  renderPhotos(); renderNotes(); renderLibrary(); toast('已删除文件夹');
}

function renderPhotos() {
  const batch = activeBatch();
  const list = batch ? batchPhotos(batch.id) : [];
  const sel = list.filter(p => p.selected).length;
  const pc = $('photoCount'), sc = $('selCount');
  if (pc) pc.textContent = list.length;
  if (sc) sc.textContent = sel;
  if ($('batchName')) $('batchName').textContent = batch ? batch.name : '未选择文件夹';
  if ($('photoEmpty')) {
    $('photoEmpty').classList.toggle('hidden', list.length > 0);
    const peTitle = $('photoEmptyTitle'), peSub = $('photoEmptySub');
    if (peTitle) peTitle.textContent = batch ? '这个文件夹还没有照片' : '这里还没有照片';
    if (peSub) peSub.textContent = batch
      ? '点上方绿色按钮，或把板书照片拖进虚线框'
      : '点上方绿色按钮，把板书照片放进来';
  }
  if ($('photoGrid')) {
    $('photoGrid').innerHTML = list.map((p, i) => `
    <div class="photo-card${p.selected ? ' sel' : ''}" data-id="${p.id}">
      <img src="${p.enhancedUrl || p.dataUrl}" alt="板书 ${i + 1}">
      <span class="num">${String(i + 1).padStart(2, '0')}</span>
      <span class="tick">✓</span>
      ${p.enhancedUrl ? '<span class="flag">已增强</span>' : ''}
      ${p.text ? `<div class="ocrline">${escapeHtml(p.text.slice(0, 40))}</div>` : ''}
      <button class="del" data-del="${p.id}">×</button>
    </div>`).join('');
    $('photoGrid').querySelectorAll('.photo-card').forEach(el => {
      el.addEventListener('click', e => {
        if (e.target.classList.contains('del')) {
          e.stopPropagation(); removePhoto(el.dataset.id); return;
        }
        togglePhoto(el.dataset.id);
      });
    });
  }
  const dis = !batch || list.length === 0;
  if ($('enhanceAllBtn')) $('enhanceAllBtn').disabled = dis;
  if ($('selectAllBtn')) $('selectAllBtn').disabled = dis;
  if ($('batchDelBtn')) $('batchDelBtn').disabled = !batch;
  renderBatches();
  updateWizard();
}
function togglePhoto(id) {
  const p = state.photos.find(x => x.id === id);
  if (p) { p.selected = !p.selected; renderPhotos(); persistPhotos(); }
}
async function removePhoto(id) {
  state.photos = state.photos.filter(x => x.id !== id);
  await dbDelete('photos', id);
  renderPhotos(); toast('已删除照片');
}
async function persistPhotos() {
  for (const p of state.photos) await dbPut('photos', { ...p, blob: null });
}

/* ============ 批量增强 ============ */
async function enhanceAll() {
  const targets = batchPhotos().filter(p => p.selected);
  if (!targets.length) return toast('请先选择照片');
  showProgress('正在增强图像');
  for (let i = 0; i < targets.length; i++) {
    if (state.cancelled) break;
    setProgStep(1);
    updateProgress(Math.round((i / targets.length) * 100), `增强第 ${i + 1}/${targets.length} 张…`);
    await delay(120);
    targets[i].enhancedUrl = await enhanceImage(targets[i].dataUrl);
  }
  await persistPhotos();
  renderPhotos(); hideProgress(); toast('图像增强完成');
}

/* ============ 单页识别：云端优先，失败回落本地 ============ */
// 判断云端是否真的可用。注意浏览器里智谱无 CORS，即使填了密钥也用不了，必须排除。
function cloudUsable() {
  if (!state.cloudEnabled) return false;
  if (!CloudOCR.hasCredentials()) return false;
  const cfg = CloudOCR.getConfig();
  if (!CloudOCR.hasProxy() && cfg.preset && cfg.preset.cors === false) return false;
  return true;
}
// 云端为什么用不了——别让"开了云端却偷偷走本地"这种情况无声发生
function cloudUnusableReason() {
  if (!state.cloudEnabled) return '设置里没开「启用云端 AI 识别」';
  if (!CloudOCR.hasCredentials()) return '没有填 API Key';
  const cfg = CloudOCR.getConfig();
  if (!CloudOCR.hasProxy() && cfg.preset && cfg.preset.cors === false) {
    return '当前服务商（' + (cfg.preset.name || cfg.provider) + '）不允许浏览器直连，请改用硅基流动/阿里百炼，或用桌面版';
  }
  return '';
}
// 统一入口：识别一页，返回 {text, conf, via, error}
async function recognizePage(p, opts) {
  opts = opts || {};
  const src = p.orig || p.img || p.dataUrl;
  const wantCloud = opts.forceCloud ? true : cloudUsable();
  if (wantCloud) {
    try {
      let text = '';
      // 1. 分区识别（先划区、定阅读顺序，再逐区识别）
      if (state.regionPlan) {
        try {
          text = await recognizeViaRegions(src, opts) || '';
        } catch (e) {
          if (e && e.message === 'cancelled') throw e;
          console.warn('[分区识别] 失败，退回整页识别', e);
          text = '';
        }
      }
      // 2. 备用：长板书切段精读
      if (!text && state.cloudBands) {
        const prep = await prepareCloudImages(src);
        if (opts.onNote) opts.onNote(`已切成 ${prep.count} 段精读`);
        text = await CloudOCR.recognizeBands(prep.bands, {
          onBand: (b, total) => { if (opts.onNote) opts.onNote(`第 ${b + 1}/${total} 段…`); }
        });
      }
      // 3. 兜底：整页一次读完
      if (!text) text = await CloudOCR.recognizeImage(src);
      if (text && text.trim()) {
        const clean = normalizeMathText(text);
        return { text: clean, conf: cloudQuality(clean), via: 'cloud' };
      }
      throw new Error('云端返回空结果');
    } catch (e) {
      console.warn('cloud recognize failed, fallback to local', e);
      if (opts.forceCloud) return { text: '', conf: 0, via: 'cloud', error: e };
      // 转换流程里静默回落本地，但要记下原因供提示
      var cloudErr = e;
    }
  }
  try {
    const text = await recognize(src);
    return { text, conf: state.lastOcrConfidence || 0, via: 'local', error: cloudErr };
  } catch (e) {
    return { text: '', conf: 0, via: 'local', error: cloudErr || e };
  }
}

/* ============ 转换为笔记（真实 OCR） ============ */
async function convertToNotes(reuse) {
  const batch = ensureBatch();
  const targets = batchPhotos(batch.id).filter(p => p.selected);
  if (!targets.length) return toast('请先选择照片');
  const old = batchNote(batch);
  if (old && !reuse) {
    if (!confirm(`「${batch.name}」已经转换过了，重新转换会覆盖原来的 ${old.pages.length} 页笔记。继续？`)) return;
  }
  const useCloud = cloudUsable();
  // 用户明确开了云端却用不了时，先把原因说出来，别默默退回本地让他以为AI没生效
  if (state.cloudEnabled && !useCloud) {
    const why = cloudUnusableReason();
    if (why) toast('云端识别未生效：' + why, 6000);
  }
  showProgress(useCloud ? '正在用 AI 识别板书' : '正在识别板书');
  try {
    // 云端可用时不必加载本地引擎（省掉 30MB 语言包和几十秒等待）
    if (!useCloud) {
      setProgStep(0);
      updateProgress(5, '加载本地精准引擎…');
      await initLocalEngine(msg => updateProgress(8, msg));
    }
    if (state.cancelled) throw new Error('cancelled');

    const pages = [];
    let cloudFailed = 0;
    let emptyCnt = 0;
    let failWhy = '';
    for (let i = 0; i < targets.length; i++) {
      if (state.cancelled) throw new Error('cancelled');
      const p = targets[i];
      setProgStep(1);
      updateProgress(Math.round(((i + 0.2) / targets.length) * 100), `增强第 ${i + 1}/${targets.length} 张…`);
      const img = state.autoEnhance ? await enhanceImage(p.dataUrl) : null;
      if (img) { p.enhancedUrl = img; await dbPut('photos', { ...p, blob: null }); }

      setProgStep(2);
      updateProgress(Math.round(((i + 0.4) / targets.length) * 100),
        useCloud ? `AI 识别第 ${i + 1}/${targets.length} 张…` : `识别第 ${i + 1}/${targets.length} 张（多方案择优）…`);
      const r = await recognizePage(p, {
        onNote: msg => updateProgress(Math.round(((i + 0.5) / targets.length) * 100), `第 ${i + 1}/${targets.length} 张 · ${msg}`)
      });
      if (r.via === 'local' && useCloud && r.error) cloudFailed++;
      // 一张都没识别出来时，把真正的原因留住——否则用户只看到"识别完成"却全是空页
      if (!r.text) {
        emptyCnt++;
        if (!failWhy) failWhy = r.error ? describeError(r.error) : '引擎返回空白结果';
      }
      const text = r.text || '（识别失败，请点击文本手动输入）';
      const conf = r.conf;
      p.text = text;
      await dbPut('photos', { ...p, blob: null });

      // 从识别文本中提取标题（第一条像标题的中文行，跳过公式）
      // 整页失败时别把占位符当标题：以前笔记名就叫"（识别失败，请点击文本手动输入）"
      const firstLine = r.text ? titleFromText(text, i + 1) : ('第 ' + (i + 1) + ' 页');
      pages.push({ h: firstLine, text, img: img || p.dataUrl, orig: p.dataUrl, conf });
      updateProgress(Math.round(((i + 1) / targets.length) * 100), `已完成 ${i + 1}/${targets.length} 张`);
    }

    setProgStep(3);
    const note = {
      id: uid(),
      batchId: batch.id,
      folderId: batch.folderId || old && old.folderId || null,
      title: $('noteTitle').value.trim() || firstTitle(pages) || '未命名笔记',
      time: new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
      pages
    };
    // 同一批次只留一份笔记：重转就把旧的那份替换掉，别在资料库里留一堆同名副本
    if (old) state.notes = state.notes.filter(n => n.id !== old.id);
    state.notes.unshift(note);
    state.currentNoteId = note.id;
    batch.noteId = note.id;
    await saveMeta('notes', state.notes);
    await saveMeta('currentNoteId', note.id);
    await saveMeta('batches', state.batches);
    $('noteTitle').value = note.title;

    hideProgress();
    renderPhotos(); renderNotes(); renderLibrary();
    // 首次识别的收尾：接着把「补全缺失 → 检查错误」跑完（配了云端才跑，可在设置里关）。
    // 每轮的建议都要用户勾选确认，所以这里会停住等面板关闭，走完再进第 3 步。
    const rf = await autoRefineAfterConvert(note);
    goStep(3);
    fillExportPanel();
    let msg;
    if (emptyCnt === targets.length) {
      // 全部失败：说清楚是云端排队、密钥错，还是本地引擎没起来
      const why = failWhy || '未识别出文字';
      const hint = /[\u4e00-\u9fa5]/.test(why) ? why : convErrorHint(new Error(why));
      msg = '识别失败：' + hint + (cloudFailed ? '（云端失败已尝试回退本地）' : '');
    } else if (cloudFailed) {
      msg = `识别完成，但 ${cloudFailed} 张云端失败已回退本地` + (failWhy ? '：' + failWhy.slice(0, 60) : '');
    } else {
      msg = `识别完成，生成 ${pages.length} 页笔记`;
    }
    if (rf && rf.suggested) msg += `；AI 精修提出 ${rf.suggested} 处修改`;
    toast(msg, emptyCnt === targets.length ? 9000 : (rf && rf.suggested ? 5000 : 2400));
  } catch (e) {
    hideProgress();
    if (e.message !== 'cancelled') {
      console.error('[转换失败]', e);
      toast('转换失败：' + convErrorHint(e), 7000);
    }
    else toast('已取消');
  }
}
// 把任何形态的抛出物翻成一句话。实测踩过：reject 里塞 Event / null / 字符串，
// 拿 e.message 拼出来就是 "undefined"，等于什么都没说。
function describeError(e) {
  if (e == null) return '未知错误（抛出的是空值）';
  if (typeof e === 'string') {
    return /^(undefined|null|\[object \w+\])$/.test(e) ? '未知错误（无详情）' : e;
  }
  if (typeof e === 'object' && e.message) return String(e.message);
  if (typeof Event !== 'undefined' && e instanceof Event) {
    const t = (e.target && (e.target.tagName || e.target.nodeName)) || '';
    return '资源加载失败（' + e.type + (t ? ' · ' + t : '') + '）';
  }
  if (typeof e === 'object' && e.name) return String(e.name);
  try {
    const s = JSON.stringify(e);
    return s && s !== '{}' ? s.slice(0, 120) : String(e);
  } catch (_) { return String(e); }
}
// 把底层报错翻译成用户能照着做的说法，别只丢一句"转换失败"
function convErrorHint(e) {
  const m = describeError(e);
  if (/排队|访问量过大|繁忙|拥堵|429|503|1305/i.test(m)) {
    return '云端模型排队（免费模型限流，跟密钥无关）：' + m.slice(0, 80) +
      ' 等 1~2 分钟再试，或在设置里换用「硅基流动 / 阿里百炼」。';
  }
  if (/资源加载失败|图片解码|HEIC|Unsupported|InvalidStateError/i.test(m)) {
    return '这张图片无法解码。常见原因是 HEIC 格式或文件已损坏——请在相册里另存为 JPG 后重新导入。';
  }
  if (/transaction|数据库|IndexedDB|IDB|objectStore/i.test(m)) {
    return '本地数据库不可用。如果你用的是无痕/隐私窗口，请换普通窗口打开；如果同时开了多个标签页，请关掉其它页面后重试。';
  }
  if (/OCR 引擎|worker|wasm|traineddata|引擎脚本/i.test(m)) {
    return '本地 OCR 引擎加载失败。可在设置里开启「云端 AI 识别」跳过本地引擎，或确认 assets/tessdata 里的语言包没被删掉。';
  }
  if (/quota|QuotaExceeded|存储空间/i.test(m)) {
    return '本地存储空间已满。请先把旧笔记导出并删除，再重新转换。';
  }
  // 实在不认识就把类型也带上，至少能看出是哪一类问题
  const name = (e && e.name && e.name !== 'Error') ? '[' + e.name + '] ' : '';
  return name + m;
}
function firstTitle(pages) {
  const t = pages.find(p => p.h && !/^第 \d+ 页$/.test(p.h));
  return t ? t.h.replace(/[：:]/g, '').slice(0, 20) : '';
}
// 页标题取"第一条像标题的中文行"：以前取第一行，一旦第一行是 $$ 公式，
// 页头就变成 "$$\int_a^b..."，导出文件名也跟着难看。
function titleFromText(text, idx) {
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(l => l && !imgLineInfo(l));
  const hit = lines.find(l =>
    /[\u4e00-\u9fa5]/.test(l) && l.indexOf('$$') < 0 && l.length >= 3 && l.length <= 40
  );
  const fallback = lines.find(l => l.indexOf('$$') < 0);
  return String(hit || fallback || ('第 ' + idx + ' 页'))
    .replace(/^#{1,6}\s*/, '').replace(/[*`>]/g, '').trim().slice(0, 24);
}

/* ============ 自检：把失败原因一次性说清楚 ============ */
// 线上排查过"转换失败/引擎失败/云端连不上"，全靠猜环境。这里把四块实测结果摊开。
function maskKey(k) {
  if (!k) return '未填写';
  return k.length <= 8 ? '已填（过短）' : k.slice(0, 4) + '…' + k.slice(-4) + '（' + k.length + ' 位）';
}
function withTimeout(p, ms, label) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(label + ' 超时 ' + Math.round(ms / 1000) + 's')), ms))]);
}
async function runDiag() {
  const out = $('diagOut'), btn = $('diagBtn');
  const lines = [];
  const add = (k, v) => { lines.push(k + '：' + v); out.textContent = lines.join('\n'); };
  out.classList.remove('hidden');
  out.textContent = '';
  btn.disabled = true;
  const isDesktop = !!(window.electronAPI && window.electronAPI.cloudFetch);

  // 1 运行环境
  add('版本', APP_VERSION);
  add('协议', location.protocol + (location.protocol === 'file:'
    ? '  ← file:// 拿不到本地数据库，桌面版必须走 app://' : ''));
  add('运行环境', isDesktop ? '桌面版（云端走主进程代理，可直连智谱）' : '浏览器（云端受跨域限制）');
  add('地址', location.href.slice(0, 90));

  // 2 本地存储
  try { await withTimeout(ensureDB(), 10000, '打开数据库'); add('本地存储', '正常'); }
  catch (e) { add('本地存储', '失败：' + describeError(e)); }

  add('分区识别', state.regionPlan ? '开启（AI 划区 + 本地对齐文字行）' : '关闭');

  // 3 本地 OCR 引擎（PP-OCR 优先，Tesseract 兜底）
  try {
    const t0 = Date.now();
    const eng = await withTimeout(initLocalEngine(), 180000, '加载引擎');
    add('本地引擎', (eng === 'ppocr' ? 'PP-OCR（离线精准）' : 'Tesseract（兜底）') +
      ' 正常（' + (Math.round((Date.now() - t0) / 100) / 10) + 's）');
  } catch (e) {
    add('本地引擎', '失败：' + describeError(e));
  }

  // 4 云端
  const c = CloudOCR.getConfig();
  add('云端开关', state.cloudEnabled ? '已开启' : '未开启');
  add('服务商', ((c.preset && c.preset.name) || c.provider || '') + ' / ' + (c.model || '未填模型'));
  add('接口', c.endpoint || '未填');
  add('API Key', maskKey(c.apiKey));
  if (!c.apiKey) {
    add('云端连通', '跳过（未填密钥）');
  } else {
    try {
      const t0 = Date.now();
      // 排队时云端会自己重试 2~3 轮，给足时间，否则自检会把"正在重试"报成"失败"
      const r = await withTimeout(CloudOCR.testConnection(), 90000, '连接云端');
      add('云端连通', '正常（' + (Date.now() - t0) + 'ms）' + (r && r.reply ? '，模型回：' + r.reply : ''));
    } catch (e) {
      const m = String((e && e.message) || e);
      add('云端连通', '失败：' + describeError(e));
      if (/Failed to fetch|NetworkError|Load failed|CORS|跨域/i.test(m)) {
        add('判断', '请求没发出去：浏览器跨域被拒或本机断网。换服务商，或用桌面版。');
      } else if (/排队|访问量过大|繁忙|429|503|1305/i.test(m)) {
        add('判断', '密钥和网络都没问题，是服务商免费模型限流（晚高峰常见）。过几分钟重试；急着用就换「硅基流动」或「阿里百炼」。');
      }
    }
  }
  btn.disabled = false;
  toast('自检完成，报告可直接复制');
}

/* ============ 渲染：笔记（工作台第 2 步的转换结果） ============ */
let lastNoteCardId = null;   // 上一帧渲染的是哪份笔记，用来判断要不要清卡片状态字
function renderNotes() {
  // 只认当前选中、且属于当前批次的笔记。以前 currentNote() 会退回 notes[0]，
  // 切到一个还没转换的批次时第 2 步会莫名显示别的批次的笔记。
  let note = currentNote();
  if (!note && state.currentNoteId) {
    // 残留的上一轮 id：直接清掉，避免每次渲染都拿它试一遍、也避免导出按钮误判
    state.currentNoteId = null;
    saveMeta('currentNoteId', null);
  }
  const has = !!note;
  if ($('noteEmpty')) {
    $('noteEmpty').classList.toggle('hidden', has);
    $('noteEmpty').textContent = state.notes.length
      ? '这个批次还没有转换结果。点上面的「开始转换」。'
      : '还没有转换结果。点上面的「开始转换」把照片变成可编辑的文字。';
  }
  // 补全/查错需要云端凭证，但按钮别置灰到看不见：点一下由 aiReady() 说清楚缺什么
  ['gapFillBtn', 'reviewBtn'].forEach(id => { const b = $(id); if (b) b.disabled = !has; });
  if ($('cloudRedoBtn')) {
    $('cloudRedoBtn').disabled = !has;
    $('cloudRedoBtn').title = cloudUsable() ? '用云端视觉模型重新识别' : '用本地 OCR 引擎重新识别（设置里配好云端会改用云端）';
  }
  // 换了笔记就清掉三个卡片的状态字：否则切到还没转换的批次、或打开资料库里另一份笔记，
  // 卡片上还挂着上一轮「N 条建议」，看着像已经跑过。
  const cardId = has ? note.id : null;
  if (cardId !== lastNoteCardId) {
    ['redoState', 'gapState', 'reviewState'].forEach(id => setAiState(id, '', ''));
    lastNoteCardId = cardId;
  }
  if ($('convertBtn')) $('convertBtn').classList.toggle('hidden', has);
  if ($('reconvertBtn')) $('reconvertBtn').classList.toggle('hidden', !has);
  if ($('convHint')) $('convHint').textContent = has
    ? '文字点一下就能改；公式点行尾的小图标改。改完记得「下一步」导出。'
    : '转换完成后，文字点一下就能改；公式点行尾的小图标改。';
  // 转换前就告诉用户「点开始转换后还会接着做两步 AI」，别等进度条弹出来才猜到
  const tipEl = $('autoRefineTip');
  if (tipEl) {
    const on = !!state.autoRefine;
    const ready = CloudOCR.hasCredentials() && state.cloudEnabled;
    tipEl.classList.toggle('hidden', !on);
    tipEl.innerHTML = !on ? ''
      : ready
        ? '<b>点「开始转换」会一次做完：</b>识别文字 → 补全缺失内容 → 检查并纠正错误。后两步逐条列建议，你勾选后才写进笔记。'
        : '<b>点「开始转换」会一次做完：</b>识别文字 → 补全缺失 → 检查错误。后两步需要云端 AI，现在还没配置，转换时只会做本地识别。<a href="#" id="autoRefineCfg" class="link">去设置</a>';
    const a = $('autoRefineCfg');
    if (a) a.addEventListener('click', ev => { ev.preventDefault(); showView('settings'); });
  }
  if (!has) {
    if ($('notePages')) $('notePages').innerHTML = '';
    if ($('noteMeta')) $('noteMeta').textContent = '';
    if ($('noteTitle')) $('noteTitle').value = '';   // 别把上一个批次的标题带过来
    // 第 3 步的导出面板也一起清掉：虽然进不去，但 DOM 里留着上一轮的文件名/可点按钮很容易出事
    if ($('expName')) $('expName').value = '';
    if ($('expSaveBtn')) $('expSaveBtn').disabled = true;
    if ($('expHint')) $('expHint').textContent = '这个批次还没有可导出的笔记，先回第 2 步转换。';
    const b = activeBatch();
    if ($('convBatch')) $('convBatch').textContent = b ? b.name : '当前批次';
    updateWizard();
    return;
  }
  state.currentNoteId = note.id;
  $('noteTitle').value = note.title;
  $('noteMeta').textContent = `${note.pages.length} 页 · ${note.time} · 文字可直接编辑，公式点行尾图标改`;
  const b = activeBatch();
  if ($('convBatch')) $('convBatch').textContent = (b ? b.name : '笔记') + ' · 已转换 ' + note.pages.length + ' 页';
  $('notePages').innerHTML = note.pages.map((p, i) => `
    <div class="note-page" data-page="${i}">
      <div class="np-head"><h3>第 ${i + 1} 页 · ${escapeHtml(p.h)}</h3>${
        p.conf != null ? `<span class="tag${p.conf < 70 ? ' low' : ''}">识别度 ${p.conf}%${p.conf < 70 ? ' · 请重点校对' : ''}</span>` : '<span class="tag">OCR 识别</span>'
      }</div>${
        (p.conf != null && p.conf < 60) ? `<div class="low-hint">本地 OCR 对手写粉笔字识别率低，属正常现象。<button data-goto-cloud>开启云端 AI 识别 ↗</button>可大幅提升准确率。</div>` : ''
      }
      <div class="np-body">
        <img src="${state.keepOriginal ? p.img : p.orig}" data-zoom="${p.img}">
        <div>
          <div class="np-text" data-page="${i}">${renderNoteText(p.text)}</div>
          <div class="np-actions">
            <button data-copy="${i}">复制文本</button>
            <button data-view="${i}">查看原图</button>
            <button data-insck="${i}" title="打开电路图编辑器，画一张新的">＋ 画电路图</button>
            <button data-insgr="${i}" title="打开函数图像编辑器">＋ 函数图像</button>
            <button data-insimg="${i}" title="从图片文件插入波形图 / 已有电路照片">＋ 插入图片</button>
          </div>
        </div>
      </div>
    </div>`).join('');
  updateWizard();
}
function noteFromEl(el) {
  const idx = +el.closest('.np-text').dataset.page;
  const note = currentNote() || state.notes[0];
  return { note, page: note ? note.pages[idx] : null };
}
/* ---------- 电路图编辑器 ---------- */
// 与公式编辑器同构：弹窗改一份临时 net，保存时才写回笔记行。
// 交互：点元件库放置 / 拖元件移动 / 从引脚圆点拖出连线 / 点元件或连线选中改属性。
let ckNet = Circuit.newNet();
let ckCtx = null;          // { pageIdx, line } —— line=-1 表示新增一行
let ckSel = '';            // 选中的元件或连线 id
let ckHist = [], ckFuture = [];
let ckDrag = null;         // { id, dx, dy }
let ckLink = null;         // { part, pin, x, y }

function ckSnapshot() { return JSON.stringify(Circuit.normalize(ckNet)); }
function ckPush() {
  ckHist.push(ckSnapshot());
  if (ckHist.length > 60) ckHist.shift();
  ckFuture.length = 0;
  ckButtons();
}
function ckRestore(s) {
  ckNet = Circuit.normalize(JSON.parse(s));
  if (ckSel && !Circuit.partById(ckNet, ckSel) && !ckNet.wires.some(w => w.id === ckSel)) ckSel = '';
  ckDraw();
}
function ckUndo() {
  if (!ckHist.length) return;
  ckFuture.push(ckSnapshot());
  ckRestore(ckHist.pop());
  ckButtons();
}
function ckRedo() {
  if (!ckFuture.length) return;
  ckHist.push(ckSnapshot());
  ckRestore(ckFuture.pop());
  ckButtons();
}
function ckButtons() {
  const u = $('ckUndo'), r = $('ckRedo');
  if (u) u.disabled = !ckHist.length;
  if (r) r.disabled = !ckFuture.length;
}

function ckPalette() {
  const box = $('ckPalette');
  if (!box) return;
  const en = !!(window.I18N && I18N.getLang && I18N.getLang() === 'en');
  box.innerHTML = Circuit.CATS.map(cat => {
    const keys = Object.keys(Circuit.PARTS).filter(k => Circuit.PARTS[k].cat === cat.id);
    return `<div class="ck-group"><h5>${escapeHtml(cat[en ? 'en' : 'zh'])}</h5><div class="ck-parts">` +
      keys.map(k => {
        const d = Circuit.PARTS[k];
        const preview = `<svg viewBox="-50 -50 100 100" preserveAspectRatio="xMidYMid meet">${d.draw('currentColor', {})}</svg>`;
        return `<button type="button" class="ck-part-key" data-ck-add="${k}" title="${escapeHtml(d.zh)}">${preview}<span>${escapeHtml(d[en ? 'en' : 'zh'])}</span></button>`;
      }).join('') + '</div></div>';
  }).join('');
}

function ckDraw() {
  const cv = $('ckCanvas');
  if (!cv) return;
  cv.innerHTML = Circuit.render(ckNet, { editor: true, selected: ckSel });
  const svg = cv.querySelector('svg');
  if (ckLink) svg.classList.add('linking');
  if (ckLink) {
    // 拖线过程中的橡皮筋
    const from = Circuit.pinPos(Circuit.partById(ckNet, ckLink.part), ckLink.pin);
    if (from) {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', Circuit.wirePath(from, { x: ckLink.x, y: ckLink.y }));
      p.setAttribute('fill', 'none');
      p.setAttribute('stroke', '#2f8a63');
      p.setAttribute('stroke-width', '2');
      p.setAttribute('stroke-dasharray', '5 4');
      p.setAttribute('data-ck-rubber', '1');
      svg.appendChild(p);
    }
  }
  ckProps();
}

function ckProps() {
  const box = $('ckProps');
  if (!box) return;
  const en = !!(window.I18N && I18N.getLang && I18N.getLang() === 'en');
  const p = Circuit.partById(ckNet, ckSel);
  if (p) {
    const d = Circuit.PARTS[p.type];
    box.innerHTML = `<div class="ck-lib-title">${escapeHtml(en ? 'Selected part' : '选中的元件')}</div>` +
      `<div style="font-size:12px;margin-bottom:10px;color:var(--ink3)">${escapeHtml(d.zh)} / ${escapeHtml(d.en)}</div>` +
      `<div class="ck-field"><label>${escapeHtml(en ? 'Reference' : '编号')}</label><input id="ckPLabel" value="${escapeHtml(p.label)}" placeholder="R1"></div>` +
      `<div class="ck-field"><label>${escapeHtml(en ? 'Value' : '参数')}</label><input id="ckPValue" value="${escapeHtml(p.value)}" placeholder="10kΩ"></div>` +
      `<div class="ck-prop-btns">` +
      `<button type="button" data-ck-rot="-90">↺ ${escapeHtml(en ? 'Rotate' : '左转')}</button>` +
      `<button type="button" data-ck-rot="90">↻ ${escapeHtml(en ? 'Rotate' : '右转')}</button>` +
      `<button type="button" class="danger" data-ck-delpart="1">${escapeHtml(en ? 'Delete' : '删除')}</button></div>`;
    return;
  }
  const w = ckNet.wires.find(x => x.id === ckSel);
  if (w) {
    box.innerHTML = `<div class="ck-lib-title">${escapeHtml(en ? 'Selected wire' : '选中的连线')}</div>` +
      `<div class="ck-props ck-empty">${escapeHtml(en ? 'Wire connects two pins.' : '这条线连接两个引脚。')}</div>` +
      `<div class="ck-prop-btns"><button type="button" class="danger" data-ck-delwire="1">${escapeHtml(en ? 'Delete wire' : '删除连线')}</button></div>`;
    return;
  }
  box.innerHTML = `<div class="ck-lib-title">${escapeHtml(en ? 'Properties' : '属性')}</div>` +
    `<div class="ck-empty">${escapeHtml(en ? 'Click a part or wire on the canvas to edit it.' : '点画布上的元件或连线，在这里改编号、参数和旋转。')}<br><br>` +
    escapeHtml(en ? 'Drag from a pin dot to another pin to connect.' : '从元件的圆点拖到另一个圆点即可连线。') + '</div>';
}

function openCircuitEditor(line, pageIdx, net) {
  ckCtx = { line: typeof line === 'number' ? line : -1, page: pageIdx == null ? 0 : pageIdx };
  ckNet = net ? Circuit.normalize(net) : Circuit.newNet();
  ckSel = '';
  ckHist = []; ckFuture = [];
  ckPalette();
  ckDraw();
  ckButtons();
  $('ckOverlay').classList.remove('hidden');
}

function closeCircuitEditor() {
  $('ckOverlay').classList.add('hidden');
  ckLink = null; ckDrag = null;
}

// 画布坐标：客户端坐标 → SVG viewBox 坐标
function ckPoint(e) {
  const svg = $('ckCanvas') && $('ckCanvas').querySelector('svg');
  if (!svg || !svg.getScreenCTM) return { x: 0, y: 0 };
  const pt = svg.createSVGPoint();
  pt.x = e.clientX; pt.y = e.clientY;
  try {
    const q = pt.matrixTransform(svg.getScreenCTM().inverse());
    return { x: Math.max(0, Math.min(Circuit.VB_W, q.x)), y: Math.max(0, Math.min(Circuit.VB_H, q.y)) };
  } catch (err) { return { x: 0, y: 0 }; }
}

function ckAddPart(type) {
  if (!Circuit.PARTS[type]) return;
  ckPush();
  const n = ckNet.parts.length;
  const x = 150 + (n % 6) * 116;
  const y = 130 + Math.floor(n / 6) % 4 * 112;
  const p = Circuit.addPart(ckNet, type, x, y);
  ckSel = p ? p.id : '';
  ckDraw();
}

function ckApply() {
  const ctx = ckCtx;
  const note = currentNote();
  if (!ctx || !note || !note.pages[ctx.page]) { toast('笔记还没准备好'); return; }
  const page = note.pages[ctx.page];
  const lines = page.text.split('\n');
  const marker = Circuit.marker(ckNet);
  if (ctx.line >= 0 && ctx.line < lines.length) lines[ctx.line] = marker;
  else { while (lines.length && !lines[lines.length - 1].trim()) lines.pop(); lines.push(marker); }
  page.text = lines.join('\n');
  saveMeta('notes', state.notes);
  closeCircuitEditor();
  renderNotes();
  toast('电路图已保存到笔记');
}

/* ---------- 函数图像编辑器 ---------- */
let grG = Graph.newGraph();
let grCtx = null;          // { pageIdx, line } —— line=-1 表示新增一行

function grDraw() {
  const box = $('grCanvas');
  if (!box) return;
  box.innerHTML = Graph.render(grG);
  // 校验每条表达式，标出写错的
  const errs = [];
  grG.funcs.forEach(f => {
    try { Graph.validate(f.expr); errs.push(''); }
    catch (e) { errs.push(e.message); }
  });
  const rows = $('grFuncs').querySelectorAll('.gr-fn');
  rows.forEach((row, i) => {
    const inp = row.querySelector('input[type=text]');
    if (inp) inp.classList.toggle('bad', !!errs[i]);
    const err = row.querySelector('.gr-fn-err');
    if (err) err.textContent = errs[i] || '';
  });
  if ($('grStatus')) {
    const nerr = errs.filter(Boolean).length;
    $('grStatus').textContent = nerr
      ? (window.I18N && I18N.getLang && I18N.getLang() === 'en'
          ? nerr + ' function(s) have errors — fix before saving'
          : nerr + ' 条函数有错误，改好再保存')
      : (window.I18N && I18N.getLang && I18N.getLang() === 'en'
          ? 'Preview updated' : '表达式写好后自动预览');
  }
}

function grRenderFuncs() {
  const wrap = $('grFuncs');
  if (!wrap) return;
  const en = !!(window.I18N && I18N.getLang && I18N.getLang() === 'en');
  wrap.innerHTML = grG.funcs.map((f, i) =>
    `<div class="gr-fn" data-gr-i="${i}">` +
      `<div class="gr-fn-top">` +
        `<input type="color" class="gr-fn-dot" value="${f.color}" title="${en ? 'Color' : '颜色'}">` +
        `<input type="text" value="${escapeHtml(f.expr)}" spellcheck="false" autocomplete="off" placeholder="y = f(x)">` +
        `<button type="button" class="gr-fn-x" data-gr-del="${i}" title="${en ? 'Remove' : '删除'}">×</button>` +
      `</div><div class="gr-fn-err no-i18n"></div></div>`).join('');
  // 添加按钮固定一个（在 HTML 里），满 5 条时隐藏
  if ($('grAddFn')) $('grAddFn').style.display = grG.funcs.length < 5 ? '' : 'none';
  // 坐标输入同步
  $('grXmin').value = grG.xmin; $('grXmax').value = grG.xmax;
  $('grYmin').value = grG.ymin; $('grYmax').value = grG.ymax;
  $('grGrid').checked = grG.grid !== false;
  grDraw();
}

function openGraphEditor(line, pageIdx, g) {
  grCtx = { pageIdx: pageIdx, line: line };
  grG = Graph.normalize(g || Graph.newGraph());
  $('grOverlay').classList.remove('hidden');
  grRenderFuncs();
}
function closeGraphEditor() {
  $('grOverlay').classList.add('hidden');
  grCtx = null;
}
function grAddFunc(expr) {
  if (grG.funcs.length >= 5) return;
  grG.funcs.push({ expr: expr || 'x', color: Graph.COLORS[grG.funcs.length % Graph.COLORS.length], visible: true });
  grRenderFuncs();
}
function grApply() {
  if (!grCtx) return;
  // 有表达式写错就不保存
  for (const f of grG.funcs) {
    try { Graph.validate(f.expr); }
    catch (e) { toast((window.I18N && I18N.getLang && I18N.getLang() === 'en'
      ? 'Fix the highlighted function first' : '先把标红的函数改好')); return; }
  }
  const note = currentNote();
  if (!grCtx || !note || !note.pages[grCtx.pageIdx]) { toast('笔记还没准备好'); closeGraphEditor(); return; }
  const page = note.pages[grCtx.pageIdx];
  const lines = String(page.text || '').split('\n');
  const marker = Graph.marker(grG);
  if (grCtx.line >= 0 && grCtx.line < lines.length) lines[grCtx.line] = marker;
  else { while (lines.length && !lines[lines.length - 1].trim()) lines.pop(); lines.push(marker); }
  page.text = lines.join('\n');
  saveMeta('notes', state.notes);
  closeGraphEditor();
  renderNotes();
  toast((window.I18N && I18N.getLang && I18N.getLang() === 'en'
    ? 'Function graph saved' : '函数图像已保存到笔记'));
}

/* ---------- 公式编辑器：源码 + 实时预览 + 符号面板 + 原图对照 ---------- */
// 之前是直接在笔记里改一个 contenteditable 的 LaTeX 源码框：看不见结果、
// 手打 \frac 靠记忆、输错了只能整块重来。改完才知道对不对，这才是"不方便"的根源。
// 现在拆成独立面板：左边源码配符号面板，右边逐行实时预览，旁边摆原图照着抄。
const MATH_PALETTE = [
  { g: '常用', items: [
    { h: '运算与结构' },
    ['^{}', '上标'], ['_{}', '下标'], ['\\frac{}{}', '分数'], ['\\sqrt{}', '根号'],
    ['\\sqrt[n]{}', 'n 次根'], ['\\left(\\right)', '括号'], ['\\left|{}\\right|', '绝对值'],
    ['\\cdot', '乘点'], ['\\times', '×'], ['\\div', '÷'], ['\\pm', '±'], ['\\neq', '≠'],
    ['\\approx', '≈'], ['\\%', '%'], ['!', '阶乘'], ['^{\\circ}', '度'],
    { h: '数集' },
    ['\\mathbb{R}', 'ℝ'], ['\\mathbb{N}', 'ℕ'], ['\\mathbb{Z}', 'ℤ'], ['\\mathbb{Q}', 'ℚ']
  ]},
  // 函数一律写成 \sin{} 这种带空槽的形式：光标会落进花括号里，
  // 直接写 \sin 的话用户接着敲 x 就成了 \sinx（未定义命令，KaTeX 直接报错）。
  // 注意：\arccot / \arcsec / \arccsc KaTeX 没有原生命令，只能用 \operatorname{} 包装，
  // 别改成裸写法，会整条公式报错。
  { g: '函数', items: [
    { h: '三角' },
    ['\\sin{}', 'sin'], ['\\cos{}', 'cos'], ['\\tan{}', 'tan'], ['\\cot{}', 'cot'],
    ['\\sec{}', 'sec'], ['\\csc{}', 'csc'],
    ['\\sin^{2}{}', 'sin²'], ['\\cos^{2}{}', 'cos²'], ['\\tan^{2}{}', 'tan²'],
    ['\\cot^{2}{}', 'cot²'], ['\\sec^{2}{}', 'sec²'], ['\\csc^{2}{}', 'csc²'],
    { h: '反三角' },
    ['\\arcsin{}', 'arcsin'], ['\\arccos{}', 'arccos'], ['\\arctan{}', 'arctan'],
    ['\\operatorname{arccot}{}', 'arccot'], ['\\operatorname{arcsec}{}', 'arcsec'], ['\\operatorname{arccsc}{}', 'arccsc'],
    { h: '双曲' },
    ['\\sinh{}', 'sinh'], ['\\cosh{}', 'cosh'], ['\\tanh{}', 'tanh'], ['\\coth{}', 'coth'],
    { h: '指数与对数' },
    ['\\ln{}', 'ln'], ['\\lg{}', 'lg'], ['\\log_{}{}', 'logₐ'], ['\\log_{}', 'log'], ['e^{}', 'e^'],
    ['\\exp{}', 'exp'], ['\\arg', 'arg'],
    { h: '极限与最值' },
    ['\\max_{}', 'max'], ['\\min_{}', 'min'], ['\\sup', 'sup'], ['\\inf', 'inf'],
    ['\\limsup_{}', 'limsup'], ['\\liminf_{}', 'liminf'],
    ['\\lfloor{}\\rfloor', '⌊⌋'], ['\\lceil{}\\rceil', '⌈⌉'], ['\\deg', 'deg']
  ]},
  { g: '积分求导', items: [
    ['\\int_{}^{}', '定积分'], ['\\int', '不定积分'], ['\\int_{a}^{b} f(x)\\,\\mathrm{d}x', '积分模板'],
    ['\\iint_{}^{}', '二重积分'], ['\\iiint_{}^{}', '三重积分'], ['\\oint_{}', '环路积分'],
    ['\\sum_{i=1}^{n}', '求和'], ['\\prod_{i=1}^{n}', '连乘'], ['\\lim_{x \\to 0}', '极限'],
    ['\\lim_{x \\to \\infty}', '极限∞'], ['\\int_{-\\infty}^{\\infty}', '反常积分'],
    ['\\frac{\\mathrm{d}y}{\\mathrm{d}x}', '导数'], ['\\frac{\\partial z}{\\partial x}', '偏导'],
    ['\\partial', '∂'], ['\\nabla', '∇'], ['\\mathrm{d}x', 'dx'], ['\\infty', '∞'], ['\\Delta x', 'Δx']
  ]},
  { g: '希腊字母', items: [
    { h: '小写' },
    ['\\alpha', 'α'], ['\\beta', 'β'], ['\\gamma', 'γ'], ['\\delta', 'δ'], ['\\varepsilon', 'ε'],
    ['\\zeta', 'ζ'], ['\\eta', 'η'], ['\\theta', 'θ'], ['\\vartheta', 'ϑ'], ['\\lambda', 'λ'], ['\\mu', 'μ'],
    ['\\xi', 'ξ'], ['\\pi', 'π'], ['\\varpi', 'ϖ'], ['\\rho', 'ρ'], ['\\varrho', 'ϱ'], ['\\sigma', 'σ'], ['\\varsigma', 'ς'], ['\\tau', 'τ'],
    ['\\epsilon', 'ϵ'], ['\\varepsilon', 'ε'], ['\\kappa', 'κ'], ['\\nu', 'ν'], ['\\upsilon', 'υ'],
    ['\\varphi', 'φ'], ['\\chi', 'χ'], ['\\psi', 'ψ'], ['\\omega', 'ω'],
    { h: '大写' },
    ['\\Delta', 'Δ'], ['\\Gamma', 'Γ'], ['\\Theta', 'Θ'], ['\\Lambda', 'Λ'], ['\\Pi', 'Π'],
    ['\\Sigma', 'Σ'], ['\\Phi', 'Φ'], ['\\Psi', 'Ψ'], ['\\Xi', 'Ξ'], ['\\Upsilon', 'Υ'], ['\\Omega', 'Ω']
  ]},
  { g: '关系集合', items: [
    { h: '比较' },
    ['\\leq', '≤'], ['\\geq', '≥'], ['\\ll', '≪'], ['\\gg', '≫'], ['\\equiv', '≡'], ['\\sim', '∼'],
    ['\\propto', '∝'], ['\\cong', '≅'], ['\\perp', '⊥'], ['\\parallel', '∥'], ['\\angle', '∠'], ['\\mid', '∣'],
    { h: '集合' },
    ['\\in', '∈'], ['\\notin', '∉'], ['\\subset', '⊂'], ['\\subseteq', '⊆'],
    ['\\supset', '⊃'], ['\\supseteq', '⊇'], ['\\cup', '∪'], ['\\cap', '∩'], ['\\emptyset', '∅'],
    { h: '逻辑与推导' },
    ['\\forall', '∀'], ['\\exists', '∃'], ['\\therefore', '∴'], ['\\Rightarrow', '⇒'],
    ['\\Leftarrow', '⇐'], ['\\Leftrightarrow', '⇔'], ['\\to', '→'], ['\\mapsto', '↦']
  ]},
  { g: '结构', items: [
    { h: '分段与对齐' },
    ['\\begin{cases} & \\\\ & \\end{cases}', '分段函数'],
    ['\\begin{aligned} & \\\\ & \\end{aligned}', '对齐'],
    { h: '矩阵与行列式' },
    ['\\begin{pmatrix} & \\\\ & \\end{pmatrix}', '矩阵'],
    ['\\begin{vmatrix} & \\\\ & \\end{vmatrix}', '行列式'],
    ['\\begin{vmatrix} a & b \\\\ c & d \\end{vmatrix}', '2×2 行列式'],
    ['\\begin{vmatrix} a & b & c \\\\ d & e & f \\\\ g & h & i \\end{vmatrix}', '3×3 行列式'],
    ['\\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}', '方括号矩阵'],
    ['\\begin{array}{cc} x & y \\\\ 1 & 2 \\end{array}', '表格'],
    { h: '其他结构' },
    ['\\binom{}{}', '组合数'],
    ['\\overline{}', '上划线'], ['\\underline{}', '下划线'], ['\\vec{}', '向量'], ['\\overrightarrow{AB}', '方向向量'],
    ['\\hat{}', '帽子'], ['\\dot{}', '一阶导'], ['\\ddot{}', '二阶导'], ['\\bar{}', '平均'],
    ['\\underbrace{}_{}', '下方括号'], ['\\overset{}{}', '上方标'],
    ['\\text{}', '文字'], ['\\\\', '换行'], ['\\quad', '空格']
  ]},
  { g: '电子电路', items: [
    { h: '模拟电路' },
    ['\\Omega', 'Ω'], ['\\omega', 'ω'], ['\\tau', 'τ'], ['\\beta', 'β'],
    ['A_{v}', '电压增益 Aᵥ'], ['\\frac{V_{o}}{V_{i}}', '增益 Vo/Vi'],
    ['H(s)=\\frac{V_{o}(s)}{V_{i}(s)}', '传递函数'],
    ['V_{BE}', 'V_BE'], ['V_{CC}', 'V_CC'], ['I_{C}', 'I_C'],
    ['g_{m}', '跨导 gm'], ['R_{in}', '输入电阻'], ['R_{f}', '反馈电阻'],
    ['\\frac{1}{j\\omega C}', '容抗'], ['j\\omega L', '感抗'],
    ['20\\lg{}', '分贝 20lg'], ['\\mathrm{dB}', 'dB'], ['\\angle{}', '相位角'],
    { h: '数字电路' },
    ['\\land', '与 ∧'], ['\\lor', '或 ∨'], ['\\neg{}', '非 ¬'],
    ['\\oplus', '异或 ⊕'], ['\\odot', '同或 ⊙'],
    ['\\uparrow', '与非 ↑'], ['\\downarrow', '或非 ↓'],
    ['\\bar{}', '变量取反'], ['\\overline{A+B}', '与非式'],
    ['\\begin{array}{c|c} A & B \\\\ 0 & 0 \\\\ 0 & 1 \\end{array}', '真值表'],
    ['\\begin{array}{cccc} & & & \\\\ & & & \\\\ & & & \\\\ & & & \\end{array}', '卡诺图'],
    ['A \\xrightarrow{B} C', '状态转移']
  ]}
];

// 严格渲染：解析失败要拿到**错误信息**给用户看，而不是静默变成红字或空白
// display=true 用于独占一行的展示公式；面板里的片段用 inline，省纵向空间
function tryLatex(src, display) {
  const dm = display !== false;
  try {
    return { ok: true, html: katex.renderToString(src, { throwOnError: true, displayMode: dm, strict: false, trust: false }) };
  } catch (e) {
    const msg = String((e && e.message) || e).replace(/^KaTeX parse error:\s*/i, '');
    // 第二次机会：先按项目规则清洗（\mathbf{d}→\mathrm{d}、去 \displaystyle 之类）
    const t = tidyLatex(src);
    if (t && t !== src) {
      try { return { ok: true, html: katex.renderToString(t, { throwOnError: true, displayMode: dm, strict: false }), auto: true }; } catch (e2) {}
    }
    return { ok: false, err: msg };
  }
}

// 面板里的「原 / 改」片段渲染。
// 模型给的片段几乎总是带着 $...$，直接把 $ 丢给 KaTeX 会报
// "Can't use function '$' in math mode"（KaTeX 不支持 $ 定界符），
// 于是整条降级成纯文本 —— 用户看到的就是一堆带美元符号的源码。
function snippetHtml(s) {
  const t = String(s == null ? '' : s).trim();
  if (!t) return '';
  const wrap = html => `<span class="rv-tex">${html}</span>`;
  // 1) 整段就是一个 $...$ / $$...$$
  const whole = t.match(/^\$\$([\s\S]+)\$\$$/) || t.match(/^\$([^$]+)\$$/);
  if (whole) {
    const p = tryLatex(whole[1], false);
    if (p.ok) return wrap(p.html);
  }
  // 2) 句子里夹 $...$（"13题：$...$"）
  if (/\$[^$]+\$/.test(t)) {
    const tex = inlineToLatex(t);
    if (tex) {
      const p = tryLatex(tex, false);
      if (p.ok) return wrap(p.html);
    }
  }
  // 3) 裸 LaTeX，没有中文
  if (!/[\u4e00-\u9fa5]/.test(t) && /\\[a-zA-Z]{2,}/.test(t)) {
    const p = tryLatex(t, false);
    if (p.ok) return wrap(p.html);
  }
  // 都失败：LaTeX 片段就别把 $ 定界符露给用户；普通文字里的 $ 原样留着
  const plain = /\\[a-zA-Z]{2,}/.test(t) ? t.replace(/\$+/g, '') : t;
  return `<span class="rv-plain">${escapeHtml(plain)}</span>`;
}

// 归一化后比对用：去掉 $ 和空白，大小写无关
function normForMatch(s) {
  return String(s || '').replace(/\$/g, '').replace(/\s+/g, '').toLowerCase();
}
// 最长公共子串长度（滚动数组，只留一维）
function lcsLen(a, b) {
  if (!a || !b) return 0;
  const prev = new Array(b.length + 1).fill(0);
  let best = 0;
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      if (a[i - 1] === b[j - 1]) {
        prev[j] = diag + 1;
        if (prev[j] > best) best = prev[j];
      } else prev[j] = 0;
      diag = up;
    }
  }
  return best;
}
// 模型给的「原文」常常不是逐字复制，而是它自己重写过的式子（把好几行拼成一行、
// 或者把被遮住的部分也补了进去）。这种片段在笔记里必然找不到，但它说的往往是
// 某一行。这里在行级别找一次最像的：要求这一行几乎整行都出现在片段里。
function nearestLine(text, frag) {
  const a = normForMatch(frag);
  if (a.length < 6) return null;
  const lines = String(text || '').split('\n');
  let best = null;
  lines.forEach((ln, idx) => {
    const b = normForMatch(ln);
    if (b.length < 6) return;
    const n = lcsLen(a, b);
    if (n < 8) return;
    const score = n / b.length;
    if (score < 0.7) return;
    if (!best || score > best.score || (score === best.score && n > best.len)) {
      best = { idx: idx, line: ln, score: score, len: n };
    }
  });
  return best;
}

function renderMathPalette() {
  $('mathTabs').innerHTML = MATH_PALETTE.map((grp, i) =>
    `<button class="mc-tab${i === mathTab ? ' on' : ''}" data-mtab="${i}">${grp.g}</button>`).join('');
  const grp = MATH_PALETTE[mathTab] || MATH_PALETTE[0];
  // {h:'…'} 是分组小标题（占满一整行，只作视觉分隔），其余 [tex,label] 是按键
  $('mathGrid').innerHTML = grp.items.map(it => it.h
    ? `<div class="mc-sub">${escapeHtml(it.h)}</div>`
    : `<button class="mc-key" data-snip="${escapeHtml(it[0])}" title="${escapeHtml(it[0])}">${escapeHtml(it[1])}</button>`
  ).join('');
}

/* ---------- 可视化编辑：公式本身就是输入框 ---------- */
// 设计取舍：不再给用户看 LaTeX。改公式时人脑子里想的是"这个 ∫ 的上限是 1 不是 e"，
// 而不是"\int_{e}^{1} 少了个花括号"。所以纸面上只放渲染结果，键盘输入由一个
// 透明的 textarea 接住（这样原生光标、选区、输入法、撤销全都不用自己实现）。
// 唯一要自己算的是 caret 的位置：KaTeX 输出里没有能放 caret 的锚点，
// 只能把 0..i 的前缀单独渲染一次、量宽度 —— 那就是第 i 个字符的左边界。
let mEdit = null;        // { page, from, to, rows:[], cur }
let mathTab = 0;

// 光标能停的位置，按 token 走（命令 / 转义 / 空格 / 单个字符）。
// 按字符走的话一根方向键要按七八下才挪过一个 \mathrm。
function mStops(src) {
  const out = [0];
  const re = /\\[a-zA-Z]+|\\.|\s+|[\s\S]/g;
  let m;
  const s = String(src || '');
  while ((m = re.exec(s))) { out.push(m.index + m[0].length); if (m[0] === '') re.lastIndex++; }
  return out;
}

// 输入过程中的前缀基本都不是合法 LaTeX（`\frac{`、`x^`、`\fra`）。
// 这里把它补成一个能渲染的形状，再交给 KaTeX 量宽度。
function mPrefixCands(src, i) {
  let s = String(src || '').slice(0, i);
  s = s.replace(/\\[a-zA-Z]*$/, '');
  const open = Math.max(0, (s.match(/\{/g) || []).length - (s.match(/\}/g) || []).length);
  const base = s + '}'.repeat(open);
  return [base, base + '{}', base + '{}{}', base + '{}{}{}'];
}

// 渲染一行（宽严并济：先按原样，再按"差一点就合法"的几种补法）
function mRender(src) {
  // 纸面上永远不该出现 $ 定界符：KaTeX 不认它，残留一个就是整行
  // "Can't use function '$' in math mode" 的英文报错，糊在公式原来的位置上。
  const raw = String(src == null ? '' : src).replace(/(?<!\\)\$/g, '');
  if (!raw.trim()) return { ok: true, html: '' };
  let cut = raw.replace(/\\[a-zA-Z]*$/, '');
  const open = Math.max(0, (cut.match(/\{/g) || []).length - (cut.match(/\}/g) || []).length);
  const base = cut + '}'.repeat(open);
  const cands = [raw, tidyLatex(raw), base, base + '{}', base + '{}{}', base + '{}{}{}'];
  let err = '';
  for (let n = 0; n < cands.length; n++) {
    const t = String(cands[n] || '').trim();
    if (!t) continue;
    try {
      return {
        ok: true, exact: n === 0,
        html: katex.renderToString('\\displaystyle ' + t, { throwOnError: true, displayMode: false, strict: false, trust: false })
      };
    } catch (e) {
      if (!err) err = String((e && e.message) || e).replace(/^KaTeX parse error:\s*/i, '');
    }
  }
  return { ok: false, err: err };
}

// 前缀宽度（相对 .me-tex 的 padding box 左边）。量不出来就返回 null，由调用方沿用上一个值。
function mX(tex, src, i, pad) {
  if (!i) return 0;
  let m = tex.querySelector('.me-measure');
  if (!m) { m = document.createElement('span'); m.className = 'me-measure'; tex.appendChild(m); }
  m.style.left = (pad || 0) + 'px';
  for (const c of mPrefixCands(src, i)) {
    // 空前缀不能真去渲染：KaTeX 会把孤零零的 \displaystyle 当成普通文字排出来，
    // 宽度变成几十像素，光标就会凭空跳到中间
    if (!String(c).trim()) return 0;
    let html;
    try {
      html = katex.renderToString('\\displaystyle ' + c, { throwOnError: true, displayMode: false, strict: false, trust: false });
    } catch (e) { continue; }
    m.innerHTML = html;
    return m.getBoundingClientRect().width;
  }
  return null;
}

// KaTeX 的报错是给开发者看的英文长句（"Can't use function '$' in math mode at position 15: …"），
// 直接糊在纸面上又长又吓人。这里只留一句人话，原文塞进 title，想查的时候鼠标一放就能看。
function mathErrText(msg) {
  const s = String(msg || '');
  const und = s.match(/Undefined control sequence:?\s*(\\[a-zA-Z]+)/i);
  if (und) return `认不出 ${und[1]} 这个写法`;
  const pos = s.match(/at position (\d+)/i);
  if (pos) return `第 ${+pos[1] + 1} 个字符附近写坏了`;
  return s.length > 28 ? '这行的写法还没写完' : s;
}

function mRenderRows() {
  if (!mEdit) return { html: '', bad: [] };
  const bad = [];
  const ta = $('mathType');
  const html = mEdit.rows.map((r, i) => {
    const isCur = i === mEdit.cur;
    const res = mRender(r);
    // 正在这一行末尾打字时，`\frac{` 这种半截写法是正常的中间状态，
    // 不能每敲一个字符就标黄。光标一离开行末（或换了行），还补不全才算错。
    const typingTail = isCur && ta && (ta.selectionStart || 0) >= String(r).length;
    // res.ok 但 exact=false 说明是靠补括号才渲染出来的——也在提示之列
    if (!res.exact && !typingTail) bad.push(i + 1);
    let body;
    if (!String(r).trim()) {
      body = `<div class="me-empty">${isCur ? '直接打字，或用下面的符号开始写' : '点这里写公式'}</div>`;
    } else if (res.ok) {
      body = `<div class="me-render">${res.html}</div>`;
    } else {
      // 语法崩了也要让人看到"现在的样子"：退而求其次显示最近一次能渲染的形状
      const fallback = mRender(String(r).replace(/\\[a-zA-Z]*$/, ''));
      body = (fallback.ok && fallback.html ? `<div class="me-render">${fallback.html}</div>` : '') +
        `<div class="me-err" title="${escapeHtml(res.err || '')}">${escapeHtml(mathErrText(res.err))}</div>`;
    }
    return `<div class="me-row${isCur ? ' editing' : ''}${(!res.exact && !typingTail) ? ' bad' : ''}" data-row="${i}">
      <span class="me-no">${i + 1}</span>
      <div class="me-tex">${body}${(!res.exact && !typingTail) ? '<span class="me-fix">已自动补全</span>' : ''}<span class="me-sel"></span><i class="me-caret"></i></div>
    </div>`;
  }).join('');
  return { html, bad };
}

function renderMathEditor() {
  if (!mEdit) return;
  const { html, bad } = mRenderRows();
  $('mathPaper').innerHTML = html || `<div class="me-row editing" data-row="0"><span class="me-no">1</span><div class="me-tex"><div class="me-empty">直接打字，或用下面的符号开始写</div><span class="me-sel"></span><i class="me-caret"></i></div></div>`;
  paintCaret();
  const hint = $('mathHint');
  if (hint) {
    hint.textContent = bad.length
      ? `第 ${bad.join('、')} 行还有没写完的括号或参数（不影响保存其他行）`
      : (mEdit.shell ? '这行是「文字 + 公式」，改的只是公式，前后的字会原样保留'
                     : '点公式里的位置就能改 · 符号面板点一下就插到光标处 · Ctrl+Enter 保存');
    hint.classList.toggle('warn', bad.length > 0);
  }
}

// 自绘光标：位置 = 前缀宽度；落在空槽 {} 里时画成虚线小方框，让人知道"这里缺东西"
function paintCaret() {
  if (!mEdit) return;
  const ta = $('mathType');
  const rowEl = document.querySelector('#mathPaper .me-row.editing');
  const tex = rowEl && rowEl.querySelector('.me-tex');
  if (!tex || !ta) return;
  const src = mEdit.rows[mEdit.cur] || '';
  const pad = parseFloat(getComputedStyle(tex).paddingLeft) || 0;
  const s = Math.min(ta.selectionStart == null ? src.length : ta.selectionStart, src.length);
  const e = Math.min(ta.selectionEnd == null ? s : ta.selectionEnd, src.length);
  const x0 = mX(tex, src, s, pad);
  const x1 = e > s ? mX(tex, src, e, pad) : x0;
  if (x0 == null) return;
  const caret = tex.querySelector('.me-caret');
  const selEl = tex.querySelector('.me-sel');
  if (selEl) {
    if (x1 != null && e > s) {
      selEl.style.display = 'block';
      selEl.style.left = (pad + x0) + 'px';
      selEl.style.width = Math.max(3, x1 - x0) + 'px';
    } else selEl.style.display = 'none';
  }
  const atSlot = src.charAt(s) === '}' && src.charAt(s - 1) === '{';
  if (caret) {
    caret.classList.toggle('slot', atSlot);
    caret.style.left = (pad + x0 - 1) + 'px';
    caret.style.display = e > s ? 'none' : 'block';
  }
  // 长公式：让 caret 滚进可视区；同时把透明输入框挪到 caret 处，输入法候选窗才不会飘到左上角
  const render = tex.querySelector('.me-render');
  if (render && render.scrollWidth > render.clientWidth + 2) {
    const x = pad + x0;
    if (x < render.scrollLeft + 14) render.scrollLeft = Math.max(0, x - 30);
    else if (x > render.scrollLeft + render.clientWidth - 14) render.scrollLeft = x - render.clientWidth + 30;
  }
  const card = document.querySelector('.math-card');
  if (card) {
    const tr = tex.getBoundingClientRect(), cr = card.getBoundingClientRect();
    ta.style.left = Math.round(tr.left - cr.left + pad + x0) + 'px';
    ta.style.top = Math.round(tr.top - cr.top) + 'px';
  }
}

function mActivate(idx, caret) {
  if (!mEdit) return;
  const ta = $('mathType');
  mEdit.cur = Math.max(0, Math.min(idx, mEdit.rows.length - 1));
  ta.value = mEdit.rows[mEdit.cur] || '';
  renderMathEditor();
  const src = mEdit.rows[mEdit.cur] || '';
  const pos = caret == null ? src.length : Math.max(0, Math.min(caret, src.length));
  try { ta.focus({ preventScroll: true }); } catch (e) { ta.focus(); }
  ta.setSelectionRange(pos, pos);
  syncSrcBox();
  paintCaret();
}

function syncSrcBox() {
  const box = $('mathSrc');
  if (!mEdit || !box || box.classList.contains('hidden')) return;
  box.value = mEdit.rows.join('\n');
}

// 点哪儿，光标就到哪儿：把所有 token 边界量一遍，取最近的那个
function mCaretFromX(tex, clientX) {
  if (!tex || !mEdit) return 0;
  const src = mEdit.rows[mEdit.cur] || '';
  const pad = parseFloat(getComputedStyle(tex).paddingLeft) || 0;
  const render = tex.querySelector('.me-render');
  const x = clientX - tex.getBoundingClientRect().left - pad + (render ? render.scrollLeft : 0);
  let best = 0, bd = Infinity, lastX = 0;
  for (const i of mStops(src)) {
    const px = mX(tex, src, i, pad);
    if (px == null) continue;
    lastX = px;
    const d = Math.abs(px - x);
    if (d < bd) { bd = d; best = i; }
  }
  // 点在这一行右侧空白处：放到末尾
  if (x > lastX + 8) best = src.length;
  return best;
}

function mSplitRow() {
  if (!mEdit) return;
  const ta = $('mathType');
  const v = ta.value || '';
  const s = ta.selectionStart || 0, e = ta.selectionEnd || 0;
  const left = v.slice(0, s), right = v.slice(e);
  mEdit.rows.splice(mEdit.cur, 1, left, right);
  mActivate(mEdit.cur + 1, 0);
}

function mMergePrev() {
  if (!mEdit || mEdit.cur === 0) return;
  const i = mEdit.cur;
  const prev = mEdit.rows[i - 1] || '', cur = mEdit.rows[i] || '';
  mEdit.rows.splice(i - 1, 2, prev + cur);
  mActivate(i - 1, prev.length);
}

// 编辑器里的一行：只留公式本体，定界符一个不留。
// 平衡的 $…$ / $$…$$ 先剥壳；剩下的 $ 一律删掉——KaTeX 不认定界符，
// 留着就是整行 "Can't use function '$'" 报错（用户截图里就是这个）。
function editorRowSrc(line) {
  let t = String(line == null ? '' : line).trim();
  const w = wrapInfo(t) || wrapInfo(t.replace(/\s*\n\s*/g, ' '));
  if (w) t = w.body;
  else t = trimMathDelims(t);
  return t.replace(/(?<!\\)\$/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
}

function openMathEditor(el) {
  const { page } = noteFromEl(el);
  if (!page) return;
  const from = +el.dataset.line;
  const to = (el.dataset.to != null && el.dataset.to !== '') ? +el.dataset.to : from;
  const raw = page.text.split('\n').slice(from, to + 1);
  // 文字夹公式的行（"13题：$…$"）：编辑时只动公式，前后的字原样留着。
  // 不然整行塞进 KaTeX，中文一变红字，用户改完还得自己把字补回去。
  let shell = null, body = null;
  if (el.dataset.inline === '1') {
    const m = String(raw[0] || '').match(/^(.*?)\$([^$]+)\$(.*)$/);
    if (m) { shell = { pre: m[1], post: m[3] }; body = m[2].trim(); }
  }
  // 按显示的样子取行：纸面上是一行，编辑器里就该是一行。
  // 直接按 \n 切会把"$$…$$"这种跨两行写的公式拆成两条，改完一保存结构就变了；
  // 公式里的换行本来就等价于空格，摊平不会改变它的意思。
  let rows = body != null
    ? [tidyLatex(body)]
    : flattenMath(editorRowSrc(raw.join('\n')))
      .map(r => r.replace(/\s*\n\s*/g, ' ').replace(/[ \t]{2,}/g, ' ').trim())
      .filter(r => r);
  if (!rows.length) rows.push('');
  mEdit = { page: page, from: from, to: to, rows: rows, cur: 0, shell: shell };
  const img = $('mathRefImg');
  img.src = page.img || page.orig || '';
  $('mathRef').classList.toggle('hidden', !img.getAttribute('src'));
  $('mathSrc').classList.add('hidden');
  $('mathSrcToggle').textContent = '显示 LaTeX 源码';
  $('mathOverlay').classList.remove('hidden');
  renderMathPalette();
  mActivate(0, null);
}

function closeMathEditor() {
  $('mathOverlay').classList.add('hidden');
  mEdit = null;
}

function insertSnippet(tpl) {
  if (!mEdit) return;
  const ta = $('mathType');
  const s = ta.selectionStart || 0, e = ta.selectionEnd || 0;
  const sel = ta.value.slice(s, e);
  let out = tpl;
  // 选中内容时把它塞进模板的第一个空槽：选中 x 再点根号 → \sqrt{x}
  if (sel) {
    const k = out.indexOf('{}');
    // 花括号要自己补回来：直接拿 sel 替换掉 "{}" 会得到 \sqrta+b 这种废公式
    if (k >= 0) out = out.slice(0, k) + '{' + sel + '}' + out.slice(k + 2);
  }
  ta.setRangeText(out, s, e, 'end');
  const slot = out.indexOf('{}');
  const pos = slot >= 0 ? s + slot + 1 : s + out.length;
  mEdit.rows[mEdit.cur] = ta.value;
  renderMathEditor();
  syncSrcBox();
  ta.focus({ preventScroll: true });
  ta.setSelectionRange(pos, pos);
  paintCaret();
}

// Tab 在 {} 之间跳（比用鼠标点来点去找位置快得多）
function jumpSlot(dir) {
  if (!mEdit) return;
  const ta = $('mathType');
  const v = ta.value, cur = ta.selectionStart || 0;
  let i = -1;
  if (dir > 0) {
    i = v.indexOf('{}', cur);
    if (i < 0) i = v.indexOf('{}', 0);
  } else {
    i = v.lastIndexOf('{}', Math.max(0, cur - 1));
    if (i < 0) i = v.lastIndexOf('{}');
  }
  if (i >= 0) { ta.setSelectionRange(i + 1, i + 1); paintCaret(); }
}

function applyMathEdit() {
  const ctx = mEdit;
  if (!ctx) return;
  const ta = $('mathType');
  if (ta && ta.value != null) ctx.rows[ctx.cur] = ta.value;
  const rows = ctx.rows.map(r => tidyLatex(editorRowSrc(r))).filter(r => r);
  const lines = ctx.page.text.split('\n');
  let repl;
  if (ctx.shell) {
    // 文字夹公式：把公式塞回原来的 $…$ 里，前后的字一个不动
    const pre = ctx.shell.pre, post = ctx.shell.post;
    repl = rows.length === 1
      ? [pre + '$' + rows[0] + '$' + post]
      : [pre].concat(rows.map(r => '$$' + r + '$$'), [post]).filter((s, i, a) => s.trim() || (i > 0 && i < a.length - 1));
  } else {
    repl = rows.map(r => '$$' + r + '$$');
  }
  lines.splice(ctx.from, ctx.to - ctx.from + 1, ...repl);
  ctx.page.text = normalizeMathText(lines.join('\n'));
  saveMeta('notes', state.notes);
  closeMathEditor();
  renderNotes();
  toast(rows.length ? '公式已更新' : '公式已删除');
}

function openViewer(src) { $('viewerImg').src = src; $('viewer').classList.remove('hidden'); }

/* ============ 云端高精度重识别 ============ */
function cloudStatus(text, cls) {
  const el = $('cloudStatus'); if (!el) return;
  el.textContent = text; el.className = 'cloud-status' + (cls ? ' ' + cls : '');
}
async function testCloudConnection() {
  const apiKey = $('cloudApiKey').value.trim();
  const model = $('cloudModel').value.trim();
  const endpoint = $('cloudEndpoint').value.trim();
  CloudOCR.saveConfig({ apiKey, model, endpoint });
  if (!apiKey) { cloudStatus('请先填 API Key', 'err'); return; }
  cloudStatus('连接中…');
  try {
    const r = await CloudOCR.testConnection();
    // 让模型读一张写着 TEST 123 的小图：能读出来才说明视觉通道真的通了，不只是密钥有效
    const seen = (r && r.reply) ? r.reply.replace(/\s+/g, '') : '';
    if (seen) {
      cloudStatus('✓ 连接成功（模型读到「' + seen + '」）', 'ok');
      toast('云端连接成功，模型读到「' + seen + '」');
    } else {
      cloudStatus('✓ 连接成功', 'ok');
      toast('云端连接成功');
    }
  } catch (e) {
    cloudStatus('✗ ' + e.message, 'err');
    toast('连接失败：' + e.message, 5000);
  }
}
// 云端结果的质量分。之前只数「?」的占比，模型一个问号都不打就给 100%，
// 而页面上明明有 7 条公式渲染失败——分数虚高比没分数更误导人。
// 现在按"实际问题"扣：公式解析失败、占位文本、截断、控制字符、过短。
function mathHealth(text) {
  let math = 0, bad = 0;
  const examples = [];
  mathBlocks(text).forEach(b => {
    if (b.t !== 'math') return;
    b.rows.forEach(r => {
      math++;
      if (!latexToHtml(r, true)) { bad++; if (examples.length < 3) examples.push(r.slice(0, 60)); }
    });
  });
  return { math, bad, examples };
}
function isPlaceholderText(text) {
  const t = String(text || '').replace(/\s/g, '');
  return !t || /^（?识别失败/.test(t) || /^点击文本手动输入/.test(t) || t === '?';
}
function cloudQuality(text) {
  const raw = String(text || '');
  const body = raw.replace(/\s/g, '');
  if (isPlaceholderText(raw)) return 0;
  let q = 99;
  // 模型被要求"不确定就标 ?"，问号占比高说明它自己也没把握
  const qm = (body.match(/[?？]/g) || []).length;
  q -= Math.min(30, Math.round((qm / Math.max(body.length, 1)) * 260));
  const h = mathHealth(raw);
  if (h.math) q -= Math.round((h.bad / h.math) * 45);
  const junk = (body.match(/[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F]/g) || []).length;
  q -= Math.min(15, junk * 3);
  if (/被截断|输出达到长度上限|内容不完整/.test(raw)) q -= 12;
  if (body.length < 12) q -= 20;
  return Math.max(30, Math.min(99, Math.round(q)));
}
// 三个并列功能里的「重识别」：配了云端就用云端，没配就用本地引擎重跑一遍，
// 这样按钮不会因为"没填密钥"变成死的——本地识别也确实是"重新识别"。
function setAiState(id, text, cls) {
  const el = $(id);
  if (!el) return;
  el.textContent = text || '';
  el.className = 'ai-state' + (cls ? ' ' + cls : '');
}
async function redoNote() {
  const n = currentNote();
  if (!n) return toast('还没有可识别的笔记');
  if (cloudUsable()) return cloudRedoNote();
  if (!confirm(`用本地引擎重新识别这 ${n.pages.length} 页？\n原来的文字和公式会被新结果覆盖。`)) return;
  showProgress('本地重新识别');
  try {
    setProgStep(0);
    updateProgress(4, '加载本地引擎…');
    await initLocalEngine(msg => updateProgress(8, msg));
    let ok = 0, fail = 0;
    for (let i = 0; i < n.pages.length; i++) {
      if (state.cancelled) throw new Error('cancelled');
      const p = n.pages[i];
      setProgStep(2);
      updateProgress(Math.round((i / n.pages.length) * 100), `识别第 ${i + 1}/${n.pages.length} 页…`);
      const r = await recognizePage(p, {});
      if (r.text) {
        p.text = r.text; p.conf = r.conf;
        p.h = titleFromText(r.text, i + 1);
        ok++;
      } else fail++;
      updateProgress(Math.round(((i + 1) / n.pages.length) * 100), `已完成 ${i + 1}/${n.pages.length}`);
    }
    await saveMeta('notes', state.notes);
    hideProgress(); renderNotes(); renderLibrary();
    setAiState('redoState', fail ? `本地重识别 ${ok} 页，${fail} 页失败` : `本地重识别 ${ok} 页`, fail ? 'err' : 'ok');
    if (ok) toast(`本地重新识别完成，更新 ${ok} 页`);
    else toast('本地引擎没有识别出文字，建议改用云端识别', 6000);
  } catch (e) {
    hideProgress();
    if (e.message === 'cancelled') { toast('已取消'); return; }
    console.error(e);
    setAiState('redoState', '识别失败', 'err');
    toast('重新识别失败：' + convErrorHint(e), 6000);
  }
}

async function cloudRedoNote() {
  const n = currentNote(); if (!n) return;
  if (!CloudOCR.hasCredentials()) {
    toast('请先在设置里配置云端 AI 识别');
    switchTab('settings');
    return;
  }
  const cfg = CloudOCR.getConfig();
  // 浏览器里用不允许跨域的服务商是必失败的，提前说清楚，别让人白等
  if (!CloudOCR.hasProxy() && cfg.preset && cfg.preset.cors === false) {
    toast('「' + cfg.preset.name + '」不允许浏览器直连，请改选硅基流动或阿里百炼', 5000);
    switchTab('settings');
    return;
  }
  const provider = cfg.preset.name;
  const modeTip = state.cloudBands ? '（长板书会自动切段精读）' : '';
  if (!confirm('用视觉大模型重新识别当前笔记的全部 ' + n.pages.length + ' 页' + modeTip + '？\n照片会发送给「' + provider + '」处理，原识别结果将被替换。')) return;
  showProgress('云端 AI 识别中');
  try {
    let ok = 0, lastErr = null;
    for (let i = 0; i < n.pages.length; i++) {
      if (state.cancelled) throw new Error('cancelled');
      const p = n.pages[i];
      setProgStep(1);
      updateProgress(Math.round((i / n.pages.length) * 100), `准备第 ${i + 1}/${n.pages.length} 页…`);
      try {
        setProgStep(2);
        const r = await recognizePage(p, {
          forceCloud: true,
          onNote: msg => updateProgress(
            Math.round(((i + 0.5) / n.pages.length) * 100),
            `第 ${i + 1}/${n.pages.length} 页 · ${msg}`)
        });
        if (r.text) {
          p.text = r.text;
          p.conf = r.conf;
          // 页标题跟着新文本走：之前重识别后正文换了、页头还是旧的第一行
          p.h = titleFromText(r.text, i + 1);
          ok++;
        } else { lastErr = r.error || null; }
      } catch (e) { lastErr = e; console.warn('cloud recognize page failed', i, e); }
      updateProgress(Math.round(((i + 1) / n.pages.length) * 100), `已完成 ${i + 1}/${n.pages.length}`);
    }
    // 上一次全失败时留下的占位标题（"识别失败，请点击文本手动输入"）现在该换掉了
    if (ok && (!n.title || /识别失败|手动输入|未命名/.test(n.title))) {
      n.title = firstTitle(n.pages) || n.title || '未命名笔记';
      $('noteTitle').value = n.title;
    }
    await saveMeta('notes', state.notes);
    hideProgress(); renderNotes();
    setAiState('redoState', ok ? `云端重识别 ${ok} 页` : '云端返回空结果', ok ? 'ok' : 'err');
    if (ok) toast(`云端识别完成，已更新 ${ok} 页`);
    else toast('识别失败：' + (lastErr ? lastErr.message : '未知原因'), 6000);
  } catch (e) {
    hideProgress();
    if (e.message !== 'cancelled') { console.error(e); toast('云端识别失败：' + e.message, 6000); }
    else toast('已取消');
  }
}

/* ============ AI 补全缺失 / 检错修正 ============ */
// 这两个功能都遵守同一条原则：**只给建议，不偷偷改**。
// 模型输出的是"原文片段 → 改后片段"，界面上逐条列出来，用户勾哪条才改哪条。
// 这样即使模型编了内容，也不会污染已经核对过的笔记。

function aiReady() {
  if (!CloudOCR.hasCredentials()) {
    toast('请先在设置里配置云端 AI');
    switchTab('settings');
    return false;
  }
  const cfg = CloudOCR.getConfig();
  if (!CloudOCR.hasProxy() && cfg.preset && cfg.preset.cors === false) {
    toast('「' + cfg.preset.name + '」不允许浏览器直连，请改选硅基流动或阿里百炼', 5000);
    switchTab('settings');
    return false;
  }
  if (!state.cloudEnabled) {
    // 不用强制用户去勾开关：他能点这个按钮，本来就是想用云端
    state.cloudEnabled = true;
    const cb = $('optCloudEnabled');
    if (cb) cb.checked = true;
    saveMeta('optCloudEnabled', true);
    const fields = $('cloudFields');
    if (fields) fields.classList.remove('hidden');
  }
  return true;
}

function escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// 全角/半角等价表：模型抄「例1」时常写成「例１」，抄「(1)」写成「（1）」。
// 只在对不上的兜底匹配里放宽，命中后仍然用「改后」片段整体替换，不会改动别处。
const CHAR_EQUIV = {
  '0': '0０', '1': '1１', '2': '2２', '3': '3３', '4': '4４', '5': '5５', '6': '6６', '7': '7７', '8': '8８', '9': '9９',
  ':': ':：', ',': ',，', '(': '(（', ')': ')）', ';': ';；', '!': '!！', '?': '?？', '=': '=＝', '+': '+＋', '-': '-－',
  '<': '<＜', '>': '>＞'
};
function eqCharClass(c) {
  const set = CHAR_EQUIV[c];
  if (set) return '[' + set.split('').map(escRe).join('') + ']';
  // 反向：全角字符也要能匹配到半角
  for (const k in CHAR_EQUIV) {
    if (CHAR_EQUIV[k].indexOf(c) > 0) return '[' + CHAR_EQUIV[k].split('').map(escRe).join('') + ']';
  }
  return escRe(c);
}

// 在文本里找一段片段。先精确匹配；对不上再放宽空白与全半角差异逐字找。
// 模型抄原文时经常会漏掉空格、把全角数字写成半角，卡死在精确匹配就白跑了。
function findLoose(text, from) {
  const src = String(text == null ? '' : text);
  const f = String(from == null ? '' : from);
  if (!f) return null;
  const i = src.indexOf(f);
  if (i >= 0) return { index: i, length: f.length };
  const chars = Array.from(f.replace(/\s+/g, ''));
  if (!chars.length) return null;
  let re;
  try { re = new RegExp(chars.map(eqCharClass).join('\\s*')); } catch (e) { return null; }
  const m = re.exec(src);
  if (!m) return null;
  // 只在长度接近时接受，避免把一个字匹配到相距很远的一大段
  if (m[0].length > f.length + 12) return null;
  return { index: m.index, length: m[0].length };
}
function replaceLoose(text, from, to) {
  const hit = findLoose(text, from);
  if (!hit) return null;
  const src = String(text);
  return src.slice(0, hit.index) + to + src.slice(hit.index + hit.length);
}

// 片段的公式定界符：返回 { d:'$'|'$$', body } 或 null
function wrapInfo(s) {
  const t = String(s == null ? '' : s).trim();
  let m = t.match(/^\$\$([\s\S]*)\$\$$/);
  if (m) return { d: '$$', body: m[1] };
  m = t.match(/^\$([^$]*)\$$/);
  if (m) return { d: '$', body: m[1] };
  return null;
}
// 这个位置是不是已经在 $$...$$ 里面了
function insideDisplayMath(text, idx) {
  const start = text.lastIndexOf('\n', idx - 1) + 1;
  let end = text.indexOf('\n', idx);
  if (end < 0) end = text.length;
  return /^\s*\$\$[\s\S]*\$\$\s*$/.test(text.slice(start, end));
}

// 建议列表 → 审核面板。补全和查错共用，只是标题和标签不同。
// 原文有多少字符按顺序保留在「补后」里。补全是"往空处插内容"，原文应当几乎全留着；
// 如果只留下一小半，说明模型其实在整行重写——那不是补全，得让用户亲自看。
function keepRatio(orig, out) {
  const a = String(orig || '').replace(/\s+/g, '');
  const b = String(out || '').replace(/\s+/g, '');
  if (!a.length) return 1;
  let i = 0;
  for (let j = 0; j < b.length && i < a.length; j++) if (b[j] === a[i]) i++;
  return i / a.length;
}

let rvItems = [];
// 面板关闭后的回调：自动精修流程要等用户确认完才走下一步，
// 「应用 / 取消 / 右上角 ×」三条关闭路径都必须回到同一个出口。
let rvOnClose = null;
function closeReview() {
  $('reviewOverlay').classList.add('hidden');
  const cb = rvOnClose;
  rvOnClose = null;
  if (cb) { try { cb(); } catch (e) { console.warn('[review onClose]', e); } }
}
function showReviewPanel(title, sub, items, onClose) {
  // 传了才覆盖：applyReview 里"还有几处没能应用"会重开面板，得把回调接着往下传
  if (onClose !== undefined) rvOnClose = onClose;
  const note = currentNote();
  // 模型有时会把跨两行的一段拼成一条建议，这种"原文"在笔记里根本不存在，
  // 应用时必然定位失败。与其等用户点了应用才报"3 处没找到"，
  // 不如现在就标出来并默认不勾选——让用户自己判断要不要手工改。
  rvItems = items.map(it => {
    let locatable = true, bigChange = false, near = null;
    if (it.pageIdx != null && note && note.pages[it.pageIdx]) {
      const pageText = note.pages[it.pageIdx].text;
      locatable = replaceLoose(pageText, it.original, it.replaced) != null;
      if (!locatable) near = nearestLine(pageText, it.original);
    }
    if (it.mode === 'gap' && locatable) bigChange = keepRatio(it.original, it.replaced) < 0.75;
    return Object.assign({}, it, {
      checked: locatable && !bigChange,
      locatable: locatable,
      bigChange: bigChange,
      lineIdx: near ? near.idx : null,
      line: near ? near.line : null
    });
  });
  const unmatched = rvItems.filter(i => !i.locatable).length;
  const byLine = rvItems.filter(i => !i.locatable && i.lineIdx != null).length;
  const risky = rvItems.filter(i => i.locatable && i.bigChange).length;
  const notes = [];
  if (unmatched) notes.push(`${unmatched} 条的原文在笔记里对不上` + (byLine ? `（其中 ${byLine} 条能定位到对应行，勾选后按整行替换）` : ''));
  if (risky) notes.push(`${risky} 条改动幅度较大`);
  $('rvTitle').textContent = title;
  $('rvSub').textContent = sub + (notes.length ? `（${notes.join('，')}，已默认取消勾选，请自行核对）` : '');
  $('rvList').innerHTML = rvItems.map((it, i) => {
    const tags = [];
    if (it.kind) tags.push(`<span class="rv-kind">${escapeHtml(it.kind)}</span>`);
    if (it.source) tags.push(`<span class="rv-src ${it.source === '板书' ? 'src-board' : ''}">${it.source === '板书' ? '板书原误' : '识别误差'}</span>`);
    if (it.confidence) tags.push(`<span class="rv-conf">把握${escapeHtml(it.confidence)}</span>`);
    tags.push(`<span class="rv-page">第 ${it.pageIdx + 1} 页</span>`);
    if (!it.locatable) {
      tags.push(it.lineIdx != null
        ? `<span class="rv-warn">原文没对上 · 按第 ${it.lineIdx + 1} 行整行替换</span>`
        : '<span class="rv-warn">原文没对上 · 需手工改</span>');
    } else if (it.bigChange) tags.push('<span class="rv-warn">改动较大 · 请核对</span>');
    // 定位不到原文时，把"最像的那一行"摆出来，用户才知道会改到哪里
    const hit = (!it.locatable && it.lineIdx != null)
      ? `<div class="rv-hit"><span class="rv-hit-no">第 ${it.lineIdx + 1} 行</span>${snippetHtml(it.line)}</div>` : '';
    return `<label class="rv-item">
      <input type="checkbox" data-rv="${i}"${it.checked ? ' checked' : ''}${!it.locatable && it.lineIdx == null ? ' disabled' : ''}>
      <div class="rv-main">
        <div class="rv-tags">${tags.join('')}</div>
        <div class="rv-diff">
          <div class="rv-old"><b>原</b>${snippetHtml(it.original)}</div>
          <div class="rv-new"><b>${it.mode === 'gap' ? '补' : '改'}</b>${snippetHtml(it.replaced)}</div>
        </div>
        ${hit}
        ${it.reason ? `<div class="rv-why">${escapeHtml(it.reason)}</div>` : ''}
      </div>
    </label>`;
  }).join('');
  updateRvCount();
  $('reviewOverlay').classList.remove('hidden');
}

function updateRvCount() {
  const n = rvItems.filter(i => i.checked).length;
  $('rvCount').textContent = `${n} / ${rvItems.length} 条选中`;
  $('rvApply').disabled = n === 0;
}

function applyReview() {
  const chosen = rvItems.filter(i => i.checked);
  if (!chosen.length) return;
  const note = currentNote();
  const touched = new Set();
  let ok = 0, miss = 0, whole = 0;
  chosen.forEach(it => {
    const page = note.pages[it.pageIdx];
    if (!page) { miss++; return; }
    const before = page.text;
    let next = null;
    // 模型给的「改为」常带半截定界符（`= uv|_a^b - ∫v\,du$$`）：先削干净再落笔
    const sug = trimMathDelims(it.replaced);

    // 路径一：原文能在笔记里找到。注意模型给的「改为」常自带一层 $...$，
    // 如果落点在已有的 $$...$$ 里，这层定界符会拼出 $$$...$$$ 把公式拆坏，
    // 所以按落点决定要不要剥掉；反过来，原文带定界符而「改为」没带就补上。
    const hit = it.locatable ? findLoose(before, it.original) : null;
    if (hit) {
      const span = before.slice(hit.index, hit.index + hit.length);
      const sw = wrapInfo(span), rw = wrapInfo(sug);
      let rep = sug;
      if (sw) {
        // 原文自带定界符：跟随它的写法（原来整行是 $$，改完还是 $$）
        rep = sw.d + (rw ? rw.body.trim() : String(rep).trim()) + sw.d;
      } else if (insideDisplayMath(before, hit.index) && rw) {
        // 原文是 $$...$$ 里的一小段：剥掉「改为」自带的 $，否则拼出 $$$...$$$
        rep = rw.body;
      }
      next = before.slice(0, hit.index) + rep + before.slice(hit.index + hit.length);
    }

    // 路径二：原文对不上，但笔记里有很接近的一行 —— 整行替换。
    // 每次重新找行，不依赖面板打开时的行号（同页前面几条改过之后行号会挪位）。
    if (next == null) {
      const near = nearestLine(before, it.original);
      if (near) {
        const lines = before.split('\n');
        const lw = wrapInfo(lines[near.idx]), rw = wrapInfo(sug);
        // 行本身没有定界符就不套了；但「改为」自己带的半截 $ 必须先削掉，
        // 否则写进去就是一个孤零零的 $$，正文里直接露出 LaTeX 源码。
        lines[near.idx] = lw ? lw.d + (rw ? rw.body.trim() : String(sug).trim()) + lw.d : sug;
        next = lines.join('\n');
        whole++;
      }
    }

    // 真有变化才算应用成功——"改完和原来一样"不能报成已替换
    if (next == null || next === before) { miss++; return; }
    page.text = next;
    touched.add(it.pageIdx);
    it.done = true;
    ok++;
  });
  touched.forEach(idx => {
    const p = note.pages[idx];
    p.text = normalizeMathText(p.text);
    p.conf = cloudQuality(p.text);
    if (titlePlaceholder(p)) p.h = titleFromText(p.text, idx + 1);
  });
  saveMeta('notes', state.notes);
  renderNotes();
  const extra = [];
  if (whole) extra.push(`其中 ${whole} 处是按整行替换的`);
  if (miss) extra.push(`${miss} 处没改`);
  const st = $('reviewState');
  if (st && !st.textContent) setAiState('reviewState', `已应用 ${ok} 处`, 'ok');
  if (ok) toast(`已应用 ${ok} 处${extra.length ? '（' + extra.join('；') + '）' : ''}`, miss ? 6000 : 2400);
  else toast(`这 ${miss} 处都没能应用：原文在笔记里找不到对应位置`, 6000);
  // 没应用成功的别就这么吞掉：重新打开面板只留这几条，让用户照着「改」手工处理
  if (miss) {
    const left = chosen.filter(i => !i.done);
    if (left.length) {
      // 面板不关、只换内容：关闭回调继续挂在 rvOnClose 上，等用户真正关掉才走下一步
      showReviewPanel(`还有 ${left.length} 处没能应用`,
        '这几条的原文在笔记里找不到对应位置，可直接照「改」的内容手工修改', left);
      return;
    }
  }
  closeReview();
}

function titlePlaceholder(p) { return !p.h || /识别失败|手动输入|未命名/.test(p.h); }

let aiBusy = false;

// 逐页跑一遍 AI（gap / review），只负责"收集建议"，不碰进度条与面板。
// 手动点按钮（runAiSuggest）和首次识别后的自动精修（autoRefineAfterConvert）共用这一份循环，
// 免得两边各写一遍、以后改了提示语或字段就对不上。
async function collectAiSuggest(note, mode, hooks) {
  hooks = hooks || {};
  const isGap = mode === 'gap';
  const pages = note.pages;
  const items = [];
  let failed = 0, lastErr = null, emptyPages = 0;
  for (let i = 0; i < pages.length; i++) {
    if (state.cancelled) return { cancelled: true, items, failed, emptyPages, lastErr };
    const p = pages[i];
    if (hooks.page) hooks.page(i, pages.length);
    // 风格样本来自同批其它页：编号习惯、术语、公式写法都在里面
    const style = CloudOCR.styleSample(pages, i);
    try {
      const src = p.img || p.orig;
      const info = `（第 ${i + 1}/${pages.length} 页）`;
      // 插图是 base64 一行，发给模型既烧 token 又容易被当成乱码改掉；先摘掉，
      // 应用建议时按原文片段匹配，行号变化不影响。
      const aiText = stripImgLines(p.text);
      const r = isGap
        ? await CloudOCR.fillGaps(src, aiText, { style: style, pageInfo: info })
        : await CloudOCR.reviewText(src, aiText, { style: style, pageInfo: info });
      if (!r.suggestions.length) emptyPages++;
      else r.suggestions.forEach(s => items.push(Object.assign(s, { pageIdx: i, mode: mode })));
    } catch (e) {
      failed++;
      lastErr = e;
      console.warn('ai suggest page failed', i, e);
    }
    if (hooks.done) hooks.done(i, pages.length);
  }
  return { items, failed, emptyPages, lastErr };
}

async function runAiSuggest(mode) {
  const n = currentNote();
  if (!n || aiBusy) return;
  if (!aiReady()) return;
  const isGap = mode === 'gap';
  const what = isGap ? '被遮挡 / 被裁掉而缺失的内容' : '计算、文字和识别上的错误';
  const provider = CloudOCR.getConfig().preset.name;
  const tip = isGap
    ? `让 AI 逐页检查这 ${n.pages.length} 页，找出${what}，并按这位老师的板书风格补全。\n\n补出来的内容会先列成清单，你勾选后才写进笔记。\n照片会发送给「${provider}」处理。`
    : `让 AI 逐页审校这 ${n.pages.length} 页，找出${what}。\n\n每条都会列出「原 → 改」和理由，你勾选后才写进笔记。\n照片会发送给「${provider}」处理。`;
  if (!confirm(tip)) return;
  aiBusy = true;
  showProgress(isGap ? 'AI 补全缺失内容' : 'AI 审校错误', ['准备', '逐页分析', '整理建议']);
  try {
    const res = await collectAiSuggest(n, mode, {
      page: (i, total) => {
        setProgStep(1);
        updateProgress(Math.round((i / total) * 100),
          `第 ${i + 1}/${total} 页 · ${isGap ? '找缺失处' : '逐行审校'}…`);
      },
      done: (i, total) => updateProgress(Math.round(((i + 1) / total) * 100), `已完成 ${i + 1}/${total} 页`)
    });
    const items = res.items, failed = res.failed, lastErr = res.lastErr;
    setProgStep(2);
    hideProgress();
    aiBusy = false;
    if (res.cancelled) { toast('已取消'); return; }
    if (!items.length) {
      if (failed) toast('AI 调用失败：' + (lastErr ? lastErr.message : '未知原因'), 6000);
      else {
        setAiState(isGap ? 'gapState' : 'reviewState', failed ? `${failed} 页分析失败` : '没有发现可疑处', failed ? 'err' : '');
        toast(isGap ? '没有找到明显缺失的内容' : '没有发现明显错误，这页看起来是对的', 4000);
      }
      return;
    }
    setAiState(isGap ? 'gapState' : 'reviewState', `${items.length} 条建议${failed ? ` · ${failed} 页失败` : ''}`, 'ok');
    const sub = isGap
      ? `共 ${items.length} 处建议补全${failed ? `（${failed} 页分析失败）` : ''} · 默认全选，取消勾选可跳过`
      : `共 ${items.length} 处疑似错误${failed ? `（${failed} 页分析失败）` : ''} · 默认全选，取消勾选可跳过`;
    showReviewPanel(isGap ? 'AI 建议补全' : 'AI 审校结果', sub, items, null);
  } catch (e) {
    hideProgress();
    aiBusy = false;
    if (e.message !== 'cancelled') {
      console.error(e);
      toast('AI 分析失败：' + e.message, 6000);
    } else toast('已取消');
  }
}

/* ============ 首次识别后的自动精修：补全缺失 → 检查错误 ============ */
// 以前这两步要用户自己回第 2 步、分别点两个按钮。转换完顺手就该做完——
// 而且**必须分两轮、各确认一次**：补全改过正文后，查错的「原文片段」才对得上；
// 合并成一个面板会让第二轮的建议大面积定位失败。
const REFINE_ROUNDS = [
  { mode: 'gap', title: 'AI 精修 1/2 · 补全缺失', doing: '找缺失处', stateId: 'gapState' },
  { mode: 'review', title: 'AI 精修 2/2 · 检查错误', doing: '逐行审校', stateId: 'reviewState' }
];

function askReviewClosed(title, sub, items) {
  return new Promise(resolve => showReviewPanel(title, sub, items, () => resolve()));
}

// 返回值：{ skipped, rounds:[{mode,n,failed}], suggested, cancelled }
async function autoRefineAfterConvert(note) {
  if (!note) return { skipped: 'nonote' };
  if (!state.autoRefine) return { skipped: 'off' };
  if (!CloudOCR.hasCredentials() || !state.cloudEnabled) return { skipped: 'nocloud' };
  if (aiBusy) return { skipped: 'busy' };
  // 整页都是识别失败占位符时绝不能让模型「补」：它会把空页编成一篇像模像样的板书
  const realPages = note.pages.filter(p => p.text && !/^（识别失败/.test(p.text)).length;
  if (!realPages) return { skipped: 'empty' };

  aiBusy = true;
  const out = { rounds: [], suggested: 0, cancelled: false };
  try {
    for (const r of REFINE_ROUNDS) {
      if (state.cancelled) { out.cancelled = true; break; }
      const isGap = r.mode === 'gap';
      showProgress(r.title, ['准备', '逐页分析', '整理建议']);
      let res = null;
      try {
        res = await collectAiSuggest(note, r.mode, {
          page: (i, total) => {
            setProgStep(1);
            updateProgress(Math.round((i / total) * 100), `第 ${i + 1}/${total} 页 · ${r.doing}…`);
          },
          done: (i, total) => updateProgress(Math.round(((i + 1) / total) * 100), `已完成 ${i + 1}/${total} 页`)
        });
      } catch (e) {
        console.warn('[自动精修] ' + r.mode + ' 失败', e);
        res = { items: [], failed: note.pages.length, lastErr: e };
      }
      setProgStep(2);
      hideProgress();
      if (res.cancelled) { out.cancelled = true; break; }

      if (!res.items.length) {
        setAiState(r.stateId, res.failed ? `${res.failed} 页分析失败` : '没有发现问题', res.failed ? 'err' : '');
        out.rounds.push({ mode: r.mode, n: 0, failed: res.failed || 0 });
        continue;
      }
      setAiState(r.stateId, `${res.items.length} 条建议${res.failed ? ` · ${res.failed} 页失败` : ''}`, 'ok');
      out.suggested += res.items.length;
      out.rounds.push({ mode: r.mode, n: res.items.length, failed: res.failed || 0 });
      const tail = res.failed ? `（${res.failed} 页分析失败）` : '';
      const sub = isGap
        ? `共 ${res.items.length} 处建议补全${tail} · 默认全选，取消勾选可跳过`
        : `共 ${res.items.length} 处疑似错误${tail} · 默认全选，取消勾选可跳过`;
      await askReviewClosed(
        isGap ? `第 1 步 · AI 建议补全（共 ${res.items.length} 处）` : `第 2 步 · AI 审校结果（共 ${res.items.length} 处）`,
        sub, res.items);
      if (state.cancelled) { out.cancelled = true; break; }
    }
  } finally {
    hideProgress();
    aiBusy = false;
  }
  return out;
}


/* ============ 导出 ============ */
// 严格按 id 取：工作台第 2 步显示哪份笔记，导出/重识别就必须是哪份
// 当前笔记必须属于当前批次（老笔记没有 batchId 的放行，资料库打开的就是这种）
function noteInActiveBatch(n) {
  if (!n) return false;
  if (!n.batchId) return true;
  return n.batchId === state.activeBatchId;
}
function currentNote() {
  const n = state.notes.find(x => x.id === state.currentNoteId) || null;
  return noteInActiveBatch(n) ? n : null;
}
function anyNote() { return currentNote() || state.notes[0] || null; }
// 公式行 → Markdown 的 $$...$$（一行一条，别把 aligned 塞回去）
function noteTextToMd(text) {
  const out = [];
  mathBlocks(text).forEach(b => {
    if (b.t === 'math') {
      b.rows.forEach(r => out.push(state.mathEnabled ? '$$' + r + '$$' : r));
      return;
    }
    const t = b.text == null ? '' : b.text;
    const ckn = Circuit.markerNet(t);
    if (ckn) {
      const svg = Circuit.render(ckn, { color: '#1d2b24' })
        .replace('<svg ', '<svg width="900" height="560" ');
      out.push('![电路图](data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg))) + ')');
      return;
    }
    const gn = Graph.markerGraph(t);
    if (gn) {
      const svg = Graph.render(gn, { color: '#1d2b24' })
        .replace('<svg ', '<svg width="900" height="560" ');
      out.push('![函数图像](data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg))) + ')');
      return;
    }
    out.push(t);
  });
  return out.join('\n');
}
// 公式行 → KaTeX HTML
function noteTextToHtml(text) {
  const out = [];
  mathBlocks(text).forEach(b => {
    if (b.t === 'math') {
      b.rows.forEach(r => {
        const html = state.mathEnabled ? latexToHtml(r, true) : null;
        out.push(html ? `<div class="math-doc">${html}</div>` : escapeHtml(r));
      });
      return;
    }
    const im = imgLineInfo(b.text);
    if (im) {
      out.push(`<div class="doc-img"><img src="${im.url}" alt="${escapeHtml(imgLabel(im.label))}" style="max-width:100%"><p>${escapeHtml(imgLabel(im.label))}</p></div>`);
      return;
    }
    const ckn = Circuit.markerNet(b.text);
    if (ckn) {
      const svg = Circuit.render(ckn, { color: '#1d2b24' })
        .replace('<svg ', '<svg width="900" height="560" ');
      const url = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)));
      out.push(`<div class="doc-img"><img src="${url}" alt="电路图" style="max-width:100%"><p>电路图</p></div>`);
      return;
    }
    const gn = Graph.markerGraph(b.text);
    if (gn) {
      const svg = Graph.render(gn, { color: '#1d2b24' })
        .replace('<svg ', '<svg width="900" height="560" ');
      const url = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)));
      out.push(`<div class="doc-img"><img src="${url}" alt="函数图像" style="max-width:100%"><p>函数图像</p></div>`);
      return;
    }
    out.push(escapeHtml(b.text == null ? '' : b.text));
  });
  return out.join('');
}
// Word 导出：内联 KaTeX 样式与字体（离线打开也能显示公式）
let docCssPromise = null;
function getDocCss() {
  if (docCssPromise) return docCssPromise;
  docCssPromise = (async () => {
    try {
      let css = await (await fetch('vendor/katex/katex.min.css')).text();
      const fonts = ['KaTeX_AMS-Regular','KaTeX_Caligraphic-Bold','KaTeX_Caligraphic-Regular',
        'KaTeX_Fraktur-Bold','KaTeX_Fraktur-Regular','KaTeX_Main-Bold','KaTeX_Main-BoldItalic',
        'KaTeX_Main-Italic','KaTeX_Main-Regular','KaTeX_Math-BoldItalic','KaTeX_Math-Italic',
        'KaTeX_SansSerif-Bold','KaTeX_SansSerif-Italic','KaTeX_SansSerif-Regular',
        'KaTeX_Script-Regular','KaTeX_Size1-Regular','KaTeX_Size2-Regular','KaTeX_Size3-Regular',
        'KaTeX_Size4-Regular','KaTeX_Typewriter-Regular'];
      await Promise.all(fonts.map(async f => {
        try {
          const buf = await (await fetch('vendor/katex/fonts/' + f + '.woff2')).arrayBuffer();
          const bytes = new Uint8Array(buf);
          let bin = '';
          for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
          }
          css = css.split('fonts/' + f + '.woff2').join('data:font/woff2;base64,' + btoa(bin));
        } catch (e) { /* 单个字体失败不影响其他 */ }
      }));
      return css;
    } catch (e) { return ''; }
  })();
  return docCssPromise;
}
// —— 一份笔记 → 一种格式的文本。导出面板、资料库单份导出、批量保存共用这一处 ——
function noteToMd(n) {
  let md = `# ${n.title}\n\n> 生成时间：${n.time} · 共 ${n.pages.length} 页\n\n`;
  n.pages.forEach((p, i) => { md += `## ${i + 1}. ${p.h}\n\n${noteTextToMd(p.text)}\n\n`; });
  return md;
}
// 纯文本：公式去掉 $$ 定界符，保留 LaTeX 原文（比丢成空白有用）
function noteToTxt(n) {
  let out = `${n.title}\n${n.time} · 共 ${n.pages.length} 页\n\n`;
  n.pages.forEach((p, i) => {
    out += `${i + 1}. ${p.h}\n${noteTextToMd(p.text).replace(/\$\$([^\n]*)\$\$/g, '$1')}\n\n`;
  });
  return out;
}
async function noteToDoc(n) {
  const css = await getDocCss();
  let html = `<html><head><meta charset="utf-8"><style>${css}</style></head><body>`;
  html += `<h1>${escapeHtml(n.title)}</h1><p>${n.time} · 共 ${n.pages.length} 页</p>`;
  n.pages.forEach((p, i) => {
    html += `<h2>${i + 1}. ${escapeHtml(p.h)}</h2><img src="${p.img}" style="max-width:500px"><div>${noteTextToHtml(p.text)}</div>`;
  });
  html += '</body></html>';
  return html;
}
// {name, mime, data, enc} —— 桌面版交给主进程落盘，浏览器版走 download()
async function buildNoteFile(n, fmt, nameOverride) {
  const base = safeName(nameOverride || n.title || '未命名笔记');
  if (fmt === 'md') return { name: base + '.md', mime: 'text/markdown;charset=utf-8', data: noteToMd(n), enc: 'utf8' };
  if (fmt === 'txt') return { name: base + '.txt', mime: 'text/plain;charset=utf-8', data: noteToTxt(n), enc: 'utf8' };
  if (fmt === 'doc') return { name: base + '.doc', mime: 'application/msword;charset=utf-8', data: await noteToDoc(n), enc: 'utf8' };
  return null;   // pdf 只能单份走打印
}

function exportMD(note) {
  const n = note || anyNote(); if (!n) return;
  download(new Blob([noteToMd(n)], { type: 'text/markdown;charset=utf-8' }), safeName(n.title) + '.md');
  toast('Markdown 已导出（公式保留为 LaTeX）');
}
async function exportDOC(note) {
  const n = note || anyNote(); if (!n) return;
  toast('正在生成 Word（含公式）…');
  download(new Blob([await noteToDoc(n)], { type: 'application/msword;charset=utf-8' }), safeName(n.title) + '.doc');
  toast('Word 文档已导出');
}
function exportPDF(note) {
  const n = note || anyNote(); if (!n) return;
  let html = `<h1>${escapeHtml(n.title)}</h1><div class="meta">${n.time} · 共 ${n.pages.length} 页</div>`;
  n.pages.forEach((p, i) => {
    html += `<div class="pg"><h2>${i + 1}. ${escapeHtml(p.h)}</h2><img src="${p.img}"><div>${noteTextToHtml(p.text)}</div></div>`;
  });
  $('printArea').innerHTML = html;
  window.print();
}
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function safeName(s) { return String(s || '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40); }
function escapeHtml(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

// 把一组文件存到本地。桌面版弹目录选择框（一次建一个文件夹装齐），
// 浏览器版没有这个能力，退化成逐个下载——至少文件都拿得到。
async function saveFilesToLocal(files, label) {
  if (!files || !files.length) return { ok: false, empty: true };
  const api = window.electronAPI;
  if (api && api.saveFiles) {
    try {
      const r = await api.saveFiles(files, label || 'SnapNote');
      if (r && r.ok) return r;
      if (r && r.canceled) return { ok: false, canceled: true };
      if (r && r.error) console.warn('[保存] 主进程失败，改用下载', r.error);
    } catch (e) { console.warn('[保存] 调用失败，改用下载', e); }
  }
  for (const f of files) {
    const blob = new Blob([f.data], { type: f.mime || 'text/plain;charset=utf-8' });
    download(blob, f.name);
    await delay(260);   // 连点下载会被浏览器/Electron 合并成一次
  }
  return { ok: true, fallback: true, count: files.length };
}

/* ============ 视图切换（侧边栏 + 工作台步骤） ============ */
function applySidebarMini(mini) {
  state.sidebarMini = !!mini;
  const sb = $('sidebar');
  if (sb) sb.classList.toggle('mini', state.sidebarMini);
  const tg = $('sbToggle');
  if (tg) tg.title = state.sidebarMini ? '展开侧边栏（Ctrl+B）' : '收起侧边栏（Ctrl+B）';
  try { localStorage.setItem('sn_sidebar_mini', state.sidebarMini ? '1' : '0'); } catch (e) {}
}
function toggleSidebar() { applySidebarMini(!state.sidebarMini); }
const VIEW_TITLE = { workbench: '工作台', library: '资料库', settings: '设置' };
function showView(view) {
  if (!VIEW_TITLE[view]) view = 'workbench';
  state.view = view;
  document.querySelectorAll('.sb-nav .sb-item').forEach(b => b.classList.toggle('on', b.dataset.view === view));
  document.querySelectorAll('.page').forEach(p => p.classList.toggle('on', p.id === 'page-' + view));
  const c = $('crumb'); if (c) { c.textContent = VIEW_TITLE[view]; c.classList.toggle('hidden', view === 'workbench'); }
  if (view === 'library') renderLibrary();
  if (view === 'workbench') updateWizard();
}
// 旧代码里到处是 switchTab('notes'|'photos'|'settings')，保留同名入口，语义映射到新结构
function switchTab(tab) {
  if (tab === 'notes') { showView('workbench'); goStep(currentNote() ? 2 : 1); return; }
  if (tab === 'photos') { showView('workbench'); goStep(1); return; }
  if (tab === 'library') { showView('library'); return; }
  showView(tab === 'settings' ? 'settings' : 'workbench');
}
function stepReady(n) {
  // 第 2 步：有这个批次的照片（要转换），或者已经有笔记（从资料库打开来改）
  if (n === 2) { const b = activeBatch(); return (!!b && batchPhotos(b.id).length > 0) || !!currentNote(); }
  if (n === 3) return !!currentNote();
  return true;
}
function stepTip(n) {
  if (n === 2) return stepReady(2) ? '' : '先在第 1 步导入照片';
  if (n === 3) return stepReady(3) ? '' : '先在第 2 步点「开始转换」';
  return '';
}
function goStep(n) {
  n = Math.max(1, Math.min(3, n || 1));
  if (n > state.step) {
    for (let i = state.step + 1; i <= n; i++) {
      if (!stepReady(i)) { toast(stepTip(i), 3000); return; }
    }
  }
  state.step = n;
  updateWizard();
  if (n === 2) renderNotes();
  if (n === 3) fillExportPanel();
}
function updateWizard() {
  document.querySelectorAll('.wiz-steps li').forEach(li => {
    const s = +li.dataset.step;
    li.classList.toggle('on', s === state.step);
    li.classList.toggle('done', s < state.step);
  });
  document.querySelectorAll('.wstep').forEach(sec => sec.classList.toggle('on', +sec.dataset.step === state.step));
  const prev = $('wizPrev'), next = $('wizNext'), tip = $('wizTip');
  if (prev) prev.disabled = state.step <= 1;
  if (next) {
    next.textContent = state.step >= 3 ? '完成' : '下一步';
    next.disabled = !stepReady(state.step + 1);
  }
  if (tip) tip.textContent = stepTip(Math.min(3, state.step + 1));
}

/* ============ 第 3 步：导出面板 ============ */
let expFormat = 'md';
function folderName(id) {
  if (!id) return '未分类';
  const f = state.folders.find(x => x.id === id);
  return f ? f.name : '未分类';
}
function fillFolderSelect(sel, selected) {
  if (!sel) return;
  sel.innerHTML = '<option value="">未分类</option>' +
    state.folders.map(f => `<option value="${f.id}">${escapeHtml(f.name)}</option>`).join('');
  sel.value = selected || '';
}
function fillExportPanel() {
  const note = currentNote();   // 严格：这个批次没有笔记就什么都不给导出
  if ($('expDone')) $('expDone').hidden = true;
  if ($('expFolder')) fillFolderSelect($('expFolder'), note ? note.folderId : '');
  if ($('expName')) $('expName').value = note ? note.title : '';
  if ($('expFormat')) {
    $('expFormat').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.fmt === expFormat));
  }
  if ($('expSaveBtn')) $('expSaveBtn').disabled = !note;
  if ($('expHint')) {
    $('expHint').textContent = note
      ? `共 ${note.pages.length} 页 · 会存进资料库并可在资料库里再次导出`
      : '这个批次还没有可导出的笔记，先回第 2 步转换。';
  }
}
async function doExport() {
  const n = currentNote();   // 只导出这一轮转换出来的那份，别退回资料库里的其他笔记
  if (!n) return toast('这个批次还没有可导出的笔记，先在第 2 步转换');
  const folderId = $('expFolder') ? ($('expFolder').value || null) : null;
  const name = ($('expName') && $('expName').value.trim()) || n.title;
  // 导出即归档：格式、文件夹、标题都落到笔记上，资料库里就是这份
  n.folderId = folderId;
  n.title = name;
  const b = state.batches.find(x => x.noteId === n.id);
  if (b) { b.folderId = folderId; saveMeta('batches', state.batches); }
  if (n.batchId) { const bb = state.batches.find(x => x.id === n.batchId); if (bb) { bb.folderId = folderId; } }
  await saveMeta('notes', state.notes);
  $('noteTitle').value = name;
  renderLibrary();

  if (expFormat === 'pdf') {
    exportPDF(n);
    toast('已打开打印窗口：选「另存为 PDF」即可');
  } else {
    const file = await buildNoteFile(n, expFormat, name);
    if (!file) return toast('这个格式暂时不支持');
    let saved = null;
    if ($('expDownload') && $('expDownload').checked) {
      saved = await saveFilesToLocal([file], name);
      if (saved && saved.canceled) return toast('已取消保存');
    }
    if (!saved) {
      // 用户不要本地文件，就只归档；给个明确说明，别让他以为点错了
      toast('已存入资料库');
    } else if (saved.fallback) {
      toast('已存入资料库，文件已下载到「下载」文件夹');
    } else {
      toast(`已存入资料库，文件已保存到 ${saved.dir}`);
    }
  }
  if ($('expDone')) {
    $('expDone').hidden = false;
    $('expDoneTitle').textContent = '已保存到资料库';
    $('expDoneSub').textContent = `「${name}」已归档到「${folderName(n.folderId)}」` +
      (expFormat === 'pdf' ? '，PDF 请在打印窗口里另存。' : '。');
  }
}

/* ============ 资料库 ============ */
function ensureFolders() { if (!Array.isArray(state.folders)) state.folders = []; }
function notesInFolder(fid) {
  if (fid === 'all') return state.notes.slice();
  if (fid === 'none') return state.notes.filter(n => !n.folderId);
  return state.notes.filter(n => n.folderId === fid);
}
function libFiltered() {
  const q = ($('libSearch') && $('libSearch').value || '').trim().toLowerCase();
  let list = notesInFolder(state.libFolder);
  if (q) {
    list = list.filter(n => (n.title || '').toLowerCase().includes(q) ||
      (n.pages || []).some(p => (p.text || '').toLowerCase().includes(q)));
  }
  return list;
}
function renderLibFolders() {
  const box = $('libFolders');
  if (!box) return;
  const all = state.notes.length;
  const none = state.notes.filter(n => !n.folderId).length;
  const item = (id, name, count, del) => `<button class="folder-item${state.libFolder === id ? ' on' : ''}" data-folder="${id}" title="${del ? '双击改名 · 点 × 删除' : escapeHtml(name)}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" style="width:15px;height:15px;flex:none"><path d="M3 7.5A2 2 0 0 1 5 5.5h3.6l1.8 2H19a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
      <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(name)}</span>
      <span class="fi-count">${count}</span>${del ? `<span class="fi-edit" data-renamefolder="${id}" title="重命名文件夹">✎</span><span class="fi-x" data-delfolder="${id}" title="删除文件夹">×</span>` : ''}
    </button>`;
  box.innerHTML =
    item('all', '全部笔记', all, false) +
    item('none', '未分类', none, false) +
    state.folders.map(f => item(f.id, f.name, state.notes.filter(n => n.folderId === f.id).length, true)).join('');
  box.querySelectorAll('[data-folder]').forEach(el => {
    el.addEventListener('click', e => {
      if (e.target.dataset.delfolder) { e.stopPropagation(); removeFolder(e.target.dataset.delfolder); return; }
      if (e.target.dataset.renamefolder) { e.stopPropagation(); renameFolder(e.target.dataset.renamefolder); return; }
      state.libFolder = el.dataset.folder;
      state.libSel = [];
      renderLibrary();
    });
    el.addEventListener('dblclick', () => {
      const id = el.dataset.folder;
      if (id !== 'all' && id !== 'none') renameFolder(id);
    });
  });
}
// 卡片摘要：优先取正文，别把 LaTeX 源码摊在卡片上（\int_{a}^{b} 那种一眼看不懂）
function notePeek(n) {
  const pages = n.pages || [];
  const texts = [];
  for (const p of pages) {
    mathBlocks(p.text || '').forEach(b => {
      if (b.t === 'text' && b.text && b.text.trim()) {
        texts.push(b.text.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim());
      }
    });
    if (texts.join(' ').length > 90) break;
  }
  // 行内公式（"3. 练习题：$\int…$"）直接去掉，卡片上只留看得懂的字
  const plain = texts.join(' · ').replace(/\$[^$]*\$/g, '').replace(/\s+/g, ' ').trim();
  if (plain) return plain.slice(0, 90);
  let hasMath = false;
  pages.forEach(p => mathBlocks(p.text || '').forEach(b => { if (b.t === 'math') hasMath = true; }));
  return hasMath ? '以公式为主 · 点开可编辑' : '（没有文字内容）';
}
function renderLibrary() {
  ensureFolders();
  renderLibFolders();
  const list = libFiltered();
  // 勾选状态跟着筛选结果走，避免"看不见的笔记被一起删掉"
  state.libSel = state.libSel.filter(id => list.some(n => n.id === id));
  const grid = $('libGrid');
  if (grid) {
    grid.innerHTML = list.map(n => {
      const peek = notePeek(n);
      return `<div class="lib-card${state.libSel.includes(n.id) ? ' sel' : ''}" data-note="${n.id}" title="双击打开这份笔记">
        <div class="lc-top">
          <input type="checkbox" data-pick="${n.id}"${state.libSel.includes(n.id) ? ' checked' : ''}>
          <h4 title="${escapeHtml(n.title)}">${escapeHtml(n.title)}</h4>
        </div>
        <div class="lc-meta"><span class="lib-tag">${escapeHtml(folderName(n.folderId))}</span><span>${n.pages.length} 页</span><span>${escapeHtml(n.time || '')}</span></div>
        <div class="lc-peek">${escapeHtml(peek) || '（没有文字内容）'}</div>
        <div class="lc-acts">
          <button data-open="${n.id}">打开</button>
          <button data-xopen="${n.id}">导出</button>
          <button data-rename="${n.id}">重命名</button>
          <button class="lc-del" data-delnote="${n.id}">删除</button>
        </div>
      </div>`;
    }).join('');
    grid.querySelectorAll('[data-pick]').forEach(cb => {
      cb.addEventListener('change', () => {
        const id = cb.dataset.pick;
        if (cb.checked) { if (!state.libSel.includes(id)) state.libSel.push(id); }
        else state.libSel = state.libSel.filter(x => x !== id);
        renderLibrary();
      });
    });
    // 双击卡片直接打开（勾选框和操作按钮除外，别让双击误触删除）
    grid.querySelectorAll('.lib-card').forEach(card => {
      card.addEventListener('dblclick', e => {
        if (e.target.closest('button, input')) return;
        openNoteInWorkbench(card.dataset.note, 2);
      });
    });
    grid.querySelectorAll('[data-open]').forEach(b => b.addEventListener('click', () => openNoteInWorkbench(b.dataset.open, 2)));
    grid.querySelectorAll('[data-xopen]').forEach(b => b.addEventListener('click', () => openNoteInWorkbench(b.dataset.xopen, 3)));
    grid.querySelectorAll('[data-rename]').forEach(b => b.addEventListener('click', () => renameNote(b.dataset.rename)));
    grid.querySelectorAll('[data-delnote]').forEach(b => b.addEventListener('click', () => deleteNotes([b.dataset.delnote])));
  }
  const empty = $('libEmpty');
  if (empty) {
    empty.classList.toggle('hidden', list.length > 0);
    empty.textContent = state.notes.length
      ? '这个文件夹里还没有笔记。'
      : '资料库还是空的。在工作台转换完一份笔记，导出时选个文件夹就会出现在这里。';
  }
  if ($('libCount')) $('libCount').textContent = `${list.length} 份笔记`;
  if ($('libSelInfo')) $('libSelInfo').textContent = state.libSel.length ? `已选 ${state.libSel.length} 份` : '';
  if ($('libBatchSave')) $('libBatchSave').disabled = state.libSel.length === 0;
  if ($('libMove')) $('libMove').disabled = state.libSel.length === 0;
  if ($('libDelete')) $('libDelete').disabled = state.libSel.length === 0;
}
function openNoteInWorkbench(id, step) {
  const n = state.notes.find(x => x.id === id);
  if (!n) return;
  state.currentNoteId = id;
  saveMeta('currentNoteId', id);
  if (n.batchId && state.batches.some(b => b.id === n.batchId)) {
    state.activeBatchId = n.batchId;
    saveMeta('activeBatchId', n.batchId);
    renderPhotos();
  }
  showView('workbench');
  renderNotes();
  goStep(step || 2);
}
async function renameNote(id) {
  const n = state.notes.find(x => x.id === id);
  if (!n) return;
  const name = await askText('重命名笔记', '', n.title);
  if (!name) return;
  n.title = name;
  await saveMeta('notes', state.notes);
  if (state.currentNoteId === id) $('noteTitle').value = name;
  renderLibrary(); renderNotes(); toast('已重命名');
}
async function deleteNotes(ids) {
  if (!ids.length) return;
  if (!confirm(`删除这 ${ids.length} 份笔记？照片不会删，之后还能重新转换。`)) return;
  state.notes = state.notes.filter(n => !ids.includes(n.id));
  state.batches.forEach(b => { if (b.noteId && ids.includes(b.noteId)) b.noteId = null; });
  if (ids.includes(state.currentNoteId)) {
    state.currentNoteId = state.notes.length ? state.notes[0].id : null;
    await saveMeta('currentNoteId', state.currentNoteId);
  }
  state.libSel = state.libSel.filter(id => !ids.includes(id));
  await saveMeta('notes', state.notes);
  await saveMeta('batches', state.batches);
  renderLibrary(); renderPhotos(); renderNotes(); toast('已删除');
}
async function moveNotesTo(fid) {
  const ids = state.libSel.slice();
  if (!ids.length) return;
  state.notes.forEach(n => { if (ids.includes(n.id)) n.folderId = fid || null; });
  await saveMeta('notes', state.notes);
  renderLibrary(); toast(`已移动到「${folderName(fid)}」`);
}
async function renameFolder(id) {
  const f = state.folders.find(x => x.id === id);
  if (!f) return;
  const name = await askText('重命名文件夹', '', f.name);
  if (!name) return;
  f.name = name;
  await saveMeta('folders', state.folders);
  renderLibrary(); fillExportPanel();
}
async function removeFolder(id) {
  const f = state.folders.find(x => x.id === id);
  if (!f) return;
  const cnt = state.notes.filter(n => n.folderId === id).length;
  if (!confirm(`删除文件夹「${f.name}」？${cnt ? `\n里面 ${cnt} 份笔记会移到「未分类」，不会丢。` : ''}`)) return;
  state.folders = state.folders.filter(x => x.id !== id);
  state.notes.forEach(n => { if (n.folderId === id) n.folderId = null; });
  if (state.libFolder === id) state.libFolder = 'all';
  await saveMeta('folders', state.folders);
  await saveMeta('notes', state.notes);
  renderLibrary(); fillExportPanel(); toast('文件夹已删除');
}
// 新建文件夹。返回 id；从导出面板调时顺手选中它
async function createFolder(selectForExport) {
  const name = await askText('新建文件夹', '比如：高等数学 · 第三章', '');
  if (!name) return null;
  const f = { id: uid(), name, time: stampName() };
  state.folders.push(f);
  await saveMeta('folders', state.folders);
  renderLibrary();
  if (selectForExport && $('expFolder')) { fillFolderSelect($('expFolder'), f.id); }
  else fillExportPanel();
  toast(`已新建文件夹「${name}」`);
  return f.id;
}
// 资料库批量保存：一次选格式，一次选目录，全部落盘
async function libraryBatchSave() {
  const ids = state.libSel.slice();
  if (!ids.length) return toast('先勾选要保存的笔记');
  const fmt = ($('libFmt') && $('libFmt').value) || 'md';
  const notes = ids.map(id => state.notes.find(n => n.id === id)).filter(Boolean);
  if (!notes.length) return;
  showProgress('正在生成文件');
  const files = [];
  try {
    for (let i = 0; i < notes.length; i++) {
      updateProgress(Math.round((i / notes.length) * 100), `第 ${i + 1}/${notes.length} 份：${notes[i].title}`);
      const f = await buildNoteFile(notes[i], fmt);
      if (f) files.push(f);
    }
  } finally { hideProgress(); }
  const r = await saveFilesToLocal(files, '简记资料库');
  if (r.canceled) return toast('已取消');
  if (r.fallback) toast(`已下载 ${files.length} 份文件到「下载」文件夹`, 4000);
  else toast(`已保存 ${r.count} 份到 ${r.dir}`, 5000);
}
/* ============ 通用小弹窗：输入 / 选文件夹 ============ */
let promptResolve = null;
function askText(title, sub, value) {
  return new Promise(resolve => {
    promptResolve = resolve;
    $('promptTitle').textContent = title;
    $('promptSub').textContent = sub || '';
    $('promptInput').value = value || '';
    $('promptOverlay').classList.remove('hidden');
    setTimeout(() => { $('promptInput').focus(); $('promptInput').select(); }, 60);
  });
}
function closePrompt(val) {
  $('promptOverlay').classList.add('hidden');
  const r = promptResolve; promptResolve = null;
  if (r) r(val);
}
function pickFolder(title) {
  return new Promise(resolve => {
    promptResolve = resolve;
    $('pickTitle').textContent = title || '移动到哪个文件夹';
    const list = [{ id: '', name: '未分类', n: state.notes.filter(n => !n.folderId).length }]
      .concat(state.folders.map(f => ({ id: f.id, name: f.name, n: state.notes.filter(x => x.folderId === f.id).length })));
    $('pickList').innerHTML = list.map(f => `<button class="pick-item" data-pick-folder="${f.id}">${escapeHtml(f.name)}<span class="pi-n">${f.n} 份</span></button>`).join('');
    $('pickOverlay').classList.remove('hidden');
    $('pickList').querySelectorAll('[data-pick-folder]').forEach(b => b.addEventListener('click', () => {
      $('pickOverlay').classList.add('hidden');
      const r = promptResolve; promptResolve = null;
      // 注意：'' 表示「未分类」，是有效选择；取消才返回 null
      if (r) r(b.dataset.pickFolder);
    }));
  });
}

/* ============ 事件绑定 ============ */
// 「导入照片」默认新建批次（一次导入=一个文件夹）；「加入当前批次」才追加
let importIntoNewBatch = true;
function pickFiles(asNew) {
  importIntoNewBatch = asNew !== false;
  $('fileInput').click();
}
function bindEvents() {
  /* ---- 侧边栏 ---- */
  document.querySelectorAll('.sb-nav .sb-item').forEach(b => {
    b.addEventListener('click', () => showView(b.dataset.view));
  });
  $('sbToggle').addEventListener('click', () => toggleSidebar());
  document.addEventListener('keydown', e => {
    if (!(e.ctrlKey || e.metaKey)) return;
    if (e.key === 'b' || e.key === 'B') { e.preventDefault(); toggleSidebar(); }
    if (e.key === '1') { e.preventDefault(); showView('workbench'); }
    if (e.key === '2') { e.preventDefault(); showView('library'); }
    if (e.key === '3') { e.preventDefault(); showView('settings'); }
  });

  /* ---- 第 1 步：导入 ---- */
  $('importBtn').addEventListener('click', () => pickFiles(true));
  $('addToBatchBtn').addEventListener('click', () => pickFiles(false));
  $('dropzone').addEventListener('click', () => pickFiles(true));
  $('dropzone').addEventListener('dragover', e => { e.preventDefault(); $('dropzone').classList.add('over'); });
  $('dropzone').addEventListener('dragleave', () => $('dropzone').classList.remove('over'));
  $('dropzone').addEventListener('drop', e => {
    e.preventDefault(); $('dropzone').classList.remove('over'); importFiles(e.dataTransfer.files, true);
  });
  $('fileInput').addEventListener('change', e => {
    importFiles(e.target.files, importIntoNewBatch); e.target.value = ''; importIntoNewBatch = true;
  });
  $('newBatchBtn').addEventListener('click', async () => {
    const name = await askText('新建批次', '一个批次 = 一节课的板书照片', '批次 · ' + stampName());
    if (name === null) return;
    const b = newBatch(name || undefined);
    renderPhotos(); renderNotes(); fillExportPanel();
    toast('已新建「' + b.name + '」');
  });
  $('batchRenameBtn').addEventListener('click', () => {
    const b = activeBatch();
    if (b) renameBatch(b.id); else toast('先选一个文件夹');
  });
  $('batchDelBtn').addEventListener('click', () => { const b = activeBatch(); if (b) deleteBatch(b.id); });
  $('selectAllBtn').addEventListener('click', () => {
    const list = batchPhotos();
    if (!list.length) return;
    const allSel = list.every(p => p.selected);
    list.forEach(p => p.selected = !allSel);
    renderPhotos(); persistPhotos();
  });
  $('enhanceAllBtn').addEventListener('click', enhanceAll);

  /* ---- 工作台：步骤 ---- */
  $('wizPrev').addEventListener('click', () => goStep(state.step - 1));
  $('wizNext').addEventListener('click', () => {
    if (state.step >= 3) { showView('library'); return; }
    goStep(state.step + 1);
  });
  document.querySelectorAll('.wiz-steps li').forEach(li => {
    li.addEventListener('click', () => goStep(+li.dataset.step));
  });
  $('convertBtn').addEventListener('click', () => convertToNotes());
  $('reconvertBtn').addEventListener('click', () => convertToNotes(true));

  /* ---- 第 3 步：导出 ---- */
  $('expFormat').addEventListener('click', e => {
    const b = e.target.closest('[data-fmt]'); if (!b) return;
    expFormat = b.dataset.fmt;
    $('expFormat').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  });
  $('expNewFolder').addEventListener('click', () => createFolder(true));
  $('expSaveBtn').addEventListener('click', doExport);
  $('expOpenLibBtn').addEventListener('click', () => showView('library'));
  $('expBackBtn').addEventListener('click', () => goStep(2));
  $('expAgainBtn').addEventListener('click', () => {
    // 下一个批次：优先找还没转换的，其次是新建
    const next = state.batches.find(b => !b.noteId);
    if (next) selectBatch(next.id); else newBatch();
    goStep(1); fillExportPanel();
  });
  $('expLibBtn').addEventListener('click', () => showView('library'));

  /* ---- 资料库 ---- */
  $('libNewFolder').addEventListener('click', () => createFolder(false));
  $('libSelectAll').addEventListener('click', () => {
    const list = libFiltered();
    const allOn = list.length && list.every(n => state.libSel.includes(n.id));
    state.libSel = allOn ? [] : list.map(n => n.id);
    renderLibrary();
  });
  $('libBatchSave').addEventListener('click', libraryBatchSave);
  $('libMove').addEventListener('click', async () => {
    const fid = await pickFolder('移动到哪个文件夹');
    if (fid === null || fid === undefined) return;   // 取消
    moveNotesTo(fid || null);
  });
  $('libDelete').addEventListener('click', () => deleteNotes(state.libSel.slice()));
  $('libSearch').addEventListener('input', () => renderLibrary());

  /* ---- 小弹窗 ---- */
  $('promptOk').addEventListener('click', () => closePrompt($('promptInput').value.trim()));
  $('promptCancel').addEventListener('click', () => closePrompt(null));
  $('promptInput').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); closePrompt($('promptInput').value.trim()); }
    if (e.key === 'Escape') { e.preventDefault(); closePrompt(null); }
  });
  $('promptOverlay').addEventListener('click', e => { if (e.target === $('promptOverlay')) closePrompt(null); });
  $('pickCancel').addEventListener('click', () => {
    $('pickOverlay').classList.add('hidden');
    const r = promptResolve; promptResolve = null; if (r) r(null);
  });

  $('progCancel').addEventListener('click', () => { state.cancelled = true; });
  $('viewerClose').addEventListener('click', () => $('viewer').classList.add('hidden'));
  $('viewer').addEventListener('click', e => { if (e.target === $('viewer')) $('viewer').classList.add('hidden'); });

  $('noteTitle').addEventListener('change', () => {
    const n = currentNote();
    if (!n) return;
    n.title = $('noteTitle').value.trim() || n.title;
    saveMeta('notes', state.notes); renderLibrary(); fillExportPanel();
  });

  // 笔记交互（事件委托，公式重渲染后依然生效）
  let insImgPage = -1;
  $('notePages').addEventListener('blur', e => {
    const el = e.target.closest('.text-line');
    if (!el) return;
    const { page } = noteFromEl(el);
    if (!page) return;
    const lines = page.text.split('\n');
    lines[+el.dataset.line] = el.innerText.replace(/\u00a0/g, '');
    page.text = lines.join('\n');
    saveMeta('notes', state.notes);
  }, true);
  $('notePages').addEventListener('click', e => {
    const goCloud = e.target.closest('[data-goto-cloud]');
    if (goCloud) {
      state.cloudEnabled = true;
      $('optCloudEnabled').checked = true;
      saveMeta('optCloudEnabled', true);
      switchTab('settings');
      $('cloudFields').classList.remove('hidden');
      setTimeout(() => $('cloudApiKey').focus(), 300);
      return;
    }
    const ckEdit = e.target.closest('[data-ck-edit]');
    if (ckEdit) {
      const row = ckEdit.closest('.ck-line');
      const { page } = noteFromEl(row);
      if (page) {
        const line = +row.dataset.line;
        openCircuitEditor(line, +row.closest('.np-text').dataset.page, Circuit.markerNet(page.text.split('\n')[line]));
      }
      return;
    }
    const insCk = e.target.closest('[data-insck]');
    if (insCk) { openCircuitEditor(-1, +insCk.dataset.insck, null); return; }
    const grEdit = e.target.closest('[data-gr-edit]');
    if (grEdit) {
      const row = grEdit.closest('.gr-line');
      const { page } = noteFromEl(row);
      if (page) {
        const line = +row.dataset.line;
        openGraphEditor(line, +row.closest('.np-text').dataset.page, Graph.markerGraph(page.text.split('\n')[line]));
      }
      return;
    }
    const insGr = e.target.closest('[data-insgr]');
    if (insGr) { openGraphEditor(-1, +insGr.dataset.insgr, null); return; }
    const imgDel = e.target.closest('[data-img-del]');
    if (imgDel) {
      const row = imgDel.closest('.img-line, .ck-line, .gr-line');
      if (!row || !row.closest('.np-text')) return;
      const { page } = noteFromEl(row);
      if (!page) return;
      const lines = page.text.split('\n');
      lines.splice(+row.dataset.line, 1);
      page.text = lines.join('\n');
      saveMeta('notes', state.notes);
      renderNotes();
      toast('插图已移除');
      return;
    }
    const imgIns = e.target.closest('[data-insimg]');
    if (imgIns) {
      insImgPage = +imgIns.dataset.insimg;
      $('insertImgFile').value = '';
      $('insertImgFile').click();
      return;
    }
    // 只有点行尾图标才打开公式面板。点公式本体现在只选中文字，方便照着原图核对、复制。
    const mathBtn = e.target.closest('[data-math-edit]');
    if (mathBtn) {
      const math = mathBtn.closest('.math-line');
      if (math) openMathEditor(math);
      return;
    }
    const zoom = e.target.closest('[data-zoom]');
    if (zoom) { openViewer(zoom.dataset.zoom); return; }
    // 插图点一下放大看细节（电路图标注很小，卡片里看不清）
    const pic = e.target.closest('.img-line-pic');
    if (pic) { openViewer(pic.getAttribute('src')); return; }
    const view = e.target.closest('[data-view]');
    if (view) {
      const { page } = noteFromEl(view);
      if (page) openViewer(page.orig);
      return;
    }
    const copy = e.target.closest('[data-copy]');
    if (copy) {
      const { page } = noteFromEl(copy);
      if (page) navigator.clipboard.writeText(page.text)
        .then(() => toast('已复制')).catch(() => toast('复制失败，请手动选择'));
    }
  });

  // 手动插图：自动划区漏掉的电路图 / 波形图，可以从图片文件补进这一页
  $('insertImgFile').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const note = currentNote();
    const page = note && note.pages[insImgPage];
    if (!page) { toast('请先转换出笔记'); return; }
    try {
      let url = await fileToDataUrl(f);
      url = await compressDataUrl(url, 1600);
      const lines = page.text.split('\n');
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      lines.push(imgMarker('电路图', url));
      page.text = lines.join('\n');
      saveMeta('notes', state.notes);
      renderNotes();
      toast('电路图已插入这一页');
    } catch (err) {
      console.warn('插图失败', err);
      toast('图片插入失败');
    }
  });

  document.querySelectorAll('input[name=lang]').forEach(r => r.addEventListener('change', e => {
    state.lang = e.target.value; state.workerReady = false;
    setEngineStatus('', '语言已切换，下次识别时重新加载');
  }));
  $('optHighAccuracy').addEventListener('change', e => { state.highAccuracy = e.target.checked; saveMeta('optHighAccuracy', state.highAccuracy); });
  $('optMathEnabled').addEventListener('change', e => { state.mathEnabled = e.target.checked; saveMeta('optMathEnabled', state.mathEnabled); renderNotes(); });
  $('optCloudEnabled').addEventListener('change', e => {
    state.cloudEnabled = e.target.checked;
    saveMeta('optCloudEnabled', state.cloudEnabled);
    $('cloudFields').classList.toggle('hidden', !state.cloudEnabled);
    $('cloudRedoBtn').disabled = !state.cloudEnabled || !currentNote();
  });
  $('optCloudBands').addEventListener('change', e => {
    state.cloudBands = e.target.checked;
    saveMeta('optCloudBands', state.cloudBands);
  });
  $('optRegionPlan').addEventListener('change', e => {
    state.regionPlan = e.target.checked;
    saveMeta('optRegionPlan', state.regionPlan);
  });
  $('cloudTestBtn').addEventListener('click', testCloudConnection);
  $('diagBtn').addEventListener('click', runDiag);
  $('cloudRedoBtn').addEventListener('click', redoNote);
  $('gapFillBtn').addEventListener('click', () => runAiSuggest('gap'));
  $('reviewBtn').addEventListener('click', () => runAiSuggest('review'));

  /* ---- 函数图像编辑器 ---- */
  $('grClose').addEventListener('click', closeGraphEditor);
  $('grCancel').addEventListener('click', closeGraphEditor);
  $('grApply').addEventListener('click', grApply);
  const grAddHandler = () => grAddFunc('x');
  $('grAddFn').addEventListener('click', grAddHandler);
  // 列表里的增删/输入/颜色/显隐：事件委托，重渲染后依然生效
  $('grFuncs').addEventListener('click', e => {
    const del = e.target.closest('[data-gr-del]');
    if (del && grG.funcs.length > 1) {
      grG.funcs.splice(+del.dataset.grDel, 1); grRenderFuncs(); return;
    }
    const dot = e.target.closest('.gr-fn-dot');
    if (dot) grDraw(); // color input 的 input 事件另处理
  });
  $('grFuncs').addEventListener('input', e => {
    const row = e.target.closest('.gr-fn');
    if (!row) return;
    const i = +row.dataset.grI;
    if (!grG.funcs[i]) return;
    if (e.target.type === 'text') { grG.funcs[i].expr = e.target.value; grDraw(); }
    else if (e.target.type === 'color') { grG.funcs[i].color = e.target.value; grDraw(); }
  });
  // 常用函数快捷插入
  const QUICK = ['sin(x)', 'cos(x)', 'tan(x)', 'x^2', 'x^3', 'sqrt(x)', 'ln(x)', 'exp(x)', '1/x', 'abs(x)', 'sin(x)/x', 'e^(-x^2)'];
  $('grQuick').innerHTML = QUICK.map(q => `<button type="button" data-gr-quick="${escapeHtml(q)}">${escapeHtml(q)}</button>`).join('');
  $('grQuick').addEventListener('click', e => {
    const b = e.target.closest('[data-gr-quick]');
    if (!b) return;
    if (grG.funcs.length >= 5) return;
    const i = grG.funcs.length - 1;
    if (!grG.funcs[i].expr.trim()) grG.funcs[i].expr = b.dataset.grQuick;
    else grAddFunc(b.dataset.grQuick);
    grRenderFuncs();
  });
  ['grXmin', 'grXmax', 'grYmin', 'grYmax'].forEach(id => {
    $(id).addEventListener('change', e => {
      grG[id.slice(2).toLowerCase()] = +e.target.value;
      grDraw();
    });
  });
  $('grGrid').addEventListener('change', e => { grG.grid = e.target.checked; grDraw(); });

  /* ---- 电路图编辑器 ---- */
  $('ckClose').addEventListener('click', closeCircuitEditor);
  $('ckCancel').addEventListener('click', closeCircuitEditor);
  $('ckApply').addEventListener('click', ckApply);
  $('ckUndo').addEventListener('click', ckUndo);
  $('ckRedo').addEventListener('click', ckRedo);
  $('ckClear').addEventListener('click', () => {
    if (!ckNet.parts.length) return;
    ckPush(); ckNet = Circuit.newNet(); ckSel = ''; ckDraw();
  });
  $('ckPalette').addEventListener('click', e => {
    const b = e.target.closest('[data-ck-add]');
    if (b) ckAddPart(b.dataset.ckAdd);
  });
  $('ckProps').addEventListener('input', e => {
    const p = Circuit.partById(ckNet, ckSel);
    if (!p) return;
    if (e.target.id === 'ckPLabel') p.label = e.target.value;
    else if (e.target.id === 'ckPValue') p.value = e.target.value;
    else return;
    // 属性输入不进撤销栈（每敲一个字都压栈会把历史冲掉）；面板不重画，免得输入框失焦
    const row = $('ckCanvas').querySelector(`[data-part="${p.id}"]`);
    if (row) {
      let lab = $('ckCanvas').querySelector(`.ck-label[data-for="${p.id}"]`);
      if (lab) lab.textContent = [p.label, p.value].filter(Boolean).join(' ');
    }
  });
  $('ckProps').addEventListener('click', e => {
    const p = Circuit.partById(ckNet, ckSel);
    const rot = e.target.closest('[data-ck-rot]');
    if (rot && p) {
      ckPush(); p.rot = (((p.rot || 0) + (+rot.dataset.ckRot)) % 360 + 360) % 360; ckDraw(); return;
    }
    if (e.target.closest('[data-ck-delpart]') && p) { ckPush(); Circuit.removePart(ckNet, p.id); ckSel = ''; ckDraw(); return; }
    if (e.target.closest('[data-ck-delwire]')) {
      ckPush(); ckNet.wires = ckNet.wires.filter(w => w.id !== ckSel); ckSel = ''; ckDraw(); return;
    }
  });
  // 画布：mousedown 决定是拖元件 / 拉线 / 选中；move 与 up 挂 document，拖出画布也不丢
  $('ckCanvas').addEventListener('mousedown', e => {
    const pin = e.target.closest('[data-pin-part]');
    if (pin) {
      e.preventDefault();
      ckPush();
      ckLink = { part: pin.dataset.pinPart, pin: +pin.dataset.pin, x: 0, y: 0 };
      const q = ckPoint(e); ckLink.x = q.x; ckLink.y = q.y;
      ckDraw();
      const hint = $('ckStageHint');
      if (hint) hint.innerHTML = '<b>拖到另一个引脚的圆点上放手</b>';
      return;
    }
    const partEl = e.target.closest('[data-part]');
    if (partEl) {
      e.preventDefault();
      const id = partEl.dataset.part;
      ckSel = id;
      const p = Circuit.partById(ckNet, id);
      const q = ckPoint(e);
      ckDrag = { id, dx: p.x - q.x, dy: p.y - q.y, moved: false };
      ckPush();
      ckDraw();
      return;
    }
    const wireEl = e.target.closest('[data-wire]');
    if (wireEl) { ckSel = wireEl.dataset.wire; ckDraw(); return; }
    ckSel = ''; ckDraw();
  });
  document.addEventListener('mousemove', e => {
    if (ckDrag) {
      const p = Circuit.partById(ckNet, ckDrag.id);
      if (!p) return;
      const q = ckPoint(e);
      p.x = Math.round(Math.max(30, Math.min(Circuit.VB_W - 30, q.x + ckDrag.dx)));
      p.y = Math.round(Math.max(30, Math.min(Circuit.VB_H - 30, q.y + ckDrag.dy)));
      ckDrag.moved = true;
      ckDraw();
    } else if (ckLink) {
      const q = ckPoint(e); ckLink.x = q.x; ckLink.y = q.y;
      const cv = $('ckCanvas');
      const rubber = cv && cv.querySelector('[data-ck-rubber]');
      if (rubber) {
        const from = Circuit.pinPos(Circuit.partById(ckNet, ckLink.part), ckLink.pin);
        if (from) rubber.setAttribute('d', Circuit.wirePath(from, q));
      }
    }
  });
  document.addEventListener('mouseup', e => {
    if (ckLink) {
      // 用落点坐标找最近的引脚，不依赖 e.target——mousedown 时画布重绘过，
      // 鼠标底下的 DOM 已经换了一张，event.target 可能是被替换掉的旧节点。
      let pin = e.target && e.target.closest && e.target.closest('[data-pin-part]');
      if (!pin) {
        const cv = $('ckCanvas');
        const q = ckPoint(e);
        let best = null, bestD = 18;
        if (cv) cv.querySelectorAll('[data-pin-part]').forEach(el => {
          const d = Math.hypot(+el.getAttribute('cx') - q.x, +el.getAttribute('cy') - q.y);
          if (d < bestD) { bestD = d; best = el; }
        });
        pin = best;
      }
      if (pin) {
        const to = [pin.dataset.pinPart, +pin.dataset.pin];
        const w = Circuit.addWire(ckNet, [ckLink.part, ckLink.pin], to);
        if (w) ckSel = w.id;
      }
      ckLink = null;
      const hint = $('ckStageHint');
      if (hint) hint.textContent = '点左边元件放上来；从元件边缘的圆点拖到另一个圆点就连线';
      ckDraw();
    }
    if (ckDrag) { ckDrag = null; }
  });
  $('ckCanvas').addEventListener('dblclick', e => {
    const p = e.target.closest('[data-part]');
    if (p && Circuit.PARTS[Circuit.partById(ckNet, p.dataset.part).type]) {
      const inp = $('ckPValue'); if (inp) inp.focus();
    }
  });
  document.addEventListener('keydown', e => {
    if ($('ckOverlay').classList.contains('hidden')) return;
    if (e.key === 'Escape') { closeCircuitEditor(); return; }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea') return;
      if (!ckSel) return;
      e.preventDefault();
      ckPush();
      if (Circuit.partById(ckNet, ckSel)) Circuit.removePart(ckNet, ckSel);
      else ckNet.wires = ckNet.wires.filter(w => w.id !== ckSel);
      ckSel = ''; ckDraw();
    }
  });

  /* ---- 公式编辑器（可视化：公式本身可点、可打字） ---- */
  $('mathClose').addEventListener('click', closeMathEditor);
  $('mathCancel').addEventListener('click', closeMathEditor);
  $('mathApply').addEventListener('click', applyMathEdit);
  $('mathRefImg').addEventListener('click', e => { if (e.target.src) openViewer(e.target.src); });
  $('mathTabs').addEventListener('click', e => {
    const b = e.target.closest('[data-mtab]');
    if (!b) return;
    mathTab = +b.dataset.mtab;
    renderMathPalette();
  });
  $('mathGrid').addEventListener('click', e => {
    const b = e.target.closest('[data-snip]');
    if (b) insertSnippet(b.dataset.snip);
  });
  // 点公式：先切到那一行，再按点击的横向位置把光标放过去。
  // 用 mousedown 抢在浏览器改动焦点之前，否则透明输入框会先失焦、键盘就没地方去了。
  $('mathPaper').addEventListener('mousedown', e => {
    if (!mEdit) return;
    const row = e.target.closest('.me-row');
    if (!row) return;
    e.preventDefault();
    const idx = +row.dataset.row;
    if (idx !== mEdit.cur) mActivate(idx, null);
    const tex = document.querySelector('#mathPaper .me-row.editing .me-tex');
    const pos = mCaretFromX(tex, e.clientX);
    const ta = $('mathType');
    try { ta.focus({ preventScroll: true }); } catch (err) { ta.focus(); }
    ta.setSelectionRange(pos, pos);
    paintCaret();
  });
  // 拖动选中一段字符（选中后点符号会把它包进去）
  $('mathPaper').addEventListener('mousemove', e => {
    if (!mEdit || e.buttons !== 1) return;
    const row = e.target.closest('.me-row');
    if (!row || +row.dataset.row !== mEdit.cur) return;
    const tex = row.querySelector('.me-tex');
    const ta = $('mathType');
    const pos = mCaretFromX(tex, e.clientX);
    ta.setSelectionRange(ta.selectionStart, pos);
    paintCaret();
  });

  /* 透明输入框：键盘、输入法、选区都走原生，界面只显示渲染结果 */
  $('mathType').addEventListener('input', () => {
    if (!mEdit) return;
    mEdit.rows[mEdit.cur] = $('mathType').value;
    renderMathEditor();
    syncSrcBox();
  });
  $('mathType').addEventListener('keydown', e => {
    if (!mEdit) return;
    const ta = e.currentTarget;
    if (e.key === 'Tab') { e.preventDefault(); jumpSlot(e.shiftKey ? -1 : 1); return; }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); applyMathEdit(); return; }
    if (e.key === 'Escape') { e.preventDefault(); closeMathEditor(); return; }
    if (e.key === 'Enter') { e.preventDefault(); mSplitRow(); return; }
    if (e.key === 'ArrowDown' && mEdit.cur < mEdit.rows.length - 1) { e.preventDefault(); mActivate(mEdit.cur + 1, null); return; }
    if (e.key === 'ArrowUp' && mEdit.cur > 0) { e.preventDefault(); mActivate(mEdit.cur - 1, null); return; }
    if (e.key === 'Backspace' && ta.selectionStart === 0 && ta.selectionEnd === 0 && mEdit.cur > 0) {
      e.preventDefault(); mMergePrev();
    }
  });
  document.addEventListener('selectionchange', () => {
    if (mEdit && document.activeElement === $('mathType')) paintCaret();
  });
  // 源码可折叠：默认完全藏起来，只有想整体粘贴/核对时才展开
  $('mathSrcToggle').addEventListener('click', () => {
    if (!mEdit) return;
    const box = $('mathSrc');
    const hide = !box.classList.contains('hidden');
    if (hide) {
      $('mathSrc').value = mEdit.rows.join('\n');
      box.classList.add('hidden');
      $('mathSrcToggle').textContent = '显示 LaTeX 源码';
      $('mathType').focus();
      return;
    }
    syncSrcBox();
    box.classList.remove('hidden');
    $('mathSrcToggle').textContent = '隐藏 LaTeX 源码';
    box.value = mEdit.rows.join('\n');
    box.focus();
  });
  $('mathSrc').addEventListener('input', () => {
    if (!mEdit) return;
    const rows = $('mathSrc').value.split('\n');
    mEdit.rows = rows.length ? rows : [''];
    mEdit.cur = Math.min(mEdit.cur, mEdit.rows.length - 1);
    $('mathType').value = mEdit.rows[mEdit.cur] || '';
    renderMathEditor();
  });
  $('mathRowAdd').addEventListener('click', () => {
    if (!mEdit) return;
    mEdit.rows.splice(mEdit.cur + 1, 0, '');
    mActivate(mEdit.cur + 1, 0);
  });
  $('mathRowDel').addEventListener('click', () => {
    if (!mEdit) return;
    if (mEdit.rows.length === 1) { mEdit.rows[0] = ''; mActivate(0, 0); return; }
    mEdit.rows.splice(mEdit.cur, 1);
    mActivate(Math.max(0, mEdit.cur - 1), null);
  });
  // 点遮罩空白处关掉（但别在选中文字时误关）
  $('mathOverlay').addEventListener('click', e => { if (e.target === $('mathOverlay')) closeMathEditor(); });

  /* ---- AI 建议审阅 ---- */
  $('rvClose').addEventListener('click', () => closeReview());
  $('rvCancel').addEventListener('click', () => closeReview());
  $('rvApply').addEventListener('click', applyReview);
  $('rvList').addEventListener('change', e => {
    const cb = e.target.closest('[data-rv]');
    if (!cb) return;
    rvItems[+cb.dataset.rv].checked = cb.checked;
    updateRvCount();
  });
  $('rvToggleAll').addEventListener('click', () => {
    const allOn = rvItems.every(i => i.checked);
    rvItems.forEach(i => i.checked = !allOn);
    $('rvList').querySelectorAll('[data-rv]').forEach(cb => { cb.checked = !allOn; });
    updateRvCount();
  });
  $('cloudProvider').addEventListener('change', e => {
    const cfg = CloudOCR.applyPreset(e.target.value);
    $('cloudModel').value = cfg.model;
    $('cloudEndpoint').value = cfg.endpoint;
    const tips = {
      zhipu: '智谱：打开链接 → 注册 → API Keys → 复制粘贴。GLM-4.6V-Flash 免费，日常课堂足够用。',
      siliconflow: '硅基流动：注册后在「API 密钥」创建。Qwen2.5-VL 有免费额度，浏览器可直接用。',
      dashscope: '阿里百炼：开通后创建 API Key。qwen-vl 新用户有免费额度，浏览器可直接用。',
      custom: '自定义：填任意 OpenAI 兼容的 chat/completions 地址、模型名和密钥。'
    };
    $('cloudTip').textContent = tips[e.target.value] || '';
    const preset = CloudOCR.getPresets()[e.target.value];
    $('cloudKeyLink').href = preset.keyUrl || '#';
    $('cloudKeyLink').style.display = preset.keyUrl ? '' : 'none';
    if (!CloudOCR.hasProxy() && preset.cors === false) {
      cloudStatus('该服务商不允许浏览器直连，请换一个', 'err');
    } else {
      cloudStatus('配置已保存');
    }
  });
  ['cloudApiKey', 'cloudModel', 'cloudEndpoint'].forEach(id => {
    $(id).addEventListener('change', () => {
      CloudOCR.saveConfig({
        apiKey: $('cloudApiKey').value.trim(),
        model: $('cloudModel').value.trim(),
        endpoint: $('cloudEndpoint').value.trim()
      });
      cloudStatus('配置已保存');
    });
  });
  $('optAutoEnhance').addEventListener('change', e => { state.autoEnhance = e.target.checked; saveMeta('optAutoEnhance', state.autoEnhance); });
  $('optAutoRefine').addEventListener('change', e => { state.autoRefine = e.target.checked; saveMeta('optAutoRefine', state.autoRefine); renderNotes(); });
  $('optKeepOriginal').addEventListener('change', e => { state.keepOriginal = e.target.checked; saveMeta('optKeepOriginal', state.keepOriginal); renderNotes(); });
  $('preloadBtn').addEventListener('click', () => { preloadLocalEngine({ toast: true }); });
  $('clearBtn').addEventListener('click', async () => {
    if (!confirm('确定清空所有照片、批次和笔记吗？此操作无法恢复。')) return;
    await dbClear('photos'); await dbClear('meta');
    state.photos = []; state.notes = []; state.currentNoteId = null;
    state.batches = []; state.folders = []; state.activeBatchId = null;
    state.libSel = []; state.libFolder = 'all';
    $('noteTitle').value = '';
    renderPhotos(); renderNotes(); renderLibrary(); fillExportPanel(); toast('已清空所有数据');
  });

  // PWA 安装
  let deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault(); deferredPrompt = e; $('installBtn').hidden = false;
  });
  $('installBtn').addEventListener('click', async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') toast('正在安装到桌面…');
    deferredPrompt = null; $('installBtn').hidden = true;
  });
}

/* ============ 启动 ============ */
async function init() {
  // 先绑事件再碰存储：IndexedDB 在某些环境（隐私模式、file://）会直接失败，
  // 之前 init 在第一行就 await openDB，失败后 bindEvents 根本执行不到，整个界面变成死页。
  bindEvents();
  // 侧边栏状态放在最前面：等数据库读完再设置的话，用户已经点了收起也会被这次调用覆盖回去
  let mini = false;
  try { mini = localStorage.getItem('sn_sidebar_mini') === '1'; } catch (e) {}
  applySidebarMini(mini);
  let dbErr = null;
  try {
    await openDB();
    const stored = await dbGetAll('photos');
    state.photos = stored.sort((a, b) => (a.order || 0) - (b.order || 0));
    state.notes = (await getMeta('notes')) || [];
    state.currentNoteId = (await getMeta('currentNoteId')) || null;
    state.autoEnhance = (await getMeta('optAutoEnhance')) !== false;
    state.autoRefine = (await getMeta('optAutoRefine')) !== false;
    state.keepOriginal = (await getMeta('optKeepOriginal')) !== false;
    state.highAccuracy = (await getMeta('optHighAccuracy')) !== false;
    state.mathEnabled = (await getMeta('optMathEnabled')) !== false;
    state.cloudEnabled = (await getMeta('optCloudEnabled')) === true;
    state.cloudBands = (await getMeta('optCloudBands')) !== false;
    state.regionPlan = (await getMeta('optRegionPlan')) !== false;
    // 老笔记里存的是"一整坨 aligned 公式"，既渲染不出也编辑不了。
    // 启动时统一摊平成"一行一公式"，顺便把页头/标题里残留的占位符换掉。
    let migrated = 0;
    state.notes.forEach(n => {
      (n.pages || []).forEach(p => {
        const t = normalizeMathText(p.text || '');
        if (t !== p.text) { p.text = t; migrated++; }
        if (!p.h || /^\$\$/.test(p.h) || /识别失败|手动输入/.test(p.h)) {
          const h = titleFromText(p.text, 1);
          if (h && h !== p.h) { p.h = h; migrated++; }
        }
      });
      if (!n.title || /识别失败|手动输入|未命名/.test(n.title)) {
        const t = firstTitle(n.pages || []);
        if (t) { n.title = t; migrated++; }
      }
    });
    if (migrated) {
      await saveMeta('notes', state.notes);
      console.log('[迁移] 已整理 ' + migrated + ' 处旧公式/标题');
    }

    /* ---- 批次 / 文件夹：老数据没有这两个概念，启动时补上 ---- */
    state.batches = (await getMeta('batches')) || [];
    state.folders = (await getMeta('folders')) || [];
    state.activeBatchId = (await getMeta('activeBatchId')) || null;

    let batchFixed = 0;
    // 旧版本的照片没有 batchId：按导入顺序兜进一个"原有照片"批次，别让它们在某处消失
    const orphans = state.photos.filter(p => !p.batchId);
    if (orphans.length) {
      const b = { id: uid(), name: '原有照片', time: stampName(), folderId: null, noteId: null, createdAt: Date.now() };
      state.batches.push(b);
      orphans.forEach(p => { p.batchId = b.id; });
      batchFixed += orphans.length;
      for (const p of orphans) await dbPut('photos', { ...p, blob: null });
    }
    // 旧笔记没有归属：挂到同名/同批次上，都没有就留空（导出时再选文件夹）
    state.notes.forEach(n => {
      if (n.folderId === undefined) n.folderId = null;
      if (!n.batchId) {
        const b = state.batches.find(x => x.noteId === n.id) ||
          state.batches.find(x => x.id === n.batchId);
        if (b) { b.noteId = n.id; n.batchId = b.id; }
      }
    });
    state.batches.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (state.batches.length) {
      if (!state.batches.some(b => b.id === state.activeBatchId)) {
        state.activeBatchId = state.batches[0].id;
      }
      // 批次里有笔记就把当前笔记对齐，打开第 2 步看到的是这一批
      const ab = state.batches.find(b => b.id === state.activeBatchId);
      if (ab) {
        if (ab.noteId && state.notes.some(n => n.id === ab.noteId)) {
          state.currentNoteId = ab.noteId;
        } else {
          // 这一批还没转换，但上次存的 currentNoteId 是别的批次的笔记 —— 清掉，
          // 不然重启后第 2/3 步又显示上一轮的产物。
          const cur = state.notes.find(n => n.id === state.currentNoteId);
          if (cur && cur.batchId) state.currentNoteId = null;
        }
      }
    }
    // 不再兜底到 notes[0]：那会把"最近一份笔记"当成"这一轮的笔记"。
    if (batchFixed || state.batches.length) {
      await saveMeta('batches', state.batches);
      await saveMeta('folders', state.folders);
      await saveMeta('activeBatchId', state.activeBatchId);
      await saveMeta('notes', state.notes);
    }
  } catch (e) {
    // 存储不可用：继续把界面跑起来，只提示原因，别让用户面对一个点了没反应的页面
    dbErr = e;
    console.error('[初始化] 本地存储不可用', e);
  }

  $('optAutoEnhance').checked = state.autoEnhance;
  $('optAutoRefine').checked = state.autoRefine;
  $('optKeepOriginal').checked = state.keepOriginal;
  $('optHighAccuracy').checked = state.highAccuracy;
  $('optMathEnabled').checked = state.mathEnabled;
  $('optCloudBands').checked = state.cloudBands;
  $('optRegionPlan').checked = state.regionPlan;
  // 云端 OCR 配置
  const cc = CloudOCR.getConfig();
  $('optCloudEnabled').checked = state.cloudEnabled;
  $('cloudFields').classList.toggle('hidden', !state.cloudEnabled);
  $('cloudProvider').value = cc.provider;
  $('cloudApiKey').value = cc.apiKey || '';
  $('cloudModel').value = cc.model || '';
  $('cloudEndpoint').value = cc.endpoint || '';
  const preset = CloudOCR.getPresets()[cc.provider];
  if (preset && preset.keyUrl) $('cloudKeyLink').href = preset.keyUrl;
  // 浏览器里智谱不通（无 CORS），把选项标出来，别让人选了才发现用不了
  if (!CloudOCR.hasProxy()) {
    const zOpt = $('cloudProvider').querySelector('option[value="zhipu"]');
    if (zOpt) zOpt.textContent = '智谱 GLM-4.6V-Flash（免费 · 仅桌面版可用）';
  }
  // 浏览器里智谱不通（无 CORS），把选项标出来，别让人选了才发现用不了
  if (!CloudOCR.hasProxy() && cc.provider === 'zhipu') {
    cloudStatus('浏览器无法直连智谱，请改选硅基流动', 'err');
  } else {
    cloudStatus(CloudOCR.hasCredentials() ? '已配置密钥' : '未配置');
  }
  // 工作台落点：有可转换的批次就停在第 1 步，否则也停在第 1 步（新用户从导入开始）
  showView('workbench');
  goStep(1);
  renderPhotos();
  renderNotes();
  renderLibrary();
  fillExportPanel();
  if (dbErr) toast('本地存储不可用：' + convErrorHint(dbErr), 9000);

  // 首次进入就预热本地引擎：先把界面画出来，再在后台加载模型，
  // 等用户点「开始转换」时就不用再干等 30MB 了。
  // 云端已配好则先不加载本地（识别走云端），需要时再按需起。
  const autoPreload = () => {
    if (cloudUsable()) { updateEngineChip('', '云端识别已启用'); return; }
    preloadLocalEngine();
  };
  // 不看 visibilityState：Electron 窗口有时启动就是 hidden（最小化/被遮挡），
  // 只等 visibilitychange 会一直等不到，引擎就永远不预热。晚 1.8s 直接加载更可靠。
  setTimeout(autoPreload, 1800);

  // 注册 Service Worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW register failed', e));
  }
}
// 调试入口：方便在控制台/自动化脚本里直接调用内部逻辑（不影响正常使用）
const APP_VERSION = '1.3';
window.addEventListener('error', ev => {
  console.error('[脚本错误]', ev.message, (ev.filename || '') + ':' + ev.lineno);
});
window.addEventListener('unhandledrejection', ev => {
  console.error('[未捕获的异步错误]', ev.reason);
});
window.SnapNote = { version: APP_VERSION, state, cloudUsable, recognizePage, prepareCloudImages, prepCanvas, recognizeViaRegions, cloudQuality, mathHealth, renderNoteText, renderNotes, mathBlocks, normalizeMathText, deskew, cropToContent, describeError, convErrorHint, ensureDB,
  openMathEditor, applyMathEdit, closeMathEditor, tryLatex, renderMathEditor, renderMathPalette, insertSnippet, jumpSlot,
  mActivate, mCaretFromX, mStops, mRender, paintCaret, mEdit: () => mEdit,
  showReviewPanel, applyReview, replaceLoose, findLoose, nearestLine, snippetHtml, runAiSuggest,
  closeReview, collectAiSuggest, autoRefineAfterConvert,
  // v3.0：工作台 / 资料库
  showView, goStep, switchTab, updateWizard, stepReady, toggleSidebar, applySidebarMini,
  renderPhotos, renderBatches, selectBatch, newBatch, deleteBatch, renameBatch, activeBatch, batchPhotos, batchNote,
  preloadLocalEngine, updateEngineChip, initLocalEngine,
  renderLibrary, renderLibFolders, createFolder, removeFolder, moveNotesTo, deleteNotes, renameNote,
  libFiltered, notesInFolder, fillExportPanel, doExport, buildNoteFile, noteToMd, noteToTxt, noteToDoc,
  saveFilesToLocal, askText, pickFolder, convertToNotes, importFiles, folderName, currentNote, anyNote,
  // 插图行
  imgLineInfo, imgMarker, stripImgLines, noteTextToMd, noteTextToHtml,
  // 电路图编辑器
  openCircuitEditor, closeCircuitEditor, ckAddPart, ckDraw, ckApply, ckUndo, ckRedo,
  get ckNet() { return ckNet; }, get ckSel() { return ckSel; },
  // 函数图像编辑器
  openGraphEditor, closeGraphEditor, grDraw, grAddFunc, grApply,
  get grG() { return grG; }, get grCtx() { return grCtx; } };
console.log('SnapNote v' + APP_VERSION);
init().catch(e => {
  console.error('[初始化失败]', e);
  try { toast('初始化失败：' + convErrorHint(e), 8000); } catch (_) { /* 页面元素都没绑好时忽略 */ }
});
