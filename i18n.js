/* 界面语言切换：简体中文 / English
 * 用法：设置页 #optLanguage 切换；偏好存 localStorage(sn_lang)。
 * 只翻译界面文案；用户笔记、公式源码、输入框内容、contenteditable 一律不动。
 * 动态生成的中文节点由 MutationObserver 跟随翻译；切回中文时按原值还原。
 */
(function (global) {
  'use strict';
  var LS = 'sn_lang';
  var lang = 'zh';
  var origText = new Map();   // textNode -> 原文
  var origAttr = new Map();   // element -> { attr: 原文 }
  var muted = false;
  try { lang = localStorage.getItem(LS) === 'en' ? 'en' : 'zh'; } catch (e) {}

  // 静态界面文案（原中文 → 英文）
  var EN = {
    '简记 SnapNote': 'SnapNote', '简记': 'SnapNote', '简': 'SN',
    '工作台': 'Workspace', '资料库': 'Library', '设置': 'Settings',
    '把板书照片变成可编辑的笔记': 'Turn blackboard photos into editable notes',
    '收起侧栏': 'Collapse sidebar', '本地存储': 'Local storage', '安装': 'Install',
    '导入图片': 'Import photos', '一节板书存成一个批次': 'Each board session becomes a batch',
    '转换文字': 'Convert text', '识别 · 补全 · 查错': 'Recognize · Fill gaps · Review',
    '导出文件': 'Export files', '选格式与存放位置': 'Pick format and destination',
    '照片文件夹': 'Photo folders', '＋ 新建': '+ New',
    '一次导入的照片会存进同一个文件夹，方便整节课一起转换。双击文件夹或点 ✎ 可改名。': 'Photos imported together go into one folder, so a whole lecture can be converted at once. Double-click a folder or click ✎ to rename.',
    '拖拽板书照片到这里': 'Drop blackboard photos here',
    '或点击「导入照片」选择，可一次多选——同一次导入的照片归到同一个文件夹': 'or click “Import photos” (multiple selection supported) — photos from one import stay in one folder',
    '＋ 导入照片': '+ Import photos', '加入当前文件夹': 'Add to current folder',
    '批量增强': 'Batch enhance', '支持多选 · JPG/PNG/HEIC': 'Multiple selection · JPG/PNG/HEIC',
    '未选择批次': 'No batch selected', '张 · 已选': 'selected', '重命名': 'Rename',
    '全选 / 全不选': 'Select all / none', '删除文件夹': 'Delete folder',
    '还没有照片。点「导入照片」把板书照片放进来。': 'No photos yet. Click “Import photos” to add blackboard shots.',
    '这个文件夹还没有照片。点「导入照片」或把图片拖进来。': 'This folder has no photos. Click “Import photos” or drag images here.',
    '这里还没有照片': 'No photos here yet',
    '这个文件夹还没有照片': 'No photos in this folder',
    '点上方绿色按钮，或把板书照片拖进虚线框': 'Click the green button above, or drag photos into the dashed box',
    '点上方绿色按钮，把板书照片放进来': 'Click the green button above to add your photos',
    '未选择文件夹': 'No folder selected', 'OCR 识别': 'OCR', '复制文本': 'Copy text', '查看原图': 'View original',
    '未分类': 'Unfiled', '全部笔记': 'All notes', '去设置': 'Open settings',
    '点「开始转换」会一次做完：': '“Start conversion” does all of this in one pass:',
    '识别文字 → 补全缺失 → 检查错误。后两步需要云端 AI，现在还没配置，转换时只会做本地识别。': 'Recognize → fill gaps → review errors. The last two need cloud AI, which is not configured — conversion will use local recognition only.',
    '这个批次还没有转换结果。点上面的「开始转换」。': 'No results in this batch yet. Click “Start conversion” above.',
    '这个批次还没有可导出的笔记，先回第 2 步转换。': 'No notes to export in this batch — go back to step 2 and convert first.',
    '智谱 GLM-4.6V-Flash（免费 · 仅桌面版可用）': 'Zhipu GLM-4.6V-Flash (free · desktop only)',
    '当前文件夹': 'Current folder', '引擎未加载': 'Engine not loaded',
    '开始转换': 'Start conversion', '重新转换': 'Convert again', '重识别': 'Re-recognize',
    '用云端视觉大模型把这一批照片重读一遍，连笔手写、潦草板书更准。': 'Re-read this batch with the cloud vision model — better for handwriting and messy boards.',
    '重新识别': 'Recognize again', '补全缺失': 'Fill gaps',
    '找出被讲台挡住、被照片裁掉而缺失的内容，按这位老师的板书风格补齐。': 'Find content hidden by the lectern or cropped out, and suggest completions in the teacher’s style.',
    '查找缺失': 'Find gaps', '检查错误': 'Review errors',
    '审校计算、文字与识别上的错误，逐条给出「原 → 改」，你勾选后才写进笔记。': 'Check calculation, wording and OCR errors; each item shows “before → after” and is applied only if you check it.',
    '开始检查': 'Start review',
    '还没有转换结果。点上面的「开始转换」把照片变成可编辑的文字。': 'No results yet. Click “Start conversion” above to turn photos into editable text.',
    '转换完成后，文字点一下就能改；公式点行尾的小图标改。': 'After conversion, click text to type; click the small icon at the end of a formula to edit it.',
    '文字点一下就能改；公式点行尾的小图标改。改完记得「下一步」导出。': 'Click text to type; click the small icon at the end of a formula to edit it. Click “Next” to export when done.',
    '导出这一份笔记': 'Export this note',
    '选好格式和它在资料库里的位置，点「导出并保存」。': 'Pick a format and a library folder, then click “Export & save”.',
    '← 返回第 2 步校对笔记': '← Back to step 2 to proofread',
    '文件格式': 'File format', '纯文本': 'Plain text', '保存到资料库': 'Save to library',
    '＋ 新建文件夹': '+ New folder', '文件名': 'File name',
    '同时保存一份到本地（桌面版会让你选目录）': 'Also save a copy locally (desktop will ask for a folder)',
    '导出并保存': 'Export & save', '去资料库看看': 'Open library', '已保存': 'Saved',
    '继续下一个批次': 'Next batch', '打开资料库': 'Open library',
    '上一步': 'Back', '下一步': 'Next', '全选': 'Select all',
    '批量保存到本地': 'Batch save to disk', '移动到…': 'Move to…', '删除': 'Delete',
    '文件夹': 'Folder',
    '双击文件夹可改名。这里只影响归类，不会移动照片本身。': 'Double-click a folder to rename. This only changes grouping; photos stay where they are.',
    '0 份笔记': '0 notes',
    '资料库还是空的。在工作台转换完一份笔记，导出时选个文件夹就会出现在这里。': 'Library is empty. Convert a note in Workspace and choose a folder when exporting — it will appear here.',
    'OCR 识别引擎': 'OCR engine',
    '本地离线中文 + 英文识别。打开应用后会在后台自动预热引擎（约 30MB），之后无需联网；配好云端识别时改为按需加载，省一份内存。': 'Local offline Chinese + English recognition. The engine (~30MB) warms up in the background; no network needed afterwards. With cloud recognition configured it loads on demand to save memory.',
    '预加载引擎': 'Preload engine', '识别语言': 'Recognition language',
    '中文 + 英文（推荐）': 'Chinese + English (recommended)', '仅中文': 'Chinese only', '仅英文': 'English only',
    '识别精度': 'Recognition accuracy',
    '本地引擎使用': 'The local engine uses',
    '（中文专用：文本检测 + 序列识别，模型随包内置、全程离线）。识别前会自动：裁掉画面里的桌面/墙面 → 整页纠斜 → 逐行微调角度（纸面弯曲、斜拍各行角度不同）；左右双栏的版面会按栏顺序读。中文、印刷体、板书都明显强于 Tesseract，模型文件缺失时才回退 Tesseract。': '(Chinese-specific: text detection + sequence recognition, bundled and fully offline). Before recognition it removes desk/wall background, deskews the page and fine-tunes each line; two-column boards are read column by column. Much stronger than Tesseract on Chinese, print and handwriting on boards; falls back to Tesseract only if model files are missing.',
    '高精度模式（多方案融合，推荐）': 'High accuracy (multi-pass fusion, recommended)',
    '仅在使用 Tesseract 兜底时生效：对每张图用多种预处理分别识别并择优，更准但稍慢。': 'Only applies to the Tesseract fallback: several preprocessing variants are recognized and the best is chosen — more accurate but slower.',
    '识别前自动增强（自适应二值化）': 'Auto-enhance before recognition (adaptive binarization)',
    '保留原图与识别结果对照': 'Keep original photo side by side with results',
    '数学公式': 'Math formulas',
    '自动识别公式并排版显示': 'Detect formulas and typeset them automatically',
    '自动检测板书中的公式行，转成 LaTeX 并排版。文字点一下就能用键盘改，公式点行尾的小图标打开公式面板；导出 Markdown / Word / PDF 时公式会保留。': 'Detects formula lines on the board, converts them to LaTeX and typesets them. Click text to type with the keyboard; click the small icon at the end of a formula to open the formula panel. Formulas are kept when exporting to Markdown / Word / PDF.',
    '云端 AI 识别（可选 · 推荐手写板书使用）': 'Cloud AI recognition (optional · recommended for handwriting)',
    '连笔手写、潦草板书这类极端情况，本地引擎仍有上限。开启后用': 'The local engine has limits with cursive handwriting and very messy boards. When enabled, a',
    '视觉大模型': 'vision model',
    '识别——能像人一样「看懂」连笔手写和公式，准确率最高。照片仅发送给你所选的服务商，本应用不留存。': 'is used — it “reads” handwriting and formulas like a person, with the highest accuracy. Photos are sent only to your chosen provider; this app keeps no copy.',
    '启用云端 AI 识别': 'Enable cloud AI recognition',
    '转换完成后自动补全缺失、检查错误（推荐）': 'Auto fill gaps and review errors after conversion (recommended)',
    '开启后点「开始转换」一次做完：识别文字 → 补全被遮挡/被裁掉的内容 → 审校计算与文字错误。两轮建议各自列成清单，你勾选后才写进笔记，不会偷偷改。代价是每页多两次请求、整体慢一些；不需要就关掉，随时可在第 2 步手动点这两个按钮。': 'With this on, “Start conversion” does it all: recognize → suggest missing/cropped content → review calculation and wording errors. Each pass lists suggestions separately and nothing is written unless you check it. Costs two extra requests per page; turn it off any time and run the two steps manually in step 2.',
    '分区识别：先划区域、定阅读顺序，再逐区识别（推荐）': 'Region planning: detect areas and reading order first (recommended)',
    '让 AI 先判断画面里有几块内容（标题 / 正文 / 公式 / 图示）以及该按什么顺序读，再把每块单独放大识别，最后按顺序拼起来。多栏板书不会串行、小字更清楚、长板书不会被长度截断。代价是请求次数 = 区域数 + 1。': 'AI first identifies the areas (title / text / formula / figure) and their reading order, then recognizes each enlarged area and joins them in order. Multi-column boards stay in order, small text is clearer, and long boards avoid length limits. Cost: requests = number of regions + 1.',
    '工作台第 2 步还有三个并列按钮，随时可以手动再跑：': 'Step 2 of Workspace has three buttons you can run manually at any time:',
    '——换云端模型再读一遍；': '— re-read with the cloud model;',
    '——找出被讲台挡住、被照片裁掉的内容；': '— find content hidden by the lectern or cropped out;',
    '——审校公式与文字，逐条给出「原 → 改」。补全和查错都只列建议，你勾选之后才写进笔记。': '— review formulas and text with “before → after” suggestions. Both only list suggestions; nothing is applied until you check it.',
    '长板书切段精读（识别率更高）': 'Split long boards into bands (more accurate)',
    '未启用分区识别时的备用方案：云端识别前自动倾斜校正、裁掉无关背景，长板书再切成 2–4 段分别识别后拼接。': 'Fallback when region planning is off: deskew, remove background, then split long boards into 2–4 bands and join the results.',
    '服务商（推荐智谱，永久免费）': 'Provider (Zhipu recommended, free forever)',
    '智谱 GLM-4.6V-Flash（免费 · 推荐）': 'Zhipu GLM-4.6V-Flash (free · recommended)',
    '硅基流动 Qwen2.5-VL（有免费额度）': 'SiliconFlow Qwen2.5-VL (free quota)',
    '阿里百炼 qwen-vl-flash（限时免费）': 'Alibaba Bailian qwen-vl-flash (limited free)',
    '自定义（OpenAI 兼容）': 'Custom (OpenAI-compatible)',
    '测试连接': 'Test connection', '获取密钥 ↗': 'Get API key ↗', '未配置': 'Not configured',
    '智谱：打开链接 → 注册 → API Keys → 复制粘贴到上方。GLM-4V-Flash 永久免费，日常课堂足够用。': 'Zhipu: open the link → sign up → API Keys → copy and paste above. GLM-4V-Flash is free forever and enough for everyday lectures.',
    '自检': 'Diagnostics',
    '遇到识别失败、连不上云端时点一下，会实测运行环境、本地存储、OCR 引擎和云端接口，并生成一段可复制的报告。': 'If recognition fails or the cloud is unreachable, run this to test the runtime, local storage, OCR engine and cloud API, then copy a report.',
    '运行自检': 'Run diagnostics', '数据管理': 'Data management',
    '所有照片与笔记仅保存在本机，不会上传。删除后无法恢复。': 'All photos and notes stay on this device and are never uploaded. Deletion cannot be undone.',
    '清空所有数据': 'Erase all data',
    '课堂板书批量转笔记 · Windows / Android · 离线可用': 'Batch board photos into editable notes · Windows / Android · works offline',
    '界面语言': 'Interface language',
    '简体中文': '简体中文', 'English': 'English',
    '切换后整个界面立即变为所选语言，偏好保存在本机。': 'The whole interface switches immediately; the preference is saved on this device.',
    '编辑公式': 'Edit formula', '在公式上点位置即可修改，不用看源码': 'Click a spot in the formula to edit it — no LaTeX source needed',
    '这条公式没能解析，点这里可以改源码': 'This formula could not be parsed — click here to edit its source',
    '原图对照': 'Original photo', '看清哪个符号不对，直接在左边公式上点它': 'See which symbol is wrong, then click it in the formula on the left',
    '显示 LaTeX 源码': 'Show LaTeX source',
    '点公式里的位置就能改 · 符号面板点一下就插到光标处': 'Click a spot in the formula to edit · click a symbol to insert at the caret',
    '点公式里的位置就能改 · 符号面板点一下就插到光标处 · Ctrl+Enter 保存': 'Click a spot in the formula to edit · click a symbol to insert · Ctrl+Enter to save',
    '+ 一行': '+ Line', '删除这行': 'Delete line', '取消': 'Cancel', '保存': 'Save',
    'AI 建议': 'AI suggestions', '应用选中项': 'Apply selected', '新建文件夹': 'New folder',
    '确定': 'OK', '移动到哪个文件夹': 'Move to which folder',
    '正在识别板书': 'Recognizing board', '本地 OCR 引擎处理中…': 'Local OCR engine working…',
    'AI 审校结果': 'AI review results', 'AI 建议补全': 'AI gap-fill suggestions',
    'AI 补全缺失内容': 'AI gap filling', 'AI 审校错误': 'AI error review',
    '准备': 'Preparing', '逐页分析': 'Analyzing pages', '整理建议': 'Organizing suggestions',
    '收集建议': 'Collecting suggestions', '应用选中项': 'Apply selected',
    '还没写完': 'Incomplete', '这里缺东西': 'Something is missing here',
    '原文': 'Original', '改为': 'Change to', '原文片段 → 改后片段': 'Original → revised',
    '关闭': 'Close', '全选': 'Select all', '已保存': 'Saved', '已取消': 'Cancelled',
    '没有发现问题': 'No issues found', '没有发现可疑处': 'Nothing suspicious found',
    '没有发现明显错误，这页看起来是对的': 'No obvious errors — this page looks right',
    '没有找到明显缺失的内容': 'No obvious gaps found',
    '应用选中项': 'Apply selected', '公式已更新': 'Formula updated', '公式已删除': 'Formula deleted',
    '转换失败/引擎失败/云端连不上': 'Conversion / engine / cloud failure',
    '识别失败': 'Recognition failed', '失败': 'Failed', '成功': 'Success',
    '云端连通': 'Cloud connected', '未开启': 'Off', '已开启': 'On',
    '连接中…': 'Connecting…', '连接成功': 'Connected', '连接失败：': 'Connection failed: ',
    '云端连接成功': 'Cloud connected', '云端返回空结果': 'Cloud returned an empty result',
    '云端识别失败：': 'Cloud recognition failed: ', '云端开关': 'Cloud toggle',
    '本地引擎': 'Local engine', '本地重新识别': 'Re-recognize locally',
    '识别失败，请点击文本手动输入': 'Recognition failed — click the text to type manually',
    '请先在设置里配置云端 AI': 'Configure cloud AI in Settings first',
    '请先在设置里配置云端 AI 识别': 'Configure cloud AI recognition in Settings first',
    '请先填 API Key': 'Enter an API key first', '没填密钥': 'No API key entered',
    '不同': 'Different', '正常': 'Normal', '失败：': 'Failed: ',
    '未知原因': 'Unknown reason', '未填': 'Not filled', '未填写': 'Not filled',
    '未命名笔记': 'Untitled note', '未选择批次': 'No batch selected',
    '重试': 'Retry', '正在重试': 'Retrying', '跳过（未填密钥）': 'Skip (no API key)',
    '语言': 'Language', '版本': 'Version', '运行环境': 'Environment',
    '打开数据库': 'Open database', '数据': 'Data',
    '清空': 'Clear', '返回': 'Back', '继续': 'Continue',
    '常用': 'Common', '函数': 'Functions', '积分求导': 'Integrals & derivatives',
    '希腊字母': 'Greek letters', '关系集合': 'Relations & sets', '结构': 'Structures',
    '电子电路': 'Electronics', '模拟电路': 'Analog circuits', '数字电路': 'Digital circuits',
    '编辑函数图像': 'Edit function graph', '函数图像': 'Function graph',
    '＋ 函数图像': '＋ Function graph', '坐标范围': 'Axis range', '显示网格': 'Show grid',
    'x 最小': 'x min', 'x 最大': 'x max', 'y 最小': 'y min', 'y 最大': 'y max',
    '常用函数': 'Quick functions', '添加函数': 'Add function', '＋ 添加函数': '＋ Add function', '保存图像': 'Save graph',
    '表达式写好后自动预览': 'Preview updates as you type', '颜色': 'Color', '移除这张图': 'Remove image',
    '三角': 'Trigonometry', '反三角': 'Inverse trig', '双曲': 'Hyperbolic',
    '指数与对数': 'Exponential & log', '极限与最值': 'Limits & extrema',
    '小写': 'Lower case', '大写': 'Upper case',
    '比较': 'Comparison', '集合': 'Sets', '逻辑与推导': 'Logic & inference',
    '运算与结构': 'Operations & structures', '数集': 'Number sets',
    '分段与对齐': 'Cases & alignment', '矩阵与行列式': 'Matrices & determinants', '其他结构': 'Other structures',
    '矩阵': 'Matrix', '行列式': 'Determinant', '方括号矩阵': 'Bracket matrix',
    '2×2 行列式': '2×2 determinant', '3×3 行列式': '3×3 determinant', '表格': 'Table',
    '上标': 'Superscript', '下标': 'Subscript', '分数': 'Fraction', '根号': 'Root',
    'n 次根': 'n-th root', '括号': 'Brackets', '乘点': 'Dot', '上划线': 'Overline',
    '下划线': 'Underline', '向量': 'Vector', '方向向量': 'Arrow', '帽子': 'Hat',
    '一阶导': '1st derivative', '二阶导': '2nd derivative', '平均': 'Mean',
    '下方括号': 'Underbrace', '上方标': 'Overset', '文字': 'Text', '换行': 'Line break',
    '空格': 'Space', '组合数': 'Binomial', '对齐': 'Aligned', '分段函数': 'Cases',
    '定积分': 'Definite integral', '不定积分': 'Integral', '积分模板': 'Integral template',
    '二重积分': 'Double integral', '三重积分': 'Triple integral', '环路积分': 'Contour integral',
    '反常积分': 'Improper integral', '求和': 'Sum', '连乘': 'Product', '极限': 'Limit',
    '极限∞': 'Limit at ∞', '导数': 'Derivative', '偏导': 'Partial derivative',
    '无穷': 'Infinity', '微分': 'Differential', '等式': 'Equation',
    '方程组': 'System', '概率': 'Probability', '统计': 'Statistics', '线性': 'Linear',
    '电压增益 Aᵥ': 'Voltage gain Av', '增益 Vo/Vi': 'Gain Vo/Vi', '传递函数': 'Transfer function',
    'V_BE': 'V_BE', 'V_CC': 'V_CC', 'I_C': 'I_C', '跨导 gm': 'Transconductance gm',
    '输入电阻': 'Input resistance', '反馈电阻': 'Feedback resistance',
    '容抗': 'Capacitive reactance', '感抗': 'Inductive reactance',
    '分贝 20lg': 'Decibels 20lg', '相位角': 'Phase angle',
    '与 ∧': 'AND ∧', '或 ∨': 'OR ∨', '非 ¬': 'NOT ¬',
    '异或 ⊕': 'XOR ⊕', '同或 ⊙': 'XNOR ⊙',
    '与非 ↑': 'NAND ↑', '或非 ↓': 'NOR ↓', '变量取反': 'Complement',
    '与非式': 'NAND expression', '真值表': 'Truth table', '卡诺图': 'Karnaugh map',
    '状态转移': 'State transition',
    '三角函数': 'Trig functions', '实际意义': 'Real-world meaning',
    '电路图': 'Circuit diagram', '移除这张图': 'Remove image',
    '＋ 插入电路图': '+ Insert circuit diagram',
    '从图片文件插入电路图 / 波形图': 'Insert a circuit / waveform diagram from an image file',
    '插图已移除': 'Image removed', '电路图已插入这一页': 'Diagram inserted on this page'
  };

  // 带数字的动态文案：数字统一占位为 \u0001，翻译后按原顺序填回
  var NUM = {
    '\u0001 份笔记': '\u0001 note(s)',
    '\u0001 张 · 已选': '\u0001 selected',
    '\u0001 页': '\u0001 page(s)',
    '\u0001 处没找到': '\u0001 not found',
    '\u0001 条建议': '\u0001 suggestion(s)',
    '\u0001 条选中': '\u0001 selected',
    '\u0001 处没能应用': '\u0001 could not be applied',
    '识别第 \u0001/\u0001 区…': 'Recognizing region \u0001/\u0001…',
    '识别第 \u0001/\u0001 页…': 'Recognizing page \u0001/\u0001…',
    '准备第 \u0001/\u0001 页…': 'Preparing page \u0001/\u0001…',
    '第 \u0001/\u0001 页 · 找缺失处…': 'Page \u0001/\u0001 · finding gaps…',
    '第 \u0001/\u0001 页 · 逐行审校…': 'Page \u0001/\u0001 · reviewing line by line…',
    '已完成 \u0001/\u0001 页': 'Done \u0001/\u0001 pages',
    '已完成 \u0001/\u0001': 'Done \u0001/\u0001',
    '（第 \u0001/\u0001 页）': '(page \u0001/\u0001)',
    '第 \u0001 步 · AI 建议补全（共 \u0001 处）': 'Step \u0001 · AI gap-fill suggestions (\u0001)',
    '第 \u0001 步 · AI 审校结果（共 \u0001 处）': 'Step \u0001 · AI review results (\u0001)',
    'AI 精修 \u0001/\u0001 · 补全缺失': 'AI refinement \u0001/\u0001 · filling gaps',
    'AI 精修 \u0001/\u0001 · 检查错误': 'AI refinement \u0001/\u0001 · reviewing errors',
    '第 \u0001 页': 'Page \u0001',
    '第 \u0001 页 · OCR 识别': 'Page \u0001 · OCR',
    '第 \u0001 页 ·': 'Page \u0001 ·',
    '\u0001 张 · \u0001-\u0001-\u0001 · 已转换': '\u0001 photo(s) · \u0001-\u0001-\u0001 · converted',
    '\u0001 张 · \u0001-\u0001 · 已转换': '\u0001 photo(s) · \u0001-\u0001 · converted',
    '\u0001 页 · \u0001-\u0001-\u0001 · 文字可直接编辑，公式点行尾图标改': '\u0001 page(s) · \u0001-\u0001-\u0001 · text is editable, click the icon at the end of a formula to edit it',
    '\u0001 页 · \u0001-\u0001 · 文字可直接编辑，公式点行尾图标改': '\u0001 page(s) · \u0001-\u0001 · text is editable, click the icon at the end of a formula to edit it',
    '第 \u0001 个字符附近写坏了': 'Syntax error near character \u0001',
    '还有 \u0001 处没能应用': '\u0001 item(s) could not be applied',
    '还有 \u0001 处没找到': '\u0001 item(s) not found',
    '\u0001 处修改': '\u0001 change(s)'
  };

  function lookup(s) {
    if (lang !== 'en') return null;
    if (EN[s]) return EN[s];
    var nums = [];
    var key = s.replace(/\d+/g, function (m) { nums.push(m); return '\u0001'; });
    var v = NUM[key];
    if (!v) return null;
    var i = 0;
    return v.replace(/\u0001/g, function () { return nums[i++]; });
  }

  // 笔记正文 / 公式 / 输入控件一律跳过
  function skip(el) {
    if (!el || !el.closest) return true;
    // 公式行尾的编辑图标要跟着界面语言翻译 title/aria-label，单独放行
    if (el.matches && el.matches('[data-math-edit]')) return false;
    return !!el.closest('[contenteditable="true"],textarea,input,#notePages .text-line,#notePages .math-line,#notePages .img-line,#notePages .ck-line,#notePages .gr-line,#ckOverlay,#expName,#noteTitle,.katex,script,style,svg,.no-i18n,#optLanguage');
  }
  function translateNode(n) {
    if (!n || n.nodeType !== 3 || !n.nodeValue.trim()) return;
    if (skip(n.parentElement)) return;
    var s = n.nodeValue;
    // 品牌区是「简记<small>SnapNote</small>」：英文模式只留小字 SnapNote，
    // 若把「简记」也译成 SnapNote 就成了 SnapNoteSnapNote。
    if (n.parentElement && n.parentElement.classList.contains('sb-brand-text') && lang === 'en') {
      if (!origText.has(n)) origText.set(n, s);
      n.nodeValue = '';
      return;
    }
    var t = lookup(s.trim());
    if (!t || t === s) return;
    if (!origText.has(n)) origText.set(n, s);
    n.nodeValue = s.replace(s.trim(), t);
  }
  function translateAttrs(el) {
    if (!el || el.nodeType !== 1 || skip(el)) return;
    var attrs = ['title', 'placeholder', 'aria-label'];
    var found = false;
    for (var i = 0; i < attrs.length; i++) {
      var a = attrs[i];
      if (!el.hasAttribute(a)) continue;
      var s = el.getAttribute(a);
      var t = lookup(s.trim());
      if (!t || t === s) continue;
      if (!origAttr.has(el)) origAttr.set(el, {});
      if (!origAttr.get(el)[a]) origAttr.get(el)[a] = s;
      el.setAttribute(a, t);
      found = true;
    }
    return found;
  }
  function walk(root) {
    if (!root || lang !== 'en') return;
    if (root.nodeType === 3) { translateNode(root); return; }
    if (root.nodeType !== 1) return;
    translateAttrs(root);
    var w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
    var list = [], n;
    while ((n = w.nextNode())) list.push(n);
    list.forEach(translateNode);
    // 属性也要覆盖子树（TreeWalker 只走文本节点）
    root.querySelectorAll('*').forEach(translateAttrs);
  }

  function apply() {
    muted = true;
    try { walk(document.body); } finally { muted = false; }
  }
  function restore() {
    muted = true;
    try {
      origText.forEach(function (v, n) { if (n.parentNode) n.nodeValue = v; });
      origText.clear();
      origAttr.forEach(function (m, el) {
        Object.keys(m).forEach(function (a) { el.setAttribute(a, m[a]); });
      });
      origAttr.clear();
    } finally { muted = false; }
  }
  function setLang(l) {
    lang = l === 'en' ? 'en' : 'zh';
    try { localStorage.setItem(LS, lang); } catch (e) {}
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    if (lang === 'en') apply(); else restore();
    var sel = document.getElementById('optLanguage');
    if (sel) sel.value = lang;
  }

  function init() {
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    var sel = document.getElementById('optLanguage');
    if (sel) {
      sel.value = lang;
      sel.addEventListener('change', function (e) { setLang(e.target.value); });
    }
    if (lang === 'en') apply();
    var observer = new MutationObserver(function (ms) {
      if (muted || lang !== 'en') return;
      muted = true;
      try {
        ms.forEach(function (m) {
          if (m.type === 'childList') {
            m.addedNodes.forEach(function (n) { walk(n); });
          } else if (m.type === 'characterData') {
            translateNode(m.target);
          } else if (m.type === 'attributes') {
            translateAttrs(m.target);
          }
        });
      } finally { muted = false; }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();

  global.I18N = { setLang: setLang, getLang: function () { return lang; }, apply: apply, restore: restore, lookup: lookup };
})(window);
