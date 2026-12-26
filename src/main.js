import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { LogicalSize, LogicalPosition } from '@tauri-apps/api/dpi';
import { open as shellOpen } from '@tauri-apps/plugin-shell';
import { check as checkForUpdater } from '@tauri-apps/plugin-updater';
import { relaunch, exit as exitApp } from '@tauri-apps/plugin-process';
import { listen } from '@tauri-apps/api/event';
import { ask as dialogAsk } from '@tauri-apps/plugin-dialog';
import { getVersion } from '@tauri-apps/api/app';
import aboutContent from '../content/about.md?raw';
import aboutQrImage from '../content/求关注-极思G-20261014.png?inline';
import sponsorQrImage from '../content/求赞赏-极思G-20261014.png?inline';
import brandMark from './assets/brand-mark.png?inline';
import { makePortableConfig, portableToPreset } from './config-exchange.js';
import { TV } from './tableview.js';
import { MV } from './mapview.js';
import { QB } from './querybuilder.js';

// 品牌标记：单色 PNG 作为 CSS mask 使用（随色系着色 → 暗色主题下不会变成一块黑方块）。
// ?inline 保证 vite-plugin-singlefile 构建时内联成 data URL，不产生额外资源请求。
document.documentElement.style.setProperty("--brand-mark", `url("${brandMark}")`);

// 右栏属性表/地图模块（HTML onclick 经 window.* 调用）
window.TV = TV;
window.MV = MV;
window.QB = QB;

// Tauri IPC 调用
async function tauriInvoke(cmd, args) {
  try {
    return await invoke(cmd, args);
  } catch (e) {
    console.error('[Tauri] invoke error:', cmd, summarizeInvokeArgs(args), e);
    throw e;
  }
}

function summarizeInvokeArgs(args) {
  if (!args || typeof args !== "object") return args;
  const summary = {};
  for (const [key, value] of Object.entries(args)) {
    if (Array.isArray(value)) {
      summary[key] = `array(${value.length})`;
    } else if (typeof value === "string") {
      summary[key] = value.length > 120 ? `${value.slice(0, 120)}...` : value;
    } else if (value && typeof value === "object") {
      summary[key] = `object(${Object.keys(value).length})`;
    } else {
      summary[key] = value;
    }
  }
  return summary;
}

async function runWindowCommand(command) {
  try {
    await tauriInvoke(command);
  } catch (e) {
    console.error(`[Tauri] ${command} failed:`, e);
    toast(`窗口控制失败: ${e}`, "err");
    throw e;
  }
}

const MARKDOWN_IMAGE_MAP = {
  "content/求关注-极思G-20261014.png": aboutQrImage,
  "求关注-极思G-20261014.png": aboutQrImage,
  "content/求赞赏-极思G-20261014.png": sponsorQrImage,
  "求赞赏-极思G-20261014.png": sponsorQrImage,
};

// ═══ State ═══
let loadedFiles = [];
let txtFiles = [];
let cur = "usr";
let cfgs = {};
let headerManual = {};
let projMode = "keep"; // prototype: dynamic projection selection
let projZone = null;   // dynamic projection zone (A/B: dst zone; C: src zone; F/G: auto or user)
let previewTimer = null;
let autoSaveTimer = null;
// 预览请求序号：只有最新一次请求的响应可以落地（快速连续改动时，旧响应可能后到并覆盖新结果）
let previewSeq = 0;
let theme = "light";
let sourceType = null;
let sourcePath = null;
let gdbLayers = [];
let selectedLayers = [];

/// 清空动态投影选择，回到原样输出坐标的状态；不触碰当前数据和界面。
function clearProjectionState() {
  projMode = "keep";
  projZone = null;
  window._projFormValue = null;
}

/// 新数据导入：先按自带坐标系转换，用户需要时再显式应用动态投影。
function resetProjectionForNewData() {
  clearProjectionState();
  window._projNoPrefix = true;
}

// 字段槽 → 源数据候选列名表：fn=地块名 / fi=编号 / fa=面积 / fu=用途 / fm=图幅号 / fd=地类编码。
// 测绘数据列名各地不统一，每个槽位列出可能的源列名按优先级匹配。
const FIELD_MATCH_RULES = {
  fn: ["DKMC", "MC", "NAME"],
  fi: ["DKBH", "BH", "ID"],
  fa: ["MJ", "AREA"],
  fu: ["DKYT", "YT", "YONGTU"],
  fm: ["TFH"],
  fd: ["DLBM", "DL"],
};

// [属性描述] 默认种子行（与后端 txt.rs 旧 default_attrs 一致）
const DEFAULT_ATTRS = [
  { k: "坐标系",   v: "2000国家大地坐标系" },
  { k: "几度分带", v: "3" },
  { k: "投影类型", v: "高斯克吕格" },
  { k: "计量单位", v: "米" },
  { k: "带号",     v: "" },
  { k: "精度",     v: "0.001" },
  { k: "转换参数", v: ",,,,,," },
];

// 把任意 h 对象规范化为 { attrs, project_info }。兼容旧结构（crs/band/... 字段）。
function normalizeH(h) {
  if (!h) return { attrs: DEFAULT_ATTRS.map((r) => ({ ...r })), project_info: "", omit: false };
  if (Array.isArray(h.attrs)) {
    return {
      attrs: h.attrs.map((r) => ({ k: (r && r.k) || "", v: (r && r.v) || "" })),
      project_info: h.project_info || "",
      omit: !!h.omit,
    };
  }
  // 旧结构 → 7 行种子
  return {
    attrs: [
      { k: "坐标系",   v: h.crs || "" },
      { k: "几度分带", v: h.band || "" },
      { k: "投影类型", v: h.proj || "" },
      { k: "计量单位", v: h.unit || "" },
      { k: "带号",     v: h.zone || "" },
      { k: "精度",     v: h.precision || "" },
      { k: "转换参数", v: h.transform || "" },
    ],
    project_info: h.project_info || "",
    omit: !!h.omit,
  };
}

// 内置预设种子：id=标识 / n=显示名 / h=表头配置 / p=转换选项 / f=字段映射。
// 只内置"自定义"一个空预设，其余方案由用户保存后存 localStorage（cfgs）。
const PP = [
  { id: "usr", n: "自定义", h: { attrs: DEFAULT_ATTRS.map((r) => ({ ...r })), project_info: "" }, p: { pp: 3, pz: "auto", ox: 0, oj: 0, on: 0, oo: 1, oc: 0, og: 0, oz: "3", om: 0 }, f: { fn: "", fi: "", fa: "__area_ha__", fu: "", fm: "", fd: "" } },
];

const $ = (id) => document.getElementById(id);

// ═══ 拖动手柄图标（SVG 替代 ⠿ 字形：字形随字体/平台变化，且无法继承 stroke 粗细）═══
const GRIP_SVG = '<svg viewBox="0 0 12 12" width="10" height="10" fill="currentColor" aria-hidden="true"><circle cx="4" cy="3" r="1"/><circle cx="8" cy="3" r="1"/><circle cx="4" cy="6" r="1"/><circle cx="8" cy="6" r="1"/><circle cx="4" cy="9" r="1"/><circle cx="8" cy="9" r="1"/></svg>';
const GRIP_HTML = `<span class="grip" role="button" tabindex="0" title="拖动，或用 ↑↓ 调整顺序" aria-label="调整顺序，上下方向键移动">${GRIP_SVG}</span>`;
const ICON_X = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
const ICON_LAYERS = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 3 7.5l9 4.5 9-4.5z"/><path d="M3 12.5 12 17l9-4.5"/></svg>';

// ═══ 拖动排序的键盘等价操作（鼠标拖拽依赖 mousemove，键盘用户无法使用；此处复用同一套 collect/render）═══
function bindGripReorder(box, collect, render) {
  if (!box) return;
  box.addEventListener("keydown", (e) => {
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return; // 不抢系统/输入法组合键
    const grip = e.target.closest(".grip");
    if (!grip || grip.parentElement?.parentElement !== box) return;
    e.preventDefault();
    const row = grip.parentElement;
    const from = Array.from(box.children).indexOf(row);
    const last = box.children.length - 1;
    if (from < 0) return;
    const to = e.key === "ArrowUp" ? from - 1 : e.key === "ArrowDown" ? from + 1 : e.key === "Home" ? 0 : last;
    if (to < 0 || to > last || to === from) return;
    const rows = collect();
    const [moved] = rows.splice(from, 1);
    if (moved === undefined) return;
    rows.splice(to, 0, moved);
    render(rows);
    box.children[to]?.querySelector(".grip")?.focus();
    updatePreview();
  });
}

// ═══ 拖动排序的鼠标路径（三处行列表共用：属性行 / 字段行 / 界址点列）═══
// 手动 mouse 实现而非 HTML5 DnD（WebView2 下 DnD 兼容性差）；拖动过程实时改 DOM 顺序，
// 松手后按新顺序 collect → render，与键盘路径 bindGripReorder 复用同一对 collect/render。
function bindGripMouseReorder(box, rowSel, collect, render, afterRender) {
  if (!box) return;
  box.addEventListener("mousedown", (e) => {
    const grip = e.target.closest(".grip");
    if (!grip || e.button !== 0) return;
    const row = grip.closest(rowSel);
    if (!row) return;
    e.preventDefault();
    row.classList.add("dragging");
    const onMove = (ev) => {
      const el = document.elementFromPoint(ev.clientX, ev.clientY);
      const targetRow = el && el.closest(rowSel);
      if (!targetRow || targetRow === row) return;
      const rect = targetRow.getBoundingClientRect();
      if (ev.clientY - rect.top > rect.height / 2) targetRow.after(row);
      else targetRow.before(row);
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      row.classList.remove("dragging");
      render(collect());
      if (afterRender) afterRender();
      updatePreview();
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

// ═══ 共用小件：行删除 / 拖放导入 / 遮罩关闭（此前各调用点逐字重复）═══

/// 行列表的删除按钮（属性行 / 字段行 / 界址点列共用）：按 data-i 从 collect 结果删除该行
function deleteRowByIndex(btn, collect, render, afterRender) {
  const rows = collect();
  rows.splice(parseInt(btn.dataset.i, 10), 1);
  render(rows);
  if (afterRender) afterRender();
  updatePreview();
}

/// 拖放导入（SHP / TXT 投放区共用）：高亮 → 按扩展名过滤 → 交后端解析 → onResult 处理结果
function bindDropZone(zoneId, ext, cmd, onResult) {
  const zone = $(zoneId);
  if (!zone) return;
  const reset = () => { zone.style.borderColor = ""; zone.style.background = ""; };
  zone.addEventListener("dragover", (e) => { e.preventDefault(); zone.style.borderColor = "var(--ac)"; zone.style.background = "var(--acg)"; });
  zone.addEventListener("dragleave", reset);
  zone.addEventListener("drop", async (e) => {
    e.preventDefault();
    reset();
    const files = Array.from(e.dataTransfer?.files || []).filter((f) => f.name.toLowerCase().endsWith(ext));
    if (!files.length) { toast(`请拖入 ${ext} 文件`, "err"); return; }
    try {
      const paths = files.map((f) => f.path || f.name);
      onResult(await tauriInvoke(cmd, { paths }));
    } catch (err) { toast("拖放导入失败: " + err, "err"); }
  });
}

/// 点击遮罩空白处关闭弹窗（6 个弹窗共用；点卡片内部不关闭）
function bindModalBackdrop(overlay, close) {
  if (overlay) overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
}

// ═══ Toast ═══
// kind："ok" 成功 / "err" 错误 / 省略 = 普通提示。
// 错误停留更久（需读完原因）且以 role=alert 交给读屏；提示类 3.5s 自动消失。
// pointer-events:none（见 CSS）→ 提示不会挡住下方控件点击，因此无需关闭按钮。
const TOAST_MS = { ok: 3500, err: 9000, info: 3500 };
function toast(m, kind) {
  const t = $("toast");
  if (!t) return;
  const k = kind === "err" || kind === "ok" ? kind : "info";
  t.textContent = m;
  t.className = "toast on " + k;
  t.setAttribute("role", k === "err" ? "alert" : "status");
  t.setAttribute("aria-live", k === "err" ? "assertive" : "polite");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove("on"), TOAST_MS[k]);
}

// ═══ Theme（主题：浅/暗 + 8 色系，v3.0；v3.1 起入口收进设置面板） ═══
const THEME_COLORS = ["normal", "brass", "green", "blue", "cyan", "purple", "orange", "rose"];
let themeColor = localStorage.getItem("tg_color") || "normal";

function pickTheme(t) {
  theme = t === "dark" ? "dark" : "light";
  document.documentElement.setAttribute("data-t", theme);
  localStorage.setItem("tg_theme", theme);
  syncThemeUI();
}
function pickColor(c) {
  if (!THEME_COLORS.includes(c)) return;
  themeColor = c;
  document.documentElement.setAttribute("data-c", c);
  localStorage.setItem("tg_color", c);
  syncThemeUI();
}
function syncThemeUI() {
  const m = $("settingsModal");
  if (!m) return;
  m.querySelectorAll(".thopt").forEach((b) => b.classList.toggle("on", b.dataset.t === theme));
  m.querySelectorAll(".copt").forEach((b) => b.classList.toggle("on", b.dataset.c === themeColor));
}

// ═══ 三区字号缩放（CSS zoom：a=标题栏+弹窗 b=折叠卡内容 c=预览文本） ═══
const FS_KEYS = { a: "tg_zma", b: "tg_zmb", c: "tg_zmc" };
function readFontScale(k) {
  const v = parseFloat(localStorage.getItem(FS_KEYS[k]));
  return Number.isFinite(v) ? Math.min(140, Math.max(85, v)) / 100 : 1;
}
function applyFontScale(k) {
  document.documentElement.style.setProperty("--z" + k, String(readFontScale(k)));
}
function setFontScale(k, pct) {
  localStorage.setItem(FS_KEYS[k], String(pct));
  applyFontScale(k);
}

// ═══ 手风琴分组折叠（v3.0 方案A） ═══
window.togAcc = function (h) { h.parentElement.classList.toggle("open"); };

// ═══ 弹窗内容渲染（Markdown → HTML） ═══
function renderMarkdown(md) {
  let html = '';
  const lines = md.split('\n');
  let inList = false;
  for (const line of lines) {
    if (line.startsWith('### ')) { closeList(); html += `<h3 style="text-align:center;margin-bottom:8px">${escHtml(line.slice(4))}</h3>\n`; continue; }
    if (line.startsWith('- ')) {
      if (!inList) { html += '<ul style="margin:0 0 8px 16px;padding:0">\n'; inList = true; }
      html += `  <li>${inlineMd(line.slice(2))}</li>\n`;
      continue;
    }
    if (line.trim() === '') { closeList(); continue; }
    if (line.startsWith('---')) { closeList(); html += '<hr style="border:none;border-top:1px solid var(--brd);margin:10px 0">\n'; continue; }
    closeList();
    html += `<p style="margin-bottom:6px">${inlineMd(line)}</p>\n`;
  }
  closeList();
  function closeList() { if (inList) { html += '</ul>\n'; inList = false; } }
  function escHtml(s) { return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
  function normalizeMdImageSrc(src) {
    const s = src.trim().replace(/\\/g, '/');
    const contentIdx = s.lastIndexOf('/content/');
    if (contentIdx >= 0) {
      const normalized = s.slice(contentIdx + 1);
      return MARKDOWN_IMAGE_MAP[normalized] || normalized;
    }
    if (/^[A-Za-z]:\//.test(s)) return '';
    if (/^(https?:|data:|asset:|\/)/.test(s)) return s;
    if (s.startsWith('content/')) return MARKDOWN_IMAGE_MAP[s] || s;
    return MARKDOWN_IMAGE_MAP[s] || `content/${s}`;
  }
  function inlineMd(t) {
    t = escHtml(t);
    t = t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    t = t.replace(/!\[(.+?)\]\((.+?)\)/g, (_, alt, src) => {
      const normalizedSrc = normalizeMdImageSrc(src);
      // 不再硬编码小尺寸，交给 modal CSS 的 max-width/max-height 控制，
      // 二维码图片可放大到 280×280 方便扫码
      return `<img src="${escHtml(normalizedSrc)}" alt="${alt}" style="border-radius:6px;border:1px solid var(--brd);display:block;margin:0 auto">`;
    });
    t = t.replace(/\[(.+?)\]\((.+?)\)/g, '<a href="$2" target="_blank" style="color:var(--ac)">$1</a>');
    return t;
  }
  return html;
}

// ═══ SHP 导入 ═══
const importShp = async function () {
  try {
    const result = await tauriInvoke("pick_shp_files");
    if (result.skipped && result.skipped.length) {
      toast(`以下文件不是面状要素，已忽略：${result.skipped.join("、")}`, "err");
    }
    if (result.failed && result.failed.length) {
      toast("以下文件读取失败：" + result.failed.join("、"), "err");
    }
    if (!result.files || result.files.length === 0) return;
    loadedFiles = result.files;
    sourceType = null;
    sourcePath = null;
    gdbLayers = [];
    selectedLayers = [];
    renderFileList();
    processImport();
    autoSetOutputDirS(loadedFiles[0]?.shp_path);
  } catch (e) {
    toast("导入失败: " + e, "err");
  }
};

// ═══ GDB 导入 ═══
// 流程：选 .gdb 文件夹 → 后端枚举面状要素类 → 自动弹出选择框（默认不选）
// → 用户勾选并确认 → 结果以单行汇总落在左栏，预览区刷新。
const importGdb = async function () {
  try {
    const result = await tauriInvoke("import_gdb");
    if (!result || !result.path) return;
    if (result.skipped && result.skipped.length) {
      toast(`以下图层不是面状要素，已过滤：${result.skipped.join("、")}`, "err");
    }
    sourceType = "gdb";
    sourcePath = result.path;
    loadedFiles = [];           // SHP/GDB 互斥：导入 GDB 清空 SHP 列表
    gdbLayers = result.layers || [];
    selectedLayers = [];        // 弹窗内默认不选；确认时才提交
    resetFilterOnImport();
    TV.reset();
    MV.reset();
    window._gdbName = result.name;
    resetProjectionForNewData();
    autoMatchFields(result.field_names);
    if (result.zone) autoFillHeader({ z: result.zone });
    // 合并 extent 信息
    const crsWithExtent = result.crs_info || {};
    if (result.xmin != null) crsWithExtent.xmin = result.xmin;
    if (result.ymin != null) crsWithExtent.ymin = result.ymin;
    if (result.xmax != null) crsWithExtent.xmax = result.xmax;
    if (result.ymax != null) crsWithExtent.ymax = result.ymax;
    syncOgGate(crsWithExtent);
    updateProjButton();
    window._gdbImportResult = result; // 供确认图层后取「勾选第一个图层」的权威 CRS
    autoSetOutputDirS(result.path);
    toast(`已读取 GDB: ${result.name}（${result.layers.length} 个面状要素类），请在弹窗中勾选`);
    renderLeftGdbSummary();     // 左栏先显示"待选择"占位行
    openGdbSelectModal();       // 直接弹出要素类选择框
  } catch (e) {
    toast("导入 GDB 失败: " + e, "err");
  }
};

// ── 弹窗临时态：弹窗打开期间记录勾选，确认时才写入 selectedLayers ──
let gdbTempSelected = [];

// 打开要素类选择弹窗（用当前 selectedLayers 初始化临时态，实现"重开恢复上次勾选"）
const openGdbSelectModal = function () {
  const m = $("gdbSelectModal");
  if (!m) return;
  gdbTempSelected = [...selectedLayers];
  const sub = $("gdbSelectGdbName");
  if (sub && window._gdbName) sub.textContent = `${window._gdbName}.gdb · 共 ${gdbLayers.length} 个面状要素类`;
  renderGdbSelectList();
  m.classList.add("on");
};

// 关闭弹窗：不改 selectedLayers（保留上次确认值）；点遮罩/取消/Esc 走这里
const closeGdbSelectModal = function (e) {
  if (e && e.target && e.target.id && e.target.id !== "gdbSelectModal" && e.type === "click") return;
  const m = $("gdbSelectModal");
  if (m) m.classList.remove("on");
};

// 确认：提交临时态 → 关闭 → 刷新左栏汇总 + 右栏预览
const confirmGdbSelect = function () {
  if (gdbTempSelected.length === 0) {
    toast("请至少选择一个要素类", "err");
    return;
  }
  selectedLayers = [...gdbTempSelected];
  // 所选图层字段可能与导入时（取第一个图层）填充的不同，按所选图层刷新字段下拉框，
  // 否则下拉框停在别的图层字段、当前图层取不到值，预览字段会全空
  const firstSel = gdbLayers.find((l) => l.name === selectedLayers[0]);
  if (firstSel && firstSel.field_names && firstSel.field_names.length) {
    autoMatchFields(firstSel.field_names);
  }
  // 文件名字段下拉按所选图层的字段并集刷新
  fillFilenameFieldOptions(selectedLayers.flatMap((ln) => gdbLayers.find((l) => l.name === ln)?.field_names || []));
  // 表头 CRS 行按「用户勾选的第一个图层」自动填写（导入的第一个 = 勾选的第一个）
  const firstSelLayer = gdbLayers.find((l) => l.name === selectedLayers[0]);
  resetProjectionForNewData();
  headerManual = {}; // 新数据导入：CRS 相关行以数据为准覆盖旧值
  if (firstSelLayer?.crs_info && Object.keys(firstSelLayer.crs_info).length) {
    autoFillHeader(firstSelLayer.crs_info);
  }
  // 所选图层间坐标系不一致 → 明确警告
  const zones = selectedLayers
    .map((ln) => {
      const l = gdbLayers.find((x) => x.name === ln);
      const z = l?.crs_info?.z || (l?.crs_info?.cm ? `CM${Math.round(parseFloat(l.crs_info.cm))}` : "?");
      return `${ln}(${z})`;
    });
  const uniq = [...new Set(zones)];
  if (uniq.length > 1) {
    toast(`⚠ 所选图层坐标系不一致：${zones.join("、")}，请分开处理`, "err");
  }
  resetFilterOnImport();
  closeGdbSelectModal();
  // 识别行/带号前缀智能默认改随「勾选的第一个图层」的权威 CRS
  if (window._gdbImportResult && firstSelLayer?.crs_info) {
    const selCrs = { ...firstSelLayer.crs_info };
    const r = window._gdbImportResult;
    if (r.xmin != null) selCrs.xmin = r.xmin;
    if (r.ymin != null) selCrs.ymin = r.ymin;
    if (r.xmax != null) selCrs.xmax = r.xmax;
    if (r.ymax != null) selCrs.ymax = r.ymax;
    syncOgGate(selCrs);
  }
  renderLeftGdbSummary();
  toast(`已选定 ${selectedLayers.length}/${gdbLayers.length} 个要素类`, "ok");
  autoEnableProjPrefix();
  updateProjButton();
  updatePreview();
};

// 渲染弹窗内的要素类勾选列表（操作 gdbTempSelected，不动 selectedLayers）
function renderGdbSelectList() {
  const list = $("gdbSelectList");
  if (!list) return;
  const updateCount = () => {
    const c = $("gdbSelectCount");
    if (c) c.textContent = `已选 ${gdbTempSelected.length} / ${gdbLayers.length}`;
    const btn = $("btnConfirmGdbSelect");
    if (btn) {
      const empty = gdbTempSelected.length === 0;
      btn.disabled = empty;
      btn.textContent = empty ? "确认" : `确认（${gdbTempSelected.length} 个）`;
    }
  };

  const header = '<div class="gdb-sel-th"><span>要素类名</span><span>几何类型</span><span>要素数</span></div>';
  const toolbar = '<div class="gdb-sel-toolbar">'
    + '<button type="button" data-act="all">全选</button><button type="button" data-act="none">全不选</button><button type="button" data-act="invert">反选</button>'
    + '</div>';
  const rows = gdbLayers.map((layer) => {
    const checked = gdbTempSelected.includes(layer.name) ? "checked" : "";
    const gtype = layer.geometry_type || "?";
    const lname = escAttr(layer.name);
    return `<label class="ck" style="padding:5px 8px;border-bottom:1px solid var(--brd);font-size:11px"><input type="checkbox" data-layer="${lname}" ${checked}><span style="flex:1">${lname}</span><span style="width:60px;text-align:center;color:var(--tx3);font-size:10px">${escAttr(gtype)}</span><span style="width:55px;text-align:right;color:var(--tx3);font-size:10px">${layer.num_features}</span></label>`;
  }).join("");

  list.innerHTML = `<div class="gdb-sel-tbl">${header}${toolbar}${rows}</div>`;

  // checkbox 变化 → 更新临时态 + 计数/按钮态（不刷新预览，预览留到确认时）
  list.querySelectorAll("input[type=checkbox]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const name = cb.dataset.layer;
      if (cb.checked) {
        if (!gdbTempSelected.includes(name)) gdbTempSelected.push(name);
      } else {
        gdbTempSelected = gdbTempSelected.filter((n) => n !== name);
      }
      updateCount();
    });
  });

  // 全选/全不选/反选
  list.querySelectorAll("button[data-act]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const act = btn.dataset.act;
      if (act === "all") {
        gdbTempSelected = gdbLayers.map((l) => l.name);
      } else if (act === "none") {
        gdbTempSelected = [];
      } else if (act === "invert") {
        gdbTempSelected = gdbLayers.filter((l) => !gdbTempSelected.includes(l.name)).map((l) => l.name);
      }
      renderGdbSelectList();
    });
  });

  updateCount();
}

// ═══ 左栏 GDB 单行汇总 ═══
// 渲染为一行 ◈ xxx.gdb 选中N/M ×，点行重开弹窗、点×清空导入
// selectedLayers 为空（尚未确认选择）时显示"待选择"提示，避免误触发后端"空=全选"
function renderLeftGdbSummary() {
  syncMergeOutputOption();
  const fl = $("fl");
  if (!fl) return;
  if (sourceType !== "gdb" || !gdbLayers.length) { fl.innerHTML = ""; return; }
  const total = gdbLayers.length;
  const sel = selectedLayers.length;
  const name = escAttr(window._gdbName || "GDB");
  const cntText = sel === 0 ? "待选择" : `选中 ${sel}/${total}`;
  // 单图层显示 库名.gdb\图层名（用户能看到具体导入了哪层）；多图层维持库名+计数
  const dispName = sel === 1 ? `${name}.gdb\\` + escAttr(selectedLayers[0]) : `${name}.gdb`;
  fl.innerHTML = `<div class="gitem${sel === 0 ? " gitem-pending" : ""}" id="gdbSumRow" role="button" tabindex="0" title="点击选择要素类" aria-label="选择要素类：${dispName}">`
    + `<span class="gicon" aria-hidden="true">${ICON_LAYERS}</span>`
    + `<span class="gname" title="${dispName}">${dispName}</span>`
    + `<span class="gcnt">${cntText}</span>`
    + `<button type="button" class="gclose" id="gdbSumClose" title="移除 GDB 导入" aria-label="移除 GDB 导入">${ICON_X}</button>`
    + `</div>`;
  const row = $("gdbSumRow");
  if (row) {
    row.addEventListener("click", (e) => {
      if (e.target.closest("#gdbSumClose")) return;   // × 单独处理
      openGdbSelectModal();
    });
    // 行本身是"按钮"：键盘 Enter/Space 等价于点击
    row.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      if (e.target !== row) return;                    // 焦点在内部 × 按钮时不代理
      e.preventDefault();
      openGdbSelectModal();
    });
  }
  const close = $("gdbSumClose");
  if (close) close.addEventListener("click", (e) => {
    e.stopPropagation();
    clearGdbImport();
  });
}

// 清空 GDB 导入（× 按钮触发；与 clearAllFiles 共用清理逻辑，但不清输出目录、不 toast "已清空"）
function clearGdbImport() {
  sourceType = null;
  sourcePath = null;
  gdbLayers = [];
  selectedLayers = [];
  gdbTempSelected = [];
  window._gdbName = "";
  resetProjectionForNewData();
  syncOgGate(null);
  renderFileList();   // 复用现有函数清空 #fl
  resetFilterOnImport();
  TV.reset();
  MV.reset();
  updateProjButton();
  updatePreview();
  toast("已移除 GDB 导入", "ok");
}


function syncMergeOutputOption() {
  const merge = document.querySelector('input[name="output_mode"][value="merge_all"]');
  if (!merge) return;
  const count = sourceType === "gdb" ? selectedLayers.length : loadedFiles.length;
  const available = count > 1;
  merge.disabled = !available && !merge.checked;
  merge.closest(".seg").hidden = !available && !merge.checked;
}

function renderFileList() {
  syncMergeOutputOption();
  const fl = $("fl");
  if (!fl) return;
  fl.innerHTML = loadedFiles.map((g, i) => `<div class="fitem"><span class="fn">${ICON_LAYERS} ${escAttr(g.name)}.shp</span><span class="fs">${g.num_features}个</span><button class="fitem-close" data-remove-file="${i}" title="移除" aria-label="移除该文件">${ICON_X}</button></div>`).join("");
  const tag = $("impTag");
  if (tag) tag.textContent = loadedFiles.length ? `${loadedFiles.length} 个文件` : "未导入";
}

const removeFile = function (i) {
  loadedFiles.splice(i, 1);
  renderFileList();
  resetFilterOnImport();
  if (!loadedFiles.length) {
    resetProjectionForNewData();
    syncOgGate(null);
    updateProjButton();
    TV.reset();
    MV.reset();
    const fl = $("fl"); if (fl) fl.innerHTML = ""; updatePreview(); return;
  }
  if (loadedFiles.length === 1) syncOgGate(loadedFiles[0].crs_info || null);
  updatePreview();
  updateProjButton();
  if (loadedFiles.length === 1) autoEnableProjPrefix();
};


// ═══ Dynamic Projection Modal ═══

// URL hash demo（开发调试用）：
//   #demo=geodetic        假装大地（度）
//   #demo=projected-3     假装投影 3°带
//   #demo=projected-6     假装投影 6°带
//   #demo=cm117           假装 CM117 无带号投影（GK_CM_117E，自然值坐标）
//   #demo=unknown         假装未知
function getDemoCrInfo(type) {
  switch (type) {
    case 'geodetic':    return { c: 'CGCS2000', u: '度',  b: '3', z: 38 };
    case 'projected-3': return { c: 'CGCS2000', u: '米',  b: '3', z: 38 };
    case 'projected-6': return { c: 'CGCS2000', u: '米',  b: '6', z: 20 };
    case 'cm117':       return { c: 'CGCS2000', u: '米',  b: '3', z: null, cm: '117', xmax: 327194.7, xmin: 323608.5, ymin: 2550517.3, ymax: 2552476.6 };
    case 'unknown':     return { c: '',         u: '米',  b: null, z: null };
  }
  return null;
}
function applyDemoSeed(type) {
  const info = getDemoCrInfo(type);
  if (!info) return false;
  loadedFiles = [{ file_name: 'demo.shp', field_names: [], crs_info: info }];
  txtFiles = [];
  processImport();
  toast('已注入 demo 场景: ' + type);
  return true;
}

// 坐标系全称 → 简称（开关文字用）
const CRS_SHORT = {
  '2000国家大地坐标系': 'CGCS2000',
  '1980西安坐标系': '西安80',
  '1954北京坐标系': '北京54',
  'WGS84坐标系': 'WGS84',
};

function updateProjButton() {
  const toggle = $('projSwitchToggle');
  const label = $('projSwitchLabel');
  if (!toggle || !label) return;
  // 识别状态行 + 带号前缀开关跟随本按钮的所有调用点（导入/应用/重置/初始化）刷新
  renderProjCrsStatus();
  refreshProjPrefixToggle();
  const ok = singleSourceLoaded();
  toggle.disabled = !ok;
  label.disabled = !ok;
  const on = (projMode !== 'keep' && ok);
  toggle.classList.toggle('on', on);
  label.classList.toggle('on', on);
  // 开关文字保持「动态投影」短文本；投影应用后的目标坐标系由识别状态行显示
  label.textContent = '动态投影';
}

/// 输入是否为大地坐标（度）：PRJ 单位=度 且坐标量级未超 360（PRJ 错标投影规避）
function isDegreeInput() {
  const xmax = currentCrsInfo && currentCrsInfo.xmax;
  return !!(currentCrsInfo && currentCrsInfo.u === '度' && !(xmax != null && Math.abs(xmax) > 360));
}

/// 解析当前导入源的有效带号，返回 {zone, band: '3'|'6'}；无法识别返回 null
/// 带号优先取 .prj/识别信息的 z，为空则从 X 量级推断（8 位数 = 坐标自带带号前缀 ≥1e7）；
/// 度坐标（无带号前缀概念）永远返回 null。
/// allowCmInfer=true 时再兜底一层：无显式带号但有中央经线 → CM÷分带推算
/// （CM117+3°带 → 39）。该层是确定性换算而非猜测，但默认态判定（autoEnable）不用它——
/// 无带号坐标系默认不动数据，仅用户手动开前缀开关时启用。
function resolveCurrentZone(allowCmInfer) {
  if (isDegreeInput()) return null;
  const info = currentCrsInfo;
  if (!info) return null;
  let zone = info.z ? parseInt(info.z, 10) : 0;
  if (!zone && info.xmax != null && Math.abs(info.xmax) >= 10000000) {
    zone = Math.round((info.xmax - 500000) / 1000000);
  }
  if (!zone && allowCmInfer && info.cm != null) {
    const cm = parseFloat(info.cm);
    if (cm > 0) {
      zone = info.b === '6' ? Math.round((cm + 3) / 6) : Math.round(cm / 3);
    }
  }
  if (!zone) return null;
  const band = info.b === '6' ? '6'
    : info.b === '3' ? '3'
    : (zone >= 24 && zone <= 45) ? '3' : (zone >= 13 && zone <= 23) ? '6' : '3';
  return { zone, band };
}

/// 4号卡片识别状态行：
/// - 动态投影激活时显示目标投影（属性表已被 applyProjMode / autoEnable 同步为目标态）
/// - 未激活时显示当前导入源的坐标系 · 分带 · 带号 · 中央经线
function renderProjCrsStatus() {
  const el = $('projCrsStatus');
  if (!el) return;
  const hasSource = loadedFiles.length > 0 || sourceType === 'gdb';
  if (!hasSource) {
    el.innerHTML = '<span class="muted">导入后显示坐标系</span>';
    return;
  }
  // 激活态：识别行显示目标投影（projZone/_projFormValue 为可靠模块态；属性表可能受存档/时序覆盖）
  if (projMode !== 'keep') {
    const info = currentCrsInfo;
    const c = CRS_SHORT[info && info.c] || (info && info.c) || '?';
    if (projMode === 'D') {
      el.innerHTML = '📐 <span>' + c + '</span> · <span class="muted">大地坐标（度）</span>';
      return;
    }
    const zone = projZone || (info && info.z ? parseInt(info.z, 10) : 0) || (resolveCurrentZone() || {}).zone || 0;
    const fv = window._projFormValue;
    const bw = fv === '6' ? '6' : fv === '3' ? '3'
      : (info && info.b) || (zone >= 24 && zone <= 45 ? '3' : '6');
    const parts = [c];
    if (bw) parts.push(bw === '6' ? '6°带' : '3°带');
    parts.push(zone > 0 ? '<span class="d">带号' + zone + '</span>' : '<span class="muted">带号?</span>');
    if (zone > 0) parts.push('CM' + (bw === '6' ? zone * 6 - 3 : zone * 3) + '°');
    el.innerHTML = '📐 ' + parts.join(' · ');
    return;
  }
  // 未激活态：显示输入坐标系识别
  const info = currentCrsInfo;
  if (!info || !info.c) {
    el.innerHTML = '<span class="muted">导入后显示坐标系</span>';
    return;
  }
  const c = CRS_SHORT[info.c] || info.c;
  if (isDegreeInput()) {
    el.innerHTML = '📐 <span>' + c + '</span> · <span class="muted">大地坐标（度）</span>';
    return;
  }
  const band = info.b === '6' ? '6°带' : info.b === '3' ? '3°带' : '';
  const z = info.z ? parseInt(info.z, 10) : 0;
  const cmVal = z > 0 ? (info.b === '6' ? z * 6 - 3 : z * 3) : (info.cm != null ? parseFloat(info.cm) : 0);
  const parts = [c];
  parts.push(band || '<span class="muted">分带未知</span>');
  if (z > 0) parts.push('<span class="d">带号' + z + '</span>');
  else if (cmVal > 0) parts.push('<span class="muted">无带号</span>');
  else parts.push('<span class="muted">带号未知</span>');
  if (cmVal > 0) parts.push('CM' + cmVal + '°');
  el.innerHTML = '📐 ' + parts.join(' · ');
}

/// 当前是否恰好载入一个可转换源：单个 SHP 文件，或 GDB 已确认选定的图层集
/// （GDB 走 selectedLayers 而非 loadedFiles，前缀开关/导出参数判定需两者兼顾）
function singleSourceLoaded() {
  return loadedFiles.length === 1 || (sourceType === 'gdb' && selectedLayers.length > 0);
}

/// 带号前缀开关的可用/勾选态（与动态投影正交，只看输出是否为米坐标且带号可确定）：
/// - keep：可点 = 单源 + 米坐标 + 能确定带号（.prj 或 8 位数 X，含 CM 推算）——无带号且无 CM 才禁灰
/// - A/B/F/G/H（投影输出米）：可点 = 单源
/// - D（转大地）：输出为度，禁灰
function refreshProjPrefixToggle() {
  const tb = $('projPrefixToggle');
  if (!tb) return;
  const single = singleSourceLoaded();
  let enabled;
  if (projMode === 'D') {
    enabled = false;
  } else if (projMode === 'keep') {
    // 允许 CM 推算层：无带号坐标系（如 CM117）可手动开前缀（点击时按 CM÷分带推带号）
    enabled = single && !isDegreeInput() && !!resolveCurrentZone(true);
  } else {
    enabled = single;   // A/B/F/G/H：输出均为米坐标
  }
  tb.disabled = !enabled;
  // 禁灰（无带号/度输出）→ 显示关闭态；否则勾选态 = 含带号输出（_projNoPrefix 为 false 时勾选）
  if (!enabled) { tb.checked = false; }
  else { tb.checked = !window._projNoPrefix; }
}

/// 智能默认（导入时重置）：与动态投影正交，只决定前缀开关初值，不改投影模式。
/// 有带号（.prj/WKT z 或 X≥1e7）→ 默认开（加前缀）；无带号 / 度坐标 → 默认关（自然值）。
/// 识别出带号时顺带补属性表「带号」行（推断带号时 autoFillHeader 不会填）。
function autoEnableProjPrefix() {
  if (!singleSourceLoaded()) { refreshProjPrefixToggle(); return; }
  const res = resolveCurrentZone();
  window._projNoPrefix = !res;
  if (res) {
    const rows = collectAttrRows();
    const r = rows.find(a => a.k === '带号');
    if (r && !r.v) { r.v = String(res.zone); renderAttrRows(rows); }
  }
  refreshProjPrefixToggle();
}

/// 点击「带号前缀」开关：开 = 输出东坐标带带号前缀；关 = 输出自然值（剥前缀）。
/// 与动态投影正交：keep 下直接生效（Rust keep+proj_zone 做前缀调整），不点亮动态投影开关。
const toggleProjPrefix = function () {
  const tb = $('projPrefixToggle');
  if (!tb || tb.disabled) return;
  window._projNoPrefix = !tb.checked;
  // 开启时若属性表「带号」行空则补填（含 CM 推算：如 CM117+3°带 → 39）
  if (tb.checked) {
    const res = resolveCurrentZone(true);
    if (res) {
      const rows = collectAttrRows();
      const r = rows.find(a => a.k === '带号');
      if (r && !r.v) { r.v = String(res.zone); renderAttrRows(rows); }
    }
  }
  updateProjButton();
  updatePreview();
  toast(tb.checked ? '已开启：输出东坐标自动加带号前缀' : '已关闭：输出自然值（不含带号前缀）', "ok");
};

/// 模式推断：输入形式 + 用户选的目标形式 → A/B/D/F/G/H
/// inputIsDegree: 输入是否大地(度)；inputBand: 输入分带 '3'|'6'|''；targetVal: '3'|'6'|'deg'
/// 返回 null = 同带同号（无需投影，前缀由「带号前缀」开关负责）
function inferProjMode(inputIsDegree, inputBand, targetVal, srcZone, dstZone) {
  if (targetVal === 'deg') return 'D';
  const tBand = parseInt(targetVal, 10) || 3;
  if (inputIsDegree) return tBand === 6 ? 'B' : 'A';
  if (inputBand === String(tBand)) {
    const sz = srcZone ? String(srcZone) : '';
    const dz = dstZone ? String(dstZone) : '';
    if (sz && dz && sz !== dz) return 'H';  // 同分带不同带号 → 换带
    return null;  // 同带同号：无需投影
  }
  if (inputBand === '3' && tBand === 6) return 'F';
  if (inputBand === '6' && tBand === 3) return 'G';
  return null;
}

/// 根据导入数据的经纬度范围，智能推荐最佳分带/带号/中央经线
function buildRecommendText(info) {
  if (!info) return '导入数据后可显示坐标范围建议';
  const srcZone = parseInt(info.z, 10);
  if (info.u !== '度' && srcZone > 0 && (info.b === '3' || info.b === '6')) {
    const c = CRS_SHORT[info.c] || info.c || '当前坐标系';
    const cm = info.b === '6' ? srcZone * 6 - 3 : srcZone * 3;
    return `当前投影：${c} · ${info.b === '6' ? '6°带' : '3°带'} · 带号${srcZone} · CM${cm}°\n需要换带时，在下方选择目标分带并填写目标带号。`;
  }
  let lonMin, lonMax;
  if (info.u === '度') {
    // 地理数据：直接用 xmin/xmax 作为经纬度范围
    if (info.xmin == null || info.xmax == null) return '导入数据后可显示坐标范围建议';
    lonMin = info.xmin; lonMax = info.xmax;
  } else if (info.b && (info.z || info.cm != null) && info.xmin != null && info.ymin != null) {
    // 投影数据：近似逆投影得到经纬度范围（CM 版无 z 时直接用识别到的中央经线）
    const zn = info.z ? parseInt(info.z, 10) : 0;
    const cm = info.z ? (info.b === '6' ? zn * 6 - 3 : zn * 3) : parseFloat(info.cm);
    // 含带号前缀时剥离（X 量级 ≥ 1e7 即 8 位数 → 减去 zone×1e6），避免经度算成几百上千度
    const zoneF = zn && Math.abs(info.xmin) >= 10000000 ? zn * 1000000 : 0;
    const latMid = ((info.ymin + info.ymax) / 2) / 111320; // 近似纬度
    const mPerDeg = 111320 * Math.cos(latMid * Math.PI / 180);
    lonMin = cm + ((info.xmin - zoneF - 500000) / mPerDeg);
    lonMax = cm + ((info.xmax - zoneF - 500000) / mPerDeg);
  } else {
    return '导入数据后可显示坐标范围建议';
  }
  // 推荐最佳分带
  const midLon = (lonMin + lonMax) / 2;
  const z3 = Math.round(midLon / 3);
  const z6 = Math.round((midLon + 3) / 6);
  const cm3 = z3 * 3;
  const cm6 = z6 * 6 - 3;
  return [
    `经纬度范围：${lonMin.toFixed(2)}° ~ ${lonMax.toFixed(2)}°E`,
    `中央经线（经度中点）：${midLon.toFixed(1)}°`,
    `3°带推荐中央经线：${cm3}°（带号 ${z3}）`,
    `6°带推荐中央经线：${cm6}°（带号 ${z6}）`,
  ].join('\n');
}

/// 简化：根据 info + band 返回推荐 zone/cm
function computeRecommendedZone(info, band) {
  if (!info) return { zone: null, cm: null };
  // 投影源声明了带号且目标分带相同：默认沿用源带号，不用可能跨带的范围反推。
  const srcBand = parseInt(info.b, 10);
  const srcZone = parseInt(info.z, 10);
  if (info.u !== '度' && srcBand === band && srcZone > 0) {
    return { zone: srcZone, cm: band === 6 ? srcZone * 6 - 3 : srcZone * 3 };
  }
  let midLon;
  if (info.u === '度' && info.xmin != null) {
    midLon = (info.xmin + info.xmax) / 2;
  } else if (info.b && (info.z || info.cm != null) && info.xmin != null && info.ymin != null) {
    const zn = info.z ? parseInt(info.z, 10) : 0;
    const cm = info.z ? (info.b === '6' ? zn * 6 - 3 : zn * 3) : parseFloat(info.cm);
    const zoneF = zn && Math.abs(info.xmin) >= 10000000 ? zn * 1000000 : 0;
    const latMid = ((info.ymin + info.ymax) / 2) / 111320;
    const mPerDeg = 111320 * Math.cos(latMid * Math.PI / 180);
    midLon = cm + (((info.xmin + info.xmax) / 2 - zoneF - 500000) / mPerDeg);
  } else {
    return { zone: null, cm: null };
  }
  const zone = band === 6 ? Math.round((midLon + 3) / 6) : Math.round(midLon / 3);
  const cm = band === 6 ? zone * 6 - 3 : zone * 3;
  return { zone, cm };
}

function renderProjModal(info) {
  const u = info && info.u || '';
  const c = info && info.c || '';
  const b = info && info.b || '';
  const z = info && info.z;

  // 导入识别
  const det = $('projDetectGrid');
  if (det) {
    const form = u === '度' ? '大地（度）' : u === '米' ? '投影（米）' : '<span class="na">未识别</span>';
    let band = '<span class="na">—</span>';
    if (b === '3') band = '3°带';
    else if (b === '6') band = '6°带';
    let zone = '<span class="na">—</span>';
    const zn = typeof z === 'number' ? z : parseInt(z, 10);
    if (zn > 0) zone = zn + ' <span class="ok">✓</span>';
    det.innerHTML = [
      '<span class="k">坐标系</span><span class="v">' + (c || '<span class="na">—</span>') + '</span>',
      '<span class="k">形式</span><span class="v">' + form + '</span>',
      '<span class="k">分带</span><span class="v">' + band + '</span>',
      '<span class="k">带号</span><span class="v">' + zone + '</span>'
    ].join('');
  }

  // 推荐文案
  const rm = $('projRecommend');
  if (rm) rm.textContent = buildRecommendText(info);

  // u='度' 但坐标量级>360 → PRJ 错标地理，实际投影（米）
  const inputIsDegree = u === '度' && !(info && info.xmax != null && Math.abs(info.xmax) > 360);
  const sel = $('projFormSelect');
  const zi = $('projZoneInput');
  const cmInput = $('projCMInput');

  // 目标形式下拉默认：已 apply 过→恢复上次；否则 输入投影→同带，输入大地→3°带
  const restoreVal = (projMode !== 'keep' && window._projFormValue) ? window._projFormValue
    : inputIsDegree ? '3' : (b === '6' ? '6' : '3');
  if (sel) {
    Array.from(sel.options).forEach(o => { o.selected = (o.value === restoreVal); });
    // 边界：输入已是大地 → "转为大地坐标"禁选
    const degOpt = Array.from(sel.options).find(o => o.value === 'deg');
    if (degOpt) {
      degOpt.disabled = inputIsDegree;
      degOpt.textContent = inputIsDegree ? '转为大地坐标（输入已是大地）' : '转为大地坐标（度）';
    }
  }

  /// 当前目标分带（deg 视为 3 占位，因 deg 模式下带号/CM 已置灰不参与计算）
  function curBand() {
    const v = sel ? sel.value : '3';
    return v === 'deg' ? 3 : (parseInt(v, 10) || 3);
  }

  /// 带号 → CM，立即规整（CM 框回写标称值）
  function syncCMFromZone() {
    const band = curBand();
    const min = band === 6 ? 13 : 24;
    const max = band === 6 ? 23 : 45;
    const v = zi && zi.value ? parseInt(zi.value, 10) : 0;
    if (cmInput) cmInput.value = (v >= min && v <= max) ? (band === 6 ? v * 6 - 3 : v * 3) : '';
  }

  /// CM → 带号，立即规整（CM 跳到最近标称值，带号同步）
  function syncZoneFromCM(normalize = false) {
    const band = curBand();
    const min = band === 6 ? 13 : 24;
    const max = band === 6 ? 23 : 45;
    const cm = cmInput && cmInput.value ? parseFloat(cmInput.value) : 0;
    if (!zi) return;
    if (cm > 0) {
      let zone = band === 6 ? Math.round((cm + 3) / 6) : Math.round(cm / 3);
      zone = Math.max(min, Math.min(max, zone));
      zi.value = zone > 0 ? zone : '';
      if (normalize && cmInput && zone > 0) cmInput.value = band === 6 ? zone * 6 - 3 : zone * 3;
    } else {
      zi.value = '';
    }
  }

  /// 失焦时 clamp 带号到合法范围（3°带 24-45 / 6°带 13-23）
  function clampZone() {
    const band = curBand();
    const min = band === 6 ? 13 : 24;
    const max = band === 6 ? 23 : 45;
    if (zi && zi.value) {
      const v = parseInt(zi.value, 10);
      if (!isNaN(v)) {
        if (v < min) zi.value = String(min);
        else if (v > max) zi.value = String(max);
        syncCMFromZone();
      }
    }
  }

  /// 根据下拉值刷新带号/CM/置灰
  function refreshForm() {
    const val = sel ? sel.value : '3';
    const isDeg = (val === 'deg');
    const band = curBand();
    if (zi) zi.disabled = isDeg;
    if (cmInput) cmInput.disabled = isDeg;
    if (isDeg) {
      if (zi) { zi.value = ''; zi.placeholder = '逆投影用源带号'; }
      if (cmInput) { cmInput.value = ''; cmInput.placeholder = '—'; }
      return;
    }
    const rec = computeRecommendedZone(info, band);
    if (zi) {
      zi.min = band === 6 ? 13 : 24;
      zi.max = band === 6 ? 23 : 45;
      zi.placeholder = rec.zone ? '推荐 ' + rec.zone : '自动推算';
      zi.value = rec.zone ? String(rec.zone) : '';
    }
    syncCMFromZone();
  }

  refreshForm();

  // 恢复上次填的带号（优先级高于推荐）
  if (projZone != null && zi && !zi.disabled) {
    zi.value = String(projZone);
    syncCMFromZone();
  }

  // 事件绑定（_projBound 守卫防重复）
  if (sel && !sel._projBound) { sel.addEventListener('change', refreshForm); sel._projBound = true; }
  if (zi && !zi._projBound) { zi.addEventListener('input', syncCMFromZone); zi._projBound = true; }
  if (zi && !zi._clampBound) { zi.addEventListener('change', clampZone); zi._clampBound = true; }
  if (cmInput && !cmInput._projBound) {
    cmInput.addEventListener('input', () => syncZoneFromCM(false));
    cmInput.addEventListener('change', () => syncZoneFromCM(true));
    cmInput._projBound = true;
  }
}

const openProjModal = function () {
  const overlay = $('projModal');
  if (!overlay) return;
  const info = currentCrsInfo || (loadedFiles[0] && loadedFiles[0].crs_info);
  renderProjModal(info);
  overlay.classList.add('on');
};

const closeProjModal = function () {
  const overlay = $('projModal');
  if (overlay) overlay.classList.remove('on');
};

const applyProjMode = function () {
  const sel = $('projFormSelect');
  const val = sel ? sel.value : '3';
  const zi = $('projZoneInput');

  if (val === 'deg') {
    window._projFormValue = val; // 记忆下次恢复
    projMode = 'D';
    projZone = null;
  } else {
    const xmax = currentCrsInfo && currentCrsInfo.xmax;
    // u='度' 但坐标量级>360 → PRJ 错标地理，实际是投影（米）
    const inputIsDegree = currentCrsInfo && currentCrsInfo.u === '度' && !(xmax != null && Math.abs(xmax) > 360);
    const zRaw = zi ? zi.value.trim() : '';
    const dstZone = zRaw ? parseInt(zRaw, 10) : null;
    // srcZone 优先 currentCrsInfo.z，空则从坐标范围推断（8 位数带前缀时）
    let srcZone = currentCrsInfo && currentCrsInfo.z;
    if (!srcZone && currentCrsInfo && currentCrsInfo.xmax != null && currentCrsInfo.xmax >= 10000000) {
      srcZone = Math.round((currentCrsInfo.xmax - 500000) / 1000000);
    }
    // inputBand 优先 currentCrsInfo.b，空则从 srcZone 推断（3°带 24-45 / 6°带 13-23）
    let inputBand = (currentCrsInfo && currentCrsInfo.b) || '';
    if (!inputBand && srcZone) {
      inputBand = (srcZone >= 24 && srcZone <= 45) ? '3' : (srcZone >= 13 && srcZone <= 23) ? '6' : '';
    }
    const mode = inferProjMode(inputIsDegree, inputBand, val, srcZone, dstZone);
    // 同带同号（或分带未知）→ 无需投影，前缀交给「带号前缀」开关；弹窗保持打开供改选
    if (!mode) {
      toast('目标与当前坐标系相同，无需投影；如需带号前缀请用「带号前缀」开关');
      return;
    }
    window._projFormValue = val;
    projMode = mode;
    projZone = dstZone;
  }

  // toast 文案
  const bStr = val === 'deg' ? '' : (parseInt(val, 10) + '°带');
  const zStr = projZone ? String(projZone) : (val === 'deg' ? '源带号' : '?');
  const noPre = window._projNoPrefix ? ' 自然值' : '';
  const label = projMode === 'D' ? '投影→大地'
    : (projMode + ' ' + bStr + noPre + ' ' + zStr).trim();
  // og 与动态投影互斥
  syncOgGate(currentCrsInfo);
  toast('动态投影: ' + label, "ok");

  // 同步头表 CRS 字段（键名对齐属性表真实 key：几度分带/计量单位/带号/投影类型）
  const rows = collectAttrRows();
  const setRow = (key, v) => { const r = rows.find(a => a.k === key); if (r) r.v = v; };
  if (projMode === 'D') {
    // 投影→大地：大地坐标无分带/带号/投影类型
    setRow('计量单位', '度');
    setRow('几度分带', '');
    setRow('带号', '');
    setRow('投影类型', '无');
  } else {
    const bw = parseInt(val, 10) || 3;
    const srcZone = currentCrsInfo && currentCrsInfo.z ? parseInt(currentCrsInfo.z, 10) : null;
    const zone = projZone || srcZone;
    setRow('计量单位', '米');
    setRow('几度分带', String(bw));
    setRow('投影类型', '高斯克吕格');
    if (zone) setRow('带号', String(zone));
  }
  renderAttrRows(rows);

  updateProjButton();
  updatePreview();
  closeProjModal();
};

const resetProjMode = function () {
  clearProjectionState();
  // 恢复属性表到导入态（currentCrsInfo）
  if (currentCrsInfo) {
    const rows = collectAttrRows();
    const setRow = (k, v) => { const r = rows.find(a => a.k === k); if (r) r.v = v; };
    setRow('坐标系', currentCrsInfo.c || '');
    setRow('计量单位', currentCrsInfo.u || '米');
    setRow('几度分带', currentCrsInfo.b || '');
    setRow('带号', currentCrsInfo.z ? String(currentCrsInfo.z) : '');
    setRow('投影类型', currentCrsInfo.u === '度' ? '无' : '高斯克吕格');
    renderAttrRows(rows);
  }
  syncOgGate(currentCrsInfo);
  updateProjButton();
  updatePreview();
  toast('动态投影已关闭', "ok");
};

// 当前导入源的 CRS 信息（og 门禁 / 软提示用）
let currentCrsInfo = null;

// og 按钮门禁：仅大地坐标系（单位=度）输入时可点；切源时重置勾选残留。
function syncOgGate(crsInfo) {
  currentCrsInfo = crsInfo || null;
  const og = $("og");
  const oz = $("oz");
  if (!og) return;
  const isDegree = isDegreeInput();
  const projActive = projMode !== "keep";
  // og 与动态投影互斥：projMode 非 keep 时强制 og=false 并置灰
  og.disabled = !isDegree || projActive;
  if (projActive) og.checked = false;
  if (oz) oz.disabled = !(isDegree && og.checked && !projActive);
  refreshOgWarn();
}

// og 软提示：勾选且基准非 CGCS2000/WGS84（西安80/北京54 等）时提示百米级偏差。
function refreshOgWarn() {
  const og = $("og");
  const warn = $("ogWarn");
  if (!og || !warn) return;
  const c = currentCrsInfo?.c || "";
  const nonStd = !!c && !/2000|CGCS|WGS/i.test(c);
  warn.style.display = og.checked && nonStd && !og.disabled ? "block" : "none";
}

// 「按地块拆分」文件名字段下拉：动态列出导入数据的全部字段（序号/FID + 源字段并集）
function fillFilenameFieldOptions(names) {
  const sel = $("filename_field");
  if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = '<option value="">序号</option><option value="FID">FID</option>'
    + [...new Set(names)].map((n) => `<option value="${escAttr(n)}">${escAttr(n)}</option>`).join("");
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : "";
}

function processImport() {
  if (!loadedFiles.length) return;
  resetProjectionForNewData();
  const first = loadedFiles[0];
  autoMatchFields(first.field_names || []);
  fillFilenameFieldOptions(loadedFiles.flatMap((f) => f.field_names || []));
  if (first.crs_info) {
    // 合并 extent 信息到 crs_info
    if (first.xmin != null) first.crs_info.xmin = first.xmin;
    if (first.ymin != null) first.crs_info.ymin = first.ymin;
    if (first.xmax != null) first.crs_info.xmax = first.xmax;
    if (first.ymax != null) first.crs_info.ymax = first.ymax;
    headerManual = {}; // 新数据导入：CRS 相关行以数据为准
    autoFillHeader(first.crs_info);
  }
  syncOgGate(first.crs_info);
  resetFilterOnImport();
  updatePreview();
  updateProjButton();
  autoEnableProjPrefix();
  toast("已导入 " + loadedFiles.length + " 个文件", "ok");
}

function autoSetOutputDirS(filePath) {
  if (!filePath) return;
  const sep = filePath.includes("\\") ? "\\" : "/";
  const parts = filePath.split(sep);
  parts.pop();
  const dir = parts.join(sep) + sep + "临时数据";
  const inp = $("out_dir_s");
  if (inp && !inp.value) inp.value = dir;
}

function autoSetOutputDirT(filePath) {
  if (!filePath) return;
  const sep = filePath.includes("\\") ? "\\" : "/";
  const parts = filePath.split(sep);
  parts.pop();
  const dir = parts.join(sep) + sep + "临时数据";
  const inp = $("out_dir");
  if (inp && !inp.value) inp.value = dir;
}

const FIELD_PLACEHOLDER = { fn: "DKMC", fi: "DKBH", fa: "MJ", fu: "DKYT", fm: "TFH", fd: "DLBM" };
const AREA_UNITS = [
  { source: "__area_sqm__", label: "平方米" },
  { source: "__area_mu__", label: "亩" },
  { source: "__area_ha__", label: "公顷" },
  { source: "__area_km2__", label: "平方千米" },
];
const isAutoArea = (source) => AREA_UNITS.some(u => u.source === source);
const areaDecimals = (source, value) => value == null
  ? (source === "__area_sqm__" ? 2 : 4)
  : Math.min(6, Math.max(0, Number.parseInt(value, 10) || 0));
function areaSourceOptions(cur) {
  return AREA_UNITS.map(u => `<option value="${u.source}"${cur === u.source ? " selected" : ""}>${u.label}(自动)</option>`).join("");
}
function syncSimpleAreaControls() {
  $("simpleAreaPrecision").hidden = !isAutoArea($("fa")?.value);
}

function setSelectValue(select, value) {
  if (![...select.options].some((option) => option.value === value)) select.add(new Option(value, value));
  select.value = value;
}

function autoMatchFields(fieldNames) {
  // 统一三段式下拉：① 不填 ② 占位文字 ③ 数据字段名
  // SHP/GDB 来源不同但结构一致；面积(fa)额外支持自动计算。
  // 默认：fa=公顷(自动)，其余=不填
  lastFieldNames = fieldNames || [];
  for (const key of Object.keys(FIELD_PLACEHOLDER)) {
    const sel = $(key);
    if (!sel) continue;
    const previous = sel.value;
    const isArea = key === "fa";
    let html = '<option value="">不填</option>';
    html += `<option value="__placeholder__">${FIELD_PLACEHOLDER[key]} (占位)</option>`;
    if (isArea) {
      html += areaSourceOptions("__area_ha__");
    }
    fieldNames.forEach((fn) => {
      html += `<option value="${escAttr(fn)}">${escAttr(fn)}</option>`;
    });
    sel.innerHTML = html;
    // 旧值在新数据集里不存在时按候选列名重匹配，仍无匹配才回退占位/自动面积
    let next = previous;
    if (![...sel.options].some((o) => o.value === next)) {
      next = (FIELD_MATCH_RULES[key] || []).find((n) => fieldNames.includes(n))
        || (isArea ? "__area_ha__" : "__placeholder__");
    }
    sel.value = next;
  }
  syncSimpleAreaControls();
  // 高级模式开启时同步重建行内映射源下拉（保留仍存在的选中值）
  if ($("advMode")?.checked && advInitialized) {
    renderFieldRows(collectFieldRows());
  }
}

// ═══ 字段映射高级模式 ═══
// 固定清单 14 项；与后端 adv_placeholder / STANDARD_META_FIELDS 联动，增删需双端同步
const ADV_FIELD_NAMES = ["坐标点个数","地块面积","图斑面积","地块编号","图斑编号","地块名称","补充耕地实施年份","耕地坡度级别","图形属性","图幅号","地块用途","备注","地类","耕地质量等级"];
// 锁定字段（按映射源判定——字段名可自由编辑，改名不丢锁定能力）：源固定不可改、行不可删
const ADV_LOCKED_SRC = { "__count__": 1, "__geom__": 1 };
// 高级字段名 → 占位文字（与 Rust convert.rs adv_placeholder 镜像）
const ADV_PLACEHOLDER = { "地块名称": "DKMC", "地块编号": "DKBH", "图斑编号": "DKBH", "地块面积": "MJ", "图斑面积": "MJ", "地块用途": "DKYT", "图幅号": "TFH", "地类": "DLBM" };
const ADV_AREA_FIELDS = ["地块面积", "图斑面积"];
// 8 字段标准预设（默认，与后端 STANDARD_META_FIELDS 一致）
const STD_ADV_ROWS = [
  { name: "坐标点个数", source: "__count__" },
  { name: "地块面积", source: "__area_ha__" },
  { name: "地块编号", source: "" },
  { name: "地块名称", source: "" },
  { name: "图形属性", source: "__geom__" },
  { name: "图幅号", source: "" },
  { name: "地块用途", source: "" },
  { name: "地类", source: "" },
];
// 12 字段补充耕地预设（20260818 模板）
const BCG_ADV_ROWS = [
  { name: "坐标点个数", source: "__count__" },
  { name: "图斑面积", source: "__area_ha__" },
  { name: "图斑编号", source: "" },
  { name: "地块名称", source: "" },
  { name: "补充耕地实施年份", source: "" },
  { name: "耕地坡度级别", source: "" },
  { name: "图形属性", source: "__geom__" },
  { name: "图幅号", source: "" },
  { name: "地块用途", source: "" },
  { name: "备注", source: "" },
  { name: "地类", source: "" },
  { name: "耕地质量等级", source: "" },
];
let advInitialized = false; // 首次开启高级模式时从简单模式 6 下拉继承
let advPreset = "std";      // "std" | "bcg" | "custom"（补充耕地开关的三态）
let lastFieldNames = [];    // 最近一次导入的源字段表（供行内映射源下拉重建）

// 生成某字段名的映射源下拉选项（锁定行按 source 判定，返回单一锁定选项；面积选项按 name 或既有 source）
function buildAdvSourceOptions(name, cur) {
  if (ADV_LOCKED_SRC[cur]) {
    return `<option value="${cur}" selected>${cur === "__count__" ? "自动统计点数" : "固定「面」"}</option>`;
  }
  // 首项文案：空字段名行引导「选字段」，已选字段行显示「不填」（该列输出空值）
  let html = `<option value="">${name ? "不填" : "选字段"}</option>`;
  if (ADV_PLACEHOLDER[name]) {
    html += `<option value="__placeholder__"${cur === "__placeholder__" ? " selected" : ""}>${ADV_PLACEHOLDER[name]} (占位)</option>`;
  }
  if (ADV_AREA_FIELDS.includes(name) || (cur && cur.startsWith("__area_"))) {
    html += areaSourceOptions(cur);
  }
  lastFieldNames.forEach((fn) => {
    html += `<option value="${escAttr(fn)}"${cur === fn ? " selected" : ""}>${escAttr(fn)}</option>`;
  });
  // 当前值不在候选（如源字段已移除）→ 置顶保留，避免静默丢配置
  if (cur && cur !== "__placeholder__" && !isAutoArea(cur)
      && !lastFieldNames.includes(cur)) {
    html = `<option value="${escAttr(cur)}" selected>${escAttr(cur)}</option>` + html;
  }
  return html;
}

function renderFieldRows(rows) {
  const box = $("fieldRows");
  if (!box) return;
  box.innerHTML = "";
  rows.forEach((row, i) => {
    const locked = !!ADV_LOCKED_SRC[row.source];
    const div = document.createElement("div");
    div.className = "attr-row field-row";
    div.dataset.i = String(i);
    // 左列字段名可编辑（自绘候选弹层 advSuggest）：空值 = 无名值列（placeholder「新行」），候选 = 14 项清单
    // v4.6：锁定行（自动统计点数/固定「面」）也可删；只是源不可改
    const btnHtml = `<button class="abtn del" data-act="del" data-i="${i}" title="删除此行" aria-label="删除此行">${ICON_X}</button>`;
    div.innerHTML =
      `${GRIP_HTML}` +
      `<input class="fk" data-i="${i}" data-f="name" maxlength="30" autocomplete="off" spellcheck="false" placeholder="新行" value="${escAttr(row.name)}">` +
      `<span class="feq">←</span>` +
      `<select class="fmap" data-i="${i}" data-f="source"${locked ? " disabled" : ""}>${buildAdvSourceOptions(row.name, row.source)}</select>` +
      btnHtml +
      `<div class="area-precision"${isAutoArea(row.source) ? "" : " hidden"}><label for="advAreaDecimals${i}">小数位</label><select class="area-decimals" id="advAreaDecimals${i}" aria-label="${escAttr(row.name || "新字段")}小数位">` +
      [0,1,2,3,4,5,6].map(n => `<option value="${n}"${n === areaDecimals(row.source, row.area_decimals) ? " selected" : ""}>${n} 位</option>`).join("") + `</select></div>`;
    box.appendChild(div);
  });
  hideAdvSuggest();
}

function collectFieldRows() {
  const box = $("fieldRows");
  if (!box || !box.children.length) return advInitialized ? [] : STD_ADV_ROWS.map((r) => ({ ...r }));
  const rows = [];
  box.querySelectorAll(".field-row").forEach((div) => {
    rows.push({
      name: div.querySelector(".fk")?.value ?? "",
      source: div.querySelector(".fmap")?.value ?? "",
      area_decimals: Number(div.querySelector(".area-decimals")?.value ?? 4),
    });
  });
  return rows;
}

function advRowsMatchPreset(rows, preset) {
  const p = preset === "bcg" ? BCG_ADV_ROWS : STD_ADV_ROWS;
  return rows.length === p.length && rows.every((r, i) => sameFieldRow(r, p[i]));
}
function sameFieldRow(a, b) {
  return a.name === b.name && a.source === b.source
    && (!isAutoArea(a.source) || areaDecimals(a.source, a.area_decimals) === areaDecimals(b.source, b.area_decimals));
}

// ─── 用户字段方案 CRUD（localStorage tg_adv_tpl）───
// 同名覆盖即更新：新名=增 / 下拉选中=查 / 同名保存=改 / ✕=删
function readAdvTpls() {
  try {
    const arr = JSON.parse(localStorage.getItem("tg_adv_tpl") || "[]");
    return Array.isArray(arr)
      ? arr.filter((t) => t && t.id && t.n && Array.isArray(t.rows)).slice(0, 50)
      : [];
  } catch { return []; }
}
function writeAdvTpls(tpls) {
  try { localStorage.setItem("tg_adv_tpl", JSON.stringify(tpls)); } catch (e) { console.warn("保存字段方案失败:", e); }
}
function matchAdvTpl(rows) {
  for (const t of readAdvTpls()) {
    if (t.rows.length === rows.length && t.rows.every((r, i) => sameFieldRow(r, rows[i]))) return t.id;
  }
  return null;
}
// 存为方案：行内命名输入（WebView2 对 window.prompt 静默返回 null，弃用 prompt）
window.saveAdvTpl = function () {
  const inp = $("tplNameInput");
  if (!inp || inp.style.display !== "none") return;
  $("bcgSel").style.display = "none";
  inp.value = "";
  inp.style.display = "";
  $("btnTplOk").style.display = "";
  $("btnTplCancel").style.display = "";
  inp.focus();
};
function closeTplNameInput() {
  ["tplNameInput", "btnTplOk", "btnTplCancel"].forEach((id) => { const e = $(id); if (e) e.style.display = "none"; });
  pendingOverwrite = "";
  disarmButton($("btnTplOk"));
  const sel = $("bcgSel");
  if (sel) sel.style.display = "";
  renderBcgSel();
}
window.cancelAdvTplSave = function () { closeTplNameInput(); };
let pendingOverwrite = ""; // 重名待确认覆盖的方案名；改名/失焦/关闭即失效，须显式再点「覆盖?」才执行
let tplSaving = false; // 防重入：异步保存未完成时再点 ✓ 不重复执行
window.confirmAdvTplSave = function () {
  const inp = $("tplNameInput");
  if (!inp || inp.style.display === "none" || tplSaving) return;
  const n = inp.value.trim();
  if (!n) { toast("方案名不能为空", "err"); inp.focus(); return; }
  const hit = readAdvTpls().find((t) => t.n === n);
  if (hit && n !== pendingOverwrite) {
    pendingOverwrite = n;
    armVisual($("btnTplOk"), "覆盖?");
    toast("方案「" + n + "」已存在：再点一次「覆盖?」确认覆盖，或改个名字", "err");
    return;
  }
  tplSaving = true;
  try {
    const rows = collectFieldRows();
    // 内容与预设/已有方案完全相同 → 拒绝保存（防冗余方案与「切换后名字不变化」的困惑）
    const sameAs = (p) => p.length === rows.length && p.every((r, i) => sameFieldRow(r, rows[i]));
    if (advRowsMatchPreset(rows, "std")) { closeTplNameInput(); toast("与预设「8 字段标准」内容完全相同，无需另存方案"); return; }
    if (advRowsMatchPreset(rows, "bcg")) { closeTplNameInput(); toast("与预设「补充耕地模式」内容完全相同，无需另存方案"); return; }
    const dup = readAdvTpls().find((t) => t.n !== n && sameAs(t.rows));
    if (dup) { closeTplNameInput(); toast("与已有方案「" + dup.n + "」内容完全相同，无需重复保存"); return; }
    const tpls = readAdvTpls();
    const h = tpls.find((t) => t.n === n);
    if (h) h.rows = rows; else tpls.push({ id: "t" + Date.now(), n, rows });
    writeAdvTpls(tpls);
    advPreset = (h || tpls[tpls.length - 1]).id; // 保存即选中：内容与预设相同时也显示方案名（否则删除入口找不到 t 前缀态）
    closeTplNameInput();
    toast(h ? "已更新方案「" + n + "」" : "已保存方案「" + n + "」", "ok");
  } finally {
    tplSaving = false;
  }
};
window.delAdvTpl = function () {
  if (!readAdvTpls().length) { toast("还没有保存过自定义方案", "err"); return; }
  if (!String(advPreset).startsWith("t")) { toast("请先在下拉中选中要删除的方案", "err"); return; }
  const t = readAdvTpls().find((x) => x.id === advPreset);
  if (!t) { toast("方案数据异常：请重新在下拉中选择后重试", "err"); return; }
  const id = t.id, name = t.n;
  armButton($("btnDelTpl"), "确认删除?", () => {
    writeAdvTpls(readAdvTpls().filter((x) => x.id !== id));
    advPreset = "custom"; // 行保留不动，仅预设态回自定义
    renderBcgSel();
    toast("已删除方案「" + name + "」", "ok");
  });
};

// 行改动后判定当前命中哪个预设（std → bcg → 用户方案 → custom；完全一致才亮预设态）
function syncAdvPresetState() {
  const rows = collectFieldRows();
  advPreset = advRowsMatchPreset(rows, "std") ? "std"
    : advRowsMatchPreset(rows, "bcg") ? "bcg"
    : (matchAdvTpl(rows) || "custom");
  renderBcgSel();
}

// 预设下拉：固定项（std/bcg/custom）+ 用户方案动态项（value=方案 id，前缀 t 与固定项区分）
function renderBcgSel() {
  const sel = $("bcgSel");
  if (!sel) return;
  sel.innerHTML =
    `<option value="std">8 字段标准</option>` +
    `<option value="bcg">补充耕地模式</option>` +
    readAdvTpls().map((t) => `<option value="${escAttr(t.id)}">${escAttr(t.n)}</option>`).join("") +
    `<option value="custom">自定义</option>`;
  sel.value = String(advPreset);
  if (sel.value !== String(advPreset)) { advPreset = "custom"; sel.value = "custom"; } // 方案已删 → 回自定义
  // 有自定义方案即显示删除入口（不依赖选中态——改过字段后 ✕ 消失曾让用户找不到删除入口）
  const del = $("btnDelTpl");
  if (del) del.style.display = readAdvTpls().length > 0 ? "" : "none";
}

// ─── 字段名候选弹层（自绘，body 级 fixed 定位防 #fieldRows overflow 裁剪）───
let advSug = null;
function ensureAdvSuggest() {
  if (advSug) return advSug;
  advSug = document.createElement("div");
  advSug.id = "advSuggest";
  document.body.appendChild(advSug);
  advSug.addEventListener("mousedown", (e) => {
    const opt = e.target.closest(".opt");
    if (!opt) return;
    e.preventDefault(); // 阻止 input 先失焦
    const inp = advSug._inp;
    if (inp) {
      if (opt.dataset.v !== "__keep__") inp.value = opt.dataset.v;
      commitFieldName(inp);
    }
  });
  return advSug;
}
function showAdvSuggest(inp) {
  const box = ensureAdvSuggest();
  const q = inp.value.trim();
  const hits = ADV_FIELD_NAMES.filter((n) => !q || n.includes(q));
  box.innerHTML =
    hits.map((n) => `<div class="opt" data-v="${escAttr(n)}">${escAttr(n)}</div>`).join("") +
    (q && !ADV_FIELD_NAMES.includes(q) ? `<div class="opt dim" data-v="__keep__">用「${escAttr(q)}」作自定义名</div>` : "");
  const r = inp.getBoundingClientRect();
  box.style.left = r.left + "px";
  box.style.top = r.bottom + 2 + "px";
  box.style.minWidth = r.width + "px";
  box.style.display = "block";
  box._inp = inp;
}
function hideAdvSuggest() { if (advSug) advSug.style.display = "none"; }

// 字段名提交（回车/失焦/候选点击）：trim → 重建该行源下拉（占位/面积选项随名变）→ 同步预设态。
// 不全量 renderFieldRows——避免打断其他行正在进行的输入
function commitFieldName(inp) {
  inp.value = inp.value.trim();
  const fmap = inp.closest(".field-row")?.querySelector("select.fmap");
  if (fmap && !fmap.disabled) {
    let cur = fmap.value;
    if (cur === "__placeholder__" && !ADV_PLACEHOLDER[inp.value]) cur = ""; // 新名无占位映射 → 该列转空值
    fmap.innerHTML = buildAdvSourceOptions(inp.value, cur);
    fmap.value = cur;
  }
  hideAdvSuggest();
  syncAdvPresetState();
  updatePreview();
}

function bindFieldRowEvents() {
  const box = $("fieldRows");
  if (!box) return;
  box.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act='del']");
    if (btn) deleteRowByIndex(btn, collectFieldRows, renderFieldRows, syncAdvPresetState);
  });
  // 字段名 input：输入中只更新候选与自动保存，绝不重渲染（保焦点光标）
  box.addEventListener("input", (e) => {
    if (e.target.matches("input.fk")) { showAdvSuggest(e.target); scheduleAutoSave(); }
  });
  box.addEventListener("focusin", (e) => { if (e.target.matches("input.fk")) showAdvSuggest(e.target); });
  box.addEventListener("focusout", (e) => { if (e.target.matches("input.fk")) hideAdvSuggest(); });
  box.addEventListener("keydown", (e) => {
    if (!e.target.matches("input.fk")) return;
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); e.target.blur(); } // 借 blur 的 change 提交
    else if (e.key === "Escape") hideAdvSuggest();
  });
  box.addEventListener("scroll", hideAdvSuggest, { passive: true });
  box.addEventListener("change", (e) => {
    if (e.target.matches("input.fk")) { commitFieldName(e.target); return; }
    if (e.target.matches("select.fmap, select.area-decimals")) {
      if (e.target.matches("select.fmap")) {
        const row = e.target.closest(".field-row");
        row.querySelector(".area-precision").hidden = !isAutoArea(e.target.value);
      }
      syncAdvPresetState();
      updatePreview();
    }
  });
  bindGripMouseReorder(box, ".field-row", collectFieldRows, renderFieldRows, syncAdvPresetState);
}

// 首次开启高级模式：继承简单模式 6 下拉已选的源字段（输出与现状等价，仅多列表行）
function inheritAdvFromSimple() {
  const byName = {
    "地块名称": $("fn")?.value || "",
    "地块编号": $("fi")?.value || "",
    "地块面积": $("fa")?.value || "__area_ha__",
    "地块用途": $("fu")?.value || "",
    "图幅号": $("fm")?.value || "",
    "地类": $("fd")?.value || "",
  };
  return STD_ADV_ROWS.map((r) => ({ ...r, source: byName[r.name] !== undefined ? byName[r.name] : r.source,
    area_decimals: r.name === "地块面积" ? Number($("areaDecimals").value) : 4 }));
}

function setAdvModeOn(on) {
  $("advMode").checked = on;
  if (on && !advInitialized) {
    advInitialized = true;
    renderFieldRows(inheritAdvFromSimple());
    syncAdvPresetState();
  }
  const simple = $("fieldSimple");
  const advBox = $("fieldAdv");
  if (simple) simple.style.display = on ? "none" : "";
  if (advBox) advBox.style.display = on ? "" : "none";
  syncFieldModeTabs(on);
  updatePreview();
}

function syncFieldModeTabs(on) {
  document.querySelectorAll(".field-mode-tab").forEach(tab => {
    const selected = (tab.dataset.fieldMode === "advanced") === on;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  });
}

// 恢复配置（ld 用）：adv = { on, preset, rows } 或 null（旧配置 → 关闭态）
function applyAdvConfig(adv) {
  const on = !!(adv && adv.on);
  if (adv && Array.isArray(adv.rows)) {
    advInitialized = true;
    const rows = adv.rows.map((r) => ({ name: r?.name || "", source: r?.source || "", area_decimals: areaDecimals(r?.source, r?.area_decimals) }));
    renderFieldRows(rows);
    advPreset = adv.preset || "std";
    syncAdvPresetState();
  } else if (on) {
    advInitialized = true;
    renderFieldRows(inheritAdvFromSimple());
    advPreset = "std";
  } else {
    advInitialized = false;
    advPreset = "std";
  }
  const cb = $("advMode");
  if (cb) cb.checked = on;
  const simple = $("fieldSimple");
  const advBox = $("fieldAdv");
  if (simple) simple.style.display = on ? "none" : "";
  if (advBox) advBox.style.display = on ? "" : "none";
  syncFieldModeTabs(on);
}

// 简写 → 中文键名（autoFillHeader 的 info 可能用简写或中文键）
const ATTR_AUTO_KEY = { c: "坐标系", b: "几度分带", j: "投影类型", u: "计量单位", z: "带号" };

function autoFillHeader(info) {
  if (!info) return;
  const rows = collectAttrRows();
  let changed = false;
  for (const [short, cnKey] of Object.entries(ATTR_AUTO_KEY)) {
    const val = info[short] || info[cnKey];
    if (val && !headerManual[cnKey]) {
      const row = rows.find((r) => r.k.trim() === cnKey);
      if (row && row.v !== String(val)) { row.v = String(val); changed = true; }
    }
  }
  if (changed) { renderAttrRows(rows); updatePreview(); }
}

function autoFillHeaderFromTxt(info) {
  autoFillHeader(info);
}

// ═══ TXT 导入 ═══
const importTxt = async function () {
  try {
    const result = await tauriInvoke("pick_txt_files");
    if (result.failed && result.failed.length) {
      toast("以下文件解析失败：" + result.failed.join("、"), "err");
    }
    if (!result.files || result.files.length === 0) return;
    txtFiles = result.files;
    renderTxtFileList();
    renderTxtParseLog();
    if (txtFiles[0]?.crs_info) autoFillHeaderFromTxt(txtFiles[0].crs_info);
    autoSetOutputDirT(txtFiles[0]?.path);
  } catch (e) {
    toast("导入失败: " + e, "err");
  }
};

function renderTxtFileList() {
  const fl = $("flT");
  if (!fl) return;
  fl.innerHTML = txtFiles.map((f, i) => `<div class="fitem"><span class="fn">${ICON_LAYERS} ${escAttr(f.name)}</span><span class="fs">${(f.size / 1024).toFixed(0)}KB</span><button class="fitem-close" data-remove-txt="${i}" title="移除" aria-label="移除该文件">${ICON_X}</button></div>`).join("");
  const tag = $("impTTag");
  if (tag) tag.textContent = txtFiles.length ? `${txtFiles.length} 个文件` : "未导入";
}

const removeTxtFile = function (i) {
  txtFiles.splice(i, 1);
  if (!txtFiles.length) {
    const fl = $("flT"); if (fl) fl.innerHTML = "";
    const pv = $("pvT"); if (pv) pv.textContent = "等待导入 TXT 文件…";
    return;
  }
  renderTxtFileList();
  renderTxtParseLog();
};

function renderTxtParseLog() {
  const pv = $("pvT");
  if (!pv) return;
  pv.textContent = txtFiles.length
    ? txtFiles.map((f) => f.parse_log).join("\n\n")
    : "等待导入 TXT 文件…";
}

const clearAllFiles = function () { loadedFiles = []; sourceType = null; sourcePath = null; gdbLayers = []; selectedLayers = []; gdbTempSelected = []; window._gdbName = ""; resetProjectionForNewData(); syncMergeOutputOption(); syncOgGate(null); const fl = $("fl"); if (fl) fl.innerHTML = ""; const out = $("out_dir_s"); if (out) out.value = ""; updateProjButton(); QB.clearRows(); try { localStorage.removeItem("tg_flt2"); } catch (e) {} TV.reset(); MV.reset(); lastGeoKey = ""; toast("已清空", "ok"); };
const clearAllFilesTxt = function () { txtFiles = []; const fl = $("flT"); if (fl) fl.innerHTML = ""; const pv = $("pvT"); if (pv) pv.textContent = "等待导入 TXT 文件…"; const out = $("out_dir"); if (out) out.value = ""; toast("已清空", "ok"); };

// ═══ Preview ═══
function updatePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => up(), 150);
  scheduleAutoSave();
}

// 自动保存 usr 工作副本（命名预设由「保存」按钮管理，避免 HMR / 刷新丢失未保存编辑）
function flushAutoSave() {
  if (cur !== "usr") return;
  const c = getConfig();
  cfgs["usr"] = { ...cfgs["usr"], h: c.h, p: getSavedOptions(), f: c.f, t: getTxtOptions(), direction: document.querySelector(".app").dataset.mode, projection_form: window._projFormValue || "" };
  try { localStorage.setItem("tg_dark", JSON.stringify(cfgs)); } catch (e) { console.warn("autoSave failed:", e); }
}

function scheduleAutoSave() {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(flushAutoSave, 400);
}

// 导入新要素时清空筛选条件与选中状态（跨启动的「恢复上次筛选」不受影响）
function resetFilterOnImport() {
  QB.clearRows();
  try { localStorage.removeItem("tg_flt2"); } catch (e) {}
  TV.clearSelection();
  TV.applyFromBuilder(QB.getWhere());
  lastGeoKey = "";
}

// 属性表/地图的结构化地块数据（全量口径，不吃筛选；预览/导出走 options.plot_filter）
// seq：调用方的请求序号，响应返回时若已过期则整包丢弃（避免旧数据覆盖新数据）
let lastGeoKey = "";
async function refreshPlotGeo(shpPaths, cfg, opt, seq) {
  try {
    const geoKey = JSON.stringify([
      shpPaths, sourceType, sourcePath, selectedLayers,
      opt.ox, opt.oj, opt.on, opt.oo, opt.oc, opt.og, opt.zone_type,
      opt.proj_mode, opt.proj_zone, opt.proj_no_prefix, opt.point_layout,
    ]);
    if (geoKey === lastGeoKey) return;
    const geo = await tauriInvoke("read_plot_table_geo", { shpPaths, sourceType, sourcePath, headerCfg: cfg.h, fieldMapping: cfg.f, options: { ...opt, plot_filter: null }, selectedLayers: sourceType === "gdb" ? selectedLayers : [] });
    if (seq !== previewSeq) return;
    lastGeoKey = geoKey;
    TV.setData(geo);
    MV.setData(geo);
    // 部备案埋桩来源字段下拉随源字段刷新（保留当前选择）
    bbSetFieldNames(TV.getFieldNames());
    // 字段下拉刷新 + 按当前条件重算筛选（字段列变了命中可能不同）
    QB.setFields(TV.getFieldNames());
    TV.applyFromBuilder(QB.getWhere());
  } catch (e) {
    if (seq !== previewSeq) return;
    console.error("plot geo error:", e);
    toast("读取地块数据失败: " + (e?.message || e), "err");
  }
}

const up = async function () {
  const seq = ++previewSeq;
  const hpi = $("hpi")?.value || "";
  const attrLines = collectAttrRows()
    .filter((r) => r.k.trim() !== "" || r.v.trim() !== "")
    .map((r) => `${r.k}=${r.v}`);
  // 空载骨架必须和真实输出同口径：尊重「不输出表头」与「不输出 [地块坐标] 段标题」
  const hdrOmit = $("hdrOmit")?.checked || false;
  const secOmit = $("secOmit")?.checked || false;
  let out = "";
  if (!hdrOmit) {
    if (hpi.trim()) out += `[项目信息]\n${hpi.trim()}\n`;
    out += `[属性描述]\n${attrLines.join("\n")}\n`;
  }
  if (!secOmit) out += "[地块坐标]";

  const cfg = getConfig();
  const opt = getOptions();
  const shpPaths = loadedFiles.map((f) => f.shp_path).filter(Boolean);
  if (!shpPaths.length && !sourcePath) setBbStatus("未导入 SHP/GDB，无法生成界址点预览。", true);
  if (sourceType === "gdb" && selectedLayers.length === 0) {
    const pv = $("pv");
    if (pv) pv.textContent = "请先在左栏选择 GDB 要素类（点击 GDB 行打开选择框）";
    setBbStatus("GDB 尚未选择要素类，预览/导出不可用。", true);
    return;
  }

  if (shpPaths.length > 0 || sourcePath) {
    const spin = $('pvSpin');
    try {
      if (spin) spin.classList.add('on');
      // 先发地块数据请求（不 await：与预览并行；预览失败也不影响属性表/地图）
      const geoP = refreshPlotGeo(shpPaths, cfg, opt, seq);
      setBbStatus("正在生成坐标行列预览…");
      const txt = await tauriInvoke("read_shp_to_txt_preview", { shpPaths, sourceType, sourcePath, headerCfg: cfg.h, fieldMapping: cfg.f, options: opt, selectedLayers: sourceType === "gdb" ? selectedLayers : [] });
      // 期间又触发了新的预览请求 → 本次响应已过期，丢弃（不写预览文本/状态）
      if (seq !== previewSeq) return;
      if (txt) {
        const pv = $("pv");
        if (pv) pv.textContent = txt;
        setBbStatus(`预览已更新：${collectPointRows().length} 列。导出请使用下方按钮。`);
        await geoP;
        return;
      }
      setBbStatus("没有可输出的坐标内容：请检查导入数据和筛选条件。", true);
    } catch (e) {
      if (seq !== previewSeq) return; // 过期请求的失败不打扰用户
      console.error("Preview error:", e);
      const message = e?.message || e;
      setBbStatus("预览失败：" + message, true);
      toast("预览失败: " + message, "err");
    }
    finally { if (seq === previewSeq && spin) spin.classList.remove('on'); }
  }
  const pv = $("pv");
  if (pv) {
    if (out) pv.textContent = out;
    else if (hdrOmit || secOmit) pv.textContent = "（按当前开关已省略全部段落；导入 SHP/GDB 后显示实际内容）";
    else pv.textContent = "请先导入 SHP 或 GDB 文件";
  }
}

// ═══ Run ═══
// 转换忙态：后端一次性返回结果、无中间进度事件 → 用不确定进度条 + 禁用按钮，
// 避免"进度条停在 0% 像卡死"和双击触发两次转换写同一目录。
async function withBusy(btn, progEl, txtEl, label, fn) {
  if (btn?.disabled) return;
  const original = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = label; }
  progEl?.classList.add("indet");
  if (txtEl) txtEl.textContent = label;
  try {
    return await fn();
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = original; }
    progEl?.classList.remove("indet");
    if (txtEl && txtEl.textContent === label) txtEl.textContent = "就绪";
  }
}

// 校验失败时定位到出错字段：切到所在页签 → 滚动到行 → 聚焦 → 短暂高亮
function focusAttrRow(key) {
  document.querySelectorAll(".mid-tab").forEach((b) => b.classList.toggle("on", b.dataset.mt === "hdr"));
  document.querySelectorAll(".mid-pane").forEach((p) => p.classList.toggle("on", p.dataset.mp === "hdr"));
  if (typeof switchHdrTab === "function") switchHdrTab("attr");
  const box = $("attrRows");
  const row = Array.from(box?.querySelectorAll(".attr-row") || [])
    .find((d) => (d.querySelector(".ak")?.value || "").trim() === key);
  const ctrl = row?.querySelector(".av");
  if (!ctrl) return;
  row.scrollIntoView({ block: "center" });
  ctrl.focus();
  row.classList.add("row-err");
  setTimeout(() => row.classList.remove("row-err"), 2400);
}

// 统一导出入口：是否追加距离/埋桩等由界址点页签的 point_layout 决定
const runShpToTxt = async function () {
  const shpPaths = loadedFiles.map((f) => f.shp_path).filter(Boolean);
  if (!shpPaths.length && !sourcePath) { toast("请先导入 SHP 或 GDB 文件", "err"); return; }
  // GDB 已导入但未勾选任何要素类：拦截，避免后端把"空"当作"全选"
  if (sourceType === "gdb" && selectedLayers.length === 0) {
    toast("请先在左栏点击 GDB 行，勾选要转换的要素类", "err"); return;
  }

  const zoneVal = collectAttrRows().find((r) => r.k.trim() === "带号")?.v.trim() || "";
  const opt = getOptions();
  const outputDegree = opt.proj_mode === "D" || (opt.proj_mode === "keep" && isDegreeInput());
  if (!outputDegree && (!zoneVal || !/^\d+$/.test(zoneVal))) {
    toast("请填写带号后再输出（中栏「表头 › 属性描述」的「带号」行）", "err");
    focusAttrRow("带号");
    return;
  }

  const outDir = $("out_dir_s")?.value || "";
  if (!outDir) {
    toast("请先选择输出目录（左栏「输出与选项 › 输出目录」右侧的浏览按钮）", "err");
    $("btnBrowseS")?.focus();
    return;
  }

  const cfg = getConfig();
  const fr = TV.getFilterUids();
  if (fr.error) { toast("筛选条件有误：" + fr.error.message, "err"); return; }
  if (fr.empty) { toast("筛选结果为空，请调整筛选条件", "err"); return; }

  const pf = $("pf");
  await withBusy($("btnRunStt"), pf, $("ps"), "转换中…", async () => {
    try {
      const sources = sourceType === "gdb"
        ? gdbLayers.filter((l) => selectedLayers.includes(l.name)).map((l) => [l.name, l.field_names])
        : loadedFiles.map((f) => [f.name, f.field_names]);
      await tauriInvoke("validate_config", { text: JSON.stringify(portableSnapshot()), sources });
      const result = await tauriInvoke("run_shp_to_txt", { shpPaths, sourceType, sourcePath, headerCfg: cfg.h, fieldMapping: cfg.f, options: opt, outputDir: outDir, selectedLayers: sourceType === "gdb" ? selectedLayers : [] });
      if (pf) pf.style.width = "100%";
      const ps = $("ps");
      if (ps) ps.textContent = "完成";
      toast(result.message, "ok");
    } catch (e) {
      if (pf) pf.style.width = "0";
      toast("转换失败: " + e, "err");
    }
  });
};

// ═══ 界址点坐标行列布局（预览/导出共用同一套 PointLayout） ═══
const POINT_CORE = [
  { kind: "point", label: "点号" },
  { kind: "ring", label: "环号" },
  { kind: "y", label: "Y坐标" },
  { kind: "x", label: "X坐标" },
];
const POINT_CUSTOM_KINDS = [
  { kind: "sequence", label: "序号" },
  { kind: "fixed", label: "固定值" },
  { kind: "field", label: "源字段" },
  { kind: "distance", label: "点距离" },
];
let seqContinuous = true;

function corePointRows() {
  return POINT_CORE.map(({ kind }) => ({ kind, source: "", value: "" }));
}

function buildPointFieldOptions(cur) {
  const names = [...new Set(lastFieldNames.filter(Boolean))];
  let html = `<option value="">${cur ? "缺失字段（输出空）" : "选择源字段"}</option>`;
  names.forEach((name) => {
    html += `<option value="${escAttr(name)}"${name === cur ? " selected" : ""}>${escAttr(name)}</option>`;
  });
  if (cur && !names.includes(cur)) {
    html = `<option value="${escAttr(cur)}" selected>${escAttr(cur)}（缺失）</option>` + html;
  }
  return html;
}

function renderPointRows(rows) {
  const box = $("bbRows");
  if (!box) return;
  box.innerHTML = "";
  rows.forEach((row, i) => {
    const core = POINT_CORE.find((c) => c.kind === row.kind);
    const div = document.createElement("div");
    div.className = "point-row";
    if (core) {
      div.innerHTML =
        `${GRIP_HTML}` +
        `<span class="pk" data-kind="${core.kind}">${core.label}</span>` +
        `<span class="pfx">自动</span>`;
    } else {
      const kind = POINT_CUSTOM_KINDS.some((c) => c.kind === row.kind) ? row.kind : "field";
      let valueCtrl;
      if (kind === "sequence") {
        valueCtrl =
          `<div class="seq-seg" role="group" aria-label="序号跨地块编号方式" title="序号每个 TXT 从 1 开始、跨环连续；此处选择跨地块是否连续编号">` +
          `<button type="button" class="seq-seg-btn${seqContinuous ? " on" : ""}" data-seq-cont="1">跨地块连续</button>` +
          `<button type="button" class="seq-seg-btn${seqContinuous ? "" : " on"}" data-seq-cont="0">每地块重置</button>` +
          `</div>`;
      } else if (kind === "field") {
        valueCtrl = `<select class="psource" title="选择输出到每条界址点的源字段">${buildPointFieldOptions(row.source)}</select>`;
      } else if (kind === "fixed") {
        const display = row.value || "";
        valueCtrl =
          `<span class="pvalue-read${display ? "" : " empty"}" data-value="${escAttr(display)}" title="${escAttr(display || "未设置")}">${display ? escAttr(display) : "未设置"}</span>` +
          `<button class="pbtn" data-act="edit" data-i="${i}" title="打开固定值编辑窗口">编辑</button>`;
      } else {
        valueCtrl =
          `<select class="punit" title="距离单位">` +
          `<option value="m"${row.unit === "km" ? "" : " selected"}>米</option>` +
          `<option value="km"${row.unit === "km" ? " selected" : ""}>千米</option>` +
          `<option value="cm"${row.unit === "cm" ? " selected" : ""}>厘米</option>` +
          `</select>` +
          `<select class="pprec" title="距离小数位">` +
          [0, 1, 2, 3, 4, 5, 6].map((n) => `<option value="${n}"${String(row.decimals ?? "3") === String(n) ? " selected" : ""}>${n}位</option>`).join("") +
          `</select>`;
      }
      div.innerHTML =
        `${GRIP_HTML}` +
        `<select class="pk">` +
        POINT_CUSTOM_KINDS.map((c) => `<option value="${c.kind}"${c.kind === kind ? " selected" : ""}>${c.label}</option>`).join("") +
        `</select>` + valueCtrl +
        `<button class="abtn del" data-act="del" data-i="${i}" title="删除此列" aria-label="删除此列">${ICON_X}</button>`;
    }
    box.appendChild(div);
  });
  bbSyncTag();
}

function collectPointRows() {
  const box = $("bbRows");
  if (!box || !box.children.length) return corePointRows();
  const rows = [];
  box.querySelectorAll(".point-row").forEach((div) => {
    const kindCtrl = div.querySelector(".pk");
    const kind = kindCtrl?.tagName === "SELECT" ? kindCtrl.value : kindCtrl?.dataset.kind || "point";
    const source = div.querySelector(".psource")?.value || "";
    const value = div.querySelector(".pvalue-read")?.dataset.value || "";
    const unit = div.querySelector(".punit")?.value || "m";
    const decimals = div.querySelector(".pprec")?.value || "3";
    rows.push({ kind, source, value, unit, decimals });
  });
  return rows;
}

function getPointLayout() {
  const rows = collectPointRows();
  if (rows.map((row) => row.kind).join(",") === POINT_CORE.map((row) => row.kind).join(",")) return null;
  const columns = rows.map((row) => {
    if (row.kind !== "distance") {
      return { kind: row.kind, source: row.source, value: row.value };
    }
    const decimals = Number.parseInt(row.decimals, 10);
    return {
      kind: row.kind,
      source: row.source,
      value: row.value,
      distance_unit: row.unit || "m",
      distance_decimals: Number.isFinite(decimals) ? Math.min(6, Math.max(0, decimals)) : 3,
    };
  });
  const distance = rows.find((row) => row.kind === "distance");
  return {
    columns,
    sequence_continuous: seqContinuous,
    stake_field: "",
    stake_default: "",
    distance_unit: distance?.unit || "m",
    distance_decimals: Number.isFinite(parseInt(distance?.decimals, 10))
      ? Math.min(6, Math.max(0, parseInt(distance.decimals, 10)))
      : 3,
  };
}

function applyPointLayoutConfig(config) {
  seqContinuous = config?.sequence_continuous ?? true;
  if (!config || !Array.isArray(config.columns) || !config.columns.length) {
    renderPointRows(corePointRows());
    bbSyncTag();
    return;
  }
  const rows = config.columns
    .map((row) => ({
      kind: row?.kind || "point",
      source: row?.source || "",
      value: row?.value || "",
      unit: row?.distance_unit || row?.unit || config.distance_unit || "m",
      decimals: row?.distance_decimals ?? row?.decimals ?? config.distance_decimals ?? "3",
    }))
    .filter((row) => POINT_CORE.some((core) => core.kind === row.kind)
      || POINT_CUSTOM_KINDS.some((kind) => kind.kind === row.kind));
  const seenCore = new Set();
  const normalized = [];
  rows.forEach((row) => {
    if (POINT_CORE.some((core) => core.kind === row.kind)) {
      if (seenCore.has(row.kind)) return;
      seenCore.add(row.kind);
    }
    normalized.push(row);
  });
  POINT_CORE.forEach((core) => {
    if (!seenCore.has(core.kind)) normalized.push({ kind: core.kind, source: "", value: "" });
  });
  renderPointRows(normalized.length ? normalized : corePointRows());
  bbSyncTag();
}

function bbSyncTag() {
  const el = $("bbTag");
  if (!el) return;
  const rows = collectPointRows();
  const distance = rows.find((row) => row.kind === "distance");
  if (!distance) {
    el.textContent = `${rows.length}列`;
    return;
  }
  const unit = { m: "米", km: "千米", cm: "厘米" }[distance.unit] || "米";
  el.textContent = `${rows.length}列 · 距离${unit}/${distance.decimals}位`;
}

function setBbStatus(message, isError = false) {
  const el = $("bbStatus");
  if (!el) return;
  el.textContent = message;
  el.classList.toggle("err", isError);
}

let pointValueEditIndex = null;

function openPointValueEditor(index) {
  const rows = collectPointRows();
  const row = rows[index];
  if (row?.kind !== "fixed") return;
  pointValueEditIndex = index;
  const input = $("pointValueInput");
  const start = $("btnPointValueStart");
  input.value = row.value || "";
  input.readOnly = true;
  start.textContent = "开始修改";
  $("pointValueModal")?.classList.add("on");
  start.focus();
}

function closePointValueEditor() {
  pointValueEditIndex = null;
  const input = $("pointValueInput");
  input.value = "";
  input.readOnly = true;
  $("btnPointValueStart").textContent = "开始修改";
  $("pointValueModal")?.classList.remove("on");
}

function commitPointValueEditor() {
  const index = pointValueEditIndex;
  const rows = collectPointRows();
  if (index == null || !rows[index] || rows[index].kind !== "fixed") {
    closePointValueEditor();
    return;
  }
  rows[index].value = $("pointValueInput").value.replace(/\s+/g, " ").trim();
  renderPointRows(rows);
  updatePreview();
  closePointValueEditor();
  toast("固定值已更新", "ok");
}

// 导入后刷新自定义字段下拉（保留当前选择）
let bbFieldsKey = "";
function bbSetFieldNames(names) {
  const key = (names || []).join("\u0001");
  if (key === bbFieldsKey) return;
  bbFieldsKey = key;
  renderPointRows(collectPointRows());
}
const runTxtToShp = async function () {
  if (!txtFiles.length) { toast("请先导入 TXT 文件", "err"); return; }
  const outDir = $("out_dir")?.value || "";
  if (!outDir) {
    toast("请先选择输出目录（左栏「输出设置 › 输出目录」右侧的浏览按钮）", "err");
    $("out_btn")?.focus();
    return;
  }

  const txtPaths = txtFiles.map((f) => f.path);
  const cfg = getConfig();
  const pf = $("pfT");
  await withBusy($("btnRunTts"), pf, $("psT"), "转换中…", async () => {
    try {
      const result = await tauriInvoke("run_txt_to_shp", {
        txtPaths,
        options: {
          output_shp: true,
          output_mode: document.querySelector('input[name="t_output_mode"]:checked')?.value || "one_to_one",
          filename_field: $("t_filename_field")?.value ?? "",
          output_dir: outDir,
          keep_lujin: $("t_keep_lujin")?.checked || false,
          keep_mingc: $("t_keep_mingc")?.checked || false,
        },
        headerCfg: cfg.h,
      });
      if (pf) pf.style.width = "100%";
      const psT = $("psT");
      if (psT) psT.textContent = "完成";
      toast(result.message, "ok");
    } catch (e) {
      if (pf) pf.style.width = "0";
      toast("转换失败: " + e, "err");
    }
  });
};

// ═══ Config ═══
function getConfig() {
  const advOn = $("advMode")?.checked || false;
  return {
    h: { attrs: collectAttrRows(), project_info: $("hpi")?.value || "", omit: $("hdrOmit")?.checked || false },
    f: {
      name: $("fn")?.value || "", id: $("fi")?.value || "", area: $("fa")?.value || "", use_field: $("fu")?.value || "", tfh: $("fm")?.value || "", dlbm: $("fd")?.value || "",
      area_decimals: Number($("areaDecimals")?.value ?? 4),
      omit_fields: $("fldOmit")?.checked || false,
      omit_coord_section: $("secOmit")?.checked || false,
      // 高级模式：on=开关态 / preset=预设态 / rows=行状态（持久化用）
      adv: { on: advOn, preset: advPreset, rows: advInitialized ? collectFieldRows() : null },
      // 发给 Rust FieldMapping.columns（高级模式开启才非空；空字段名行 = 占位「新行N」，输出空值列）
      columns: advOn && advInitialized
        ? collectFieldRows()
        : [],
    },
  };
}

function getOptions() {
  const outputMode = document.querySelector('input[name="output_mode"]:checked')?.value || "one_to_one";
  const filenameField = $("filename_field")?.value ?? "";
  return {
    ox: $("ox")?.checked || false,
    oj: $("oj")?.checked || false,
    on: $("on")?.checked || false,
    oo: $("oo")?.checked || false,
    oc: $("oc")?.value === "1",
    og: ($("og")?.checked && !$("og")?.disabled && projMode === "keep") || false,
    zone_type: parseInt($("oz")?.value, 10) || 3,
    proj_mode: projMode || "keep",
    // keep：前缀带号取导入识别（仅单文件且有带号才传；多文件/无带号传 null 原样输出）
    // 非 keep：弹窗目标带号（空由 Rust 按源带号/自动推算处理）
    proj_zone: projMode === "keep"
      ? (singleSourceLoaded() ? ((resolveCurrentZone(true) || {}).zone ?? null) : null)
      : (projZone || null),
    proj_no_prefix: !!window._projNoPrefix,
    output_mode: outputMode,
    filename_field: filenameField,
    txt_encoding: $("txtEncoding")?.value || "utf8",
    // 地块级筛选（属性表求值）：预览/导出共用同一 uid 口径；语句有误时为 null（导出前另有拦截）
    plot_filter: (window.TV && TV.getFilterUids ? TV.getFilterUids().uids : null),
    // 界址点列布局：null = 标准4列；界面切换部备案/自定义后所有预览和导出共用
    point_layout: getPointLayout(),
    omit_fields: $("fldOmit")?.checked || false,
    omit_coord_section: $("secOmit")?.checked || false,
  };
}

// ═══ Tab switch ═══
const sw = function (t) {
  document.querySelectorAll(".tab").forEach((e) => e.classList.remove("on"));
  const tab = document.querySelector(`[data-t="${t}"]`);
  if (tab) tab.classList.add("on");
  document.querySelector(".app").setAttribute("data-mode", t);
  if (t === "s" && window.MV) MV.invalidate();
};

// 右栏三页签：TXT 预览 / 属性表 / 地图（仅面→TXT 模式）
window.swPvTab = function (name) {
  const ids = { pv: "ptabPv", tbl: "ptabTbl", map: "ptabMap" };
  document.querySelectorAll(".ptab").forEach((b) => b.classList.toggle("on", b.id === ids[name]));
  $("panePv")?.classList.toggle("on", name === "pv");
  $("paneTbl")?.classList.toggle("on", name === "tbl");
  $("paneMap")?.classList.toggle("on", name === "map");
  if (name === "map") MV.ensureInit();
};

const tg = function (h) {
  const a = h.querySelector(".arr");
  const b = h.nextElementSibling;
  if (a) a.classList.toggle("o");
  if (b) b.classList.toggle("o");
};

// ═══ Header tabs ═══
const switchHdrTab = function (t) {
  document.querySelectorAll(".hdr-tab").forEach((e) => e.classList.toggle("on", e.dataset.tab === t));
  $("hdrAttr")?.classList.toggle("on", t === "attr");
  $("hdrProj")?.classList.toggle("on", t === "proj");
};

// ═══ 属性描述动态行（紧凑行式 + 拖拽排序 + 键名驱动下拉） ═══
function escAttr(s) {
  return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// WebView2 的 confirm/prompt 均静默失败（不弹框返回 falsy）——Tauri 环境统一走 plugin-dialog 原生弹窗，浏览器开发回退 confirm
async function uiConfirm(msg) {
  if (window.__TAURI_INTERNALS__) {
    try { return await dialogAsk(msg, { title: "确认" }); }
    catch (e) { console.warn("ask:", e); toast("确认框失败: " + (e && e.message ? e.message : e), "err"); return false; }
  }
  return window.confirm(msg);
}

// ─── 两段式确认按钮（GitHub 删除模式）：首次点击变红提示，再点执行，点按钮外任意处取消 ───
// WebView2 下所有确认弹窗（prompt/confirm/plugin-dialog ask）均不可靠，破坏性操作一律走此纯 DOM 方案。
// 不设超时——用户犹豫期间红字保持可见（3s 自动复原曾让用户以为「点了没反应」）
function armVisual(btn, label) {
  if (!btn || btn.dataset.arm === "1") return;
  btn.dataset.arm = "1";
  btn.dataset.label = btn.textContent;
  btn.textContent = label;
  btn.classList.add("arm");
}
function disarmButton(btn) {
  if (!btn) return;
  if (btn.dataset.label !== undefined) btn.textContent = btn.dataset.label;
  delete btn.dataset.label;
  delete btn.dataset.arm;
  btn.classList.remove("arm");
}
// 点任何确认态按钮以外的地方 = 取消确认（全局一次绑定）
document.addEventListener("mousedown", (e) => {
  document.querySelectorAll("button.arm").forEach((b) => {
    if (!e.target.closest("button") || e.target.closest("button") !== b) disarmButton(b);
  });
}, true);
function armButton(btn, confirmLabel, action) {
  if (!btn) return;
  if (btn.dataset.arm === "1") { disarmButton(btn); action(); return; }
  armVisual(btn, confirmLabel);
}

// 键名 → 固定候选值。这些键的值框渲染为 <select>（限选），其余键为自由 <input>
const ATTR_SELECT_OPTIONS = {
  "几度分带": ["3", "6"],
};

/// 精度字符串 → slider 指数: "0.001"→3, "1"→0, "0.00000001"→8
function precisionToExponent(s) {
  const v = parseFloat(s);
  if (isNaN(v) || v <= 0 || v > 1) return 3;
  const exp = Math.round(-Math.log10(v));
  return Math.max(0, Math.min(8, exp));
}
/// slider 指数 → 精度十进制字符串: 3→"0.001", 0→"1"
function exponentToPrecision(exp) {
  // 不用 parseFloat，避免 1e-8 科学记数；toFixed 直接给 "0.00000001"
  if (exp <= 0) return "1";
  return Math.pow(10, -exp).toFixed(exp);
}

// 「不输出 [地块坐标] 段标题」的后果提示：会让本工具自身无法再解析该 TXT，勾选时才出现
function syncSecOmitHint() {
  const ck = $("secOmit");
  const hint = $("secOmitHint");
  if (hint) hint.hidden = !(ck && ck.checked);
}

function renderAttrRows(attrs) {
  const box = $("attrRows");
  if (!box) return;
  const tag = $("hdrTag");
  if (tag) tag.textContent = attrs.length + " 行";
  box.innerHTML = "";
  attrs.forEach((row, i) => {
    const div = document.createElement("div");
    div.className = "attr-row";
    div.dataset.i = String(i);
    // 值控件：精度行 → range 滑块；键名命中候选表 → select；否则 input
    const opts = ATTR_SELECT_OPTIONS[row.k];
    let valueCtrl;
    if (row.k === '精度') {
      const exp = precisionToExponent(row.v);
      valueCtrl = `<span class="prec-wrap">`
        + `<input type="range" class="prec-slider av" data-i="${i}" data-f="v" min="0" max="8" value="${exp}" step="1">`
        + `<span class="prec-val">${exponentToPrecision(exp)}</span>`
        + `</span>`;
    } else if (opts) {
      const inOpts = opts.includes(row.v);
      const std = opts.map((o) => `<option value="${o}"${o === row.v ? " selected" : ""}>${o}</option>`).join("");
      const extra = inOpts ? "" : `<option value="${escAttr(row.v)}" selected>${escAttr(row.v)}</option>`;
      valueCtrl = `<select class="av" data-i="${i}" data-f="v">${std}${extra}</select>`;
    } else {
      valueCtrl = `<input class="av" data-i="${i}" data-f="v" value="${escAttr(row.v)}" placeholder="值">`;
    }
    // v4.6：默认种子行同样可删（删除后可用「恢复默认」找回）
    const btnHtml = `<button class="abtn del" data-act="del" data-i="${i}" title="删除此行" aria-label="删除此行">${ICON_X}</button>`;
    div.innerHTML =
      `${GRIP_HTML}` +
      `<input class="ak" data-i="${i}" data-f="k" value="${escAttr(row.k)}" placeholder="键名">` +
      `<span class="aeq">=</span>` +
      valueCtrl +
      btnHtml;
    box.appendChild(div);
  });
}

function collectAttrRows() {
  const box = $("attrRows");
  if (!box) return DEFAULT_ATTRS.map((r) => ({ ...r }));
  const rows = [];
  box.querySelectorAll(".attr-row").forEach((div) => {
    const k = div.querySelector(".ak")?.value ?? "";
    let v;
    const slider = div.querySelector(".prec-slider");
    if (slider) {
      v = String(exponentToPrecision(parseInt(slider.value, 10)));
    } else {
      v = div.querySelector(".av")?.value ?? "";
    }
    rows.push({ k, v });
  });
  return rows;
}

function bindAttrRowEvents() {
  const box = $("attrRows");
  if (!box) return;
  // 删除
  box.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act='del']");
    if (btn) deleteRowByIndex(btn, collectAttrRows, renderAttrRows);
  });
  // 输入实时更新预览 + headerManual 标记（input 和 select 都走 input 事件）
  box.addEventListener("input", (e) => {
    const slider = e.target.closest(".prec-slider");
    if (slider) {
      const val = exponentToPrecision(parseInt(slider.value, 10));
      const disp = slider.parentNode.querySelector(".prec-val");
      if (disp) disp.textContent = val;
    }
    const ctrl = e.target.closest(".ak, .av");
    if (ctrl) {
      const row = ctrl.closest(".attr-row");
      const k = row?.querySelector(".ak")?.value?.trim();
      if (k) headerManual[k] = true;
    }
    updatePreview();
    updateProjButton();
  });
  // 键名失焦：若值控件类型需要切换（input↔select）才重渲染，避免无谓重建
  box.addEventListener("change", (e) => {
    const ak = e.target.closest("input.ak");
    if (!ak) return;
    const row = ak.closest(".attr-row");
    if (!row) return;
    const i = parseInt(row.dataset.i || "0", 10);
    const rows = collectAttrRows();
    const needSelect = !!ATTR_SELECT_OPTIONS[(rows[i]?.k || "").trim()];
    const isSelectNow = !!row.querySelector("select.av");
    if (needSelect !== isSelectNow) {
      renderAttrRows(rows);
      updatePreview();
    }
  });
  bindGripMouseReorder(box, ".attr-row", collectAttrRows, renderAttrRows);
}

const prefillProject = function () {
  const hpi = $("hpi");
  if (!hpi) return;
  hpi.value = `项目名称=
项目所在县区代码=
项目所在市县名称=
项目类别=
项目投资额=
开发用途=
总用地面积=
占用基本农田面积=
农用地面积=
耕地面积=
园地面积=
林地面积=
养殖水面面积=
其他农用地面积=
带K地类面积=
建设用地面积=
未利用地面积=
围填海面积=
是否增减挂钩项目=否
是否属于增减挂钩中发展改革小城镇试点项目=否
是否属于建设用地指标调整项目=否
备注=`;
  updatePreview();
};

const resetDefaults = function () {
  renderAttrRows(DEFAULT_ATTRS.map((r) => ({ ...r })));
  if ($("hpi")) $("hpi").value = "";
  updatePreview();
  // 立即落盘「已恢复默认」的结果，避免下次加载时旧自定义值再次复活
  clearTimeout(autoSaveTimer);
  flushAutoSave();
  toast("已恢复默认", "ok");
};


const selectOutputDir = async function () {
  const dir = await tauriInvoke("pick_output_dir");
  if (dir) { const inp = $("out_dir"); if (inp) inp.value = dir; }
};

const selectOutputDirS = async function () {
  const dir = await tauriInvoke("pick_output_dir");
  if (dir) { const inp = $("out_dir_s"); if (inp) inp.value = dir; }
};

function getTxtOptions() {
  return { output_mode: document.querySelector('input[name="t_output_mode"]:checked')?.value || "one_to_one",
    filename_field: $("t_filename_field")?.value || "", keep_lujin: !!$("t_keep_lujin")?.checked,
    keep_mingc: !!$("t_keep_mingc")?.checked };
}

function getSavedOptions() {
  return { ...getOptions(), og: !!$("og")?.checked, proj_zone: projMode === "keep" ? null : projZone };
}

function restoreOutputMode(group, mode, rowId) {
  document.querySelectorAll(`input[name="${group}"]`).forEach((radio) => {
    radio.checked = radio.value === mode;
    radio.closest(".seg")?.classList.toggle("on", radio.checked);
    if (radio.checked && radio.disabled) { radio.disabled = false; radio.closest(".seg").hidden = false; }
  });
  $(rowId).style.display = mode === "split_by_plot" ? "block" : "none";
  syncTOutBadge();
}

function syncTOutBadge() {
  const b = $("tOutBadge");
  if (!b) return;
  const m = document.querySelector('input[name="t_output_mode"]:checked')?.value || "one_to_one";
  b.textContent = m === "split_by_plot" ? "按地块拆分" : m === "merge_all" ? "全部合并" : "一对一";
}

function portableSnapshot() {
  const c = getConfig();
  return makePortableConfig({ name: $("cn").textContent || "自定义", direction: document.querySelector(".app").dataset.mode,
    header: c.h, fields: c.f, options: getSavedOptions(), txtOptions: getTxtOptions(), projectionForm: window._projFormValue || "" });
}

async function currentPortableText() {
  const config = await tauriInvoke("validate_config", { text: JSON.stringify(portableSnapshot()) });
  return JSON.stringify(config, null, 2);
}

function openConfigExchange() {
  $("configExchangeError").textContent = "";
  $("configExchangeText").value = JSON.stringify(portableSnapshot(), null, 2);
  $("configExchange").showModal();
}

async function exchangeAction(action) {
  $("configExchangeError").textContent = "";
  try { await action(); }
  catch (e) { $("configExchangeError").textContent = String(e?.message || e); }
}

function installPortableConfig(config) {
  const preset = portableToPreset(config, Object.values(cfgs).map((c) => c.n), "u" + crypto.randomUUID());
  // 完整校验成功后才写入；存储失败也不改变正在编辑的界面。
  const next = { ...cfgs, [preset.id]: preset };
  localStorage.setItem("tg_dark", JSON.stringify(next));
  cfgs[preset.id] = preset;
  clearTimeout(autoSaveTimer);
  renderChips(); ld(preset.id);
  $("configExchange").close();
  toast("已导入「" + preset.n + "」", "ok");
}

// ═══ Presets ═══
function renderChips() {
  const ch = $("ch");
  if (!ch) return;
  ch.innerHTML = Object.values(cfgs).map((c) => `<button type="button" class="chip${c.id === cur ? " on" : ""}" data-chip="${c.id}">${escAttr(c.n)}</button>`).join("");
}

const ld = function (id) {
  if (!id) return;
  const c = cfgs[id] || PP.find((p) => p.id === id);
  if (!c) return;
  cur = id;
  if (c.h) {
    const hn = normalizeH(c.h);
    renderAttrRows(hn.attrs);
    if ($("hpi")) $("hpi").value = hn.project_info;
    if ($("hdrOmit")) $("hdrOmit").checked = !!hn.omit;
  }
  if (c.p) {
    $("txtEncoding").value = c.p.txt_encoding || "utf8";
    if ($("ox")) $("ox").checked = !!c.p.ox;
    if ($("oj")) $("oj").checked = !!c.p.oj;
    if ($("on")) $("on").checked = !!c.p.on;
    if ($("oo")) $("oo").checked = !!c.p.oo;
    if ($("oc")) {
      $("oc").value = c.p.oc ? "1" : "0";
      $("oc").disabled = !$("oo").checked;
    }
    if ($("og")) $("og").checked = !!c.p.og;
    if ($("oz")) $("oz").value = String(c.p.zone_type ?? c.p.oz ?? 3);
    if ($("oz") && $("og")) $("oz").disabled = !$("og").checked || $("og").disabled;
    refreshOgWarn();
    if ($("om")) $("om").checked = !!c.p.om;
    applyPointLayoutConfig(c.p.point_layout || null);
    projMode = c.p.proj_mode || "keep";
    projZone = c.p.proj_zone ?? null;
    window._projNoPrefix = !!c.p.proj_no_prefix;
    window._projFormValue = c.projection_form || "";
    restoreOutputMode("output_mode", c.p.output_mode || "one_to_one", "filenameFieldRow");
    if ($("filename_field")) setSelectValue($("filename_field"), c.p.filename_field || "");
    updateProjButton();
  }
  if (c.f) {
    // 6 槽位按元素 ID 恢复（f 键名为 DOM id：fn/fi/fa/fu/fm/fd）
    const fieldKeys = { fn: "name", fi: "id", fa: "area", fu: "use_field", fm: "tfh", fd: "dlbm" };
    Object.entries(fieldKeys).forEach(([id, key]) => {
      const value = c.f[id] ?? c.f[key];
      if (typeof value === "string") setSelectValue($(id), value);
    });
    if ($("fldOmit")) $("fldOmit").checked = !!c.f.omit_fields;
    if ($("secOmit")) { $("secOmit").checked = !!c.f.omit_coord_section; syncSecOmitHint(); }
    $("areaDecimals").value = String(areaDecimals($("fa").value, c.f.area_decimals));
    syncSimpleAreaControls();
    // 高级模式配置恢复（旧配置无 adv → 关闭态）
    applyAdvConfig(c.f.adv || null);
  }
  const t = c.t || { output_mode: "one_to_one", filename_field: "", keep_lujin: false, keep_mingc: false };
  restoreOutputMode("t_output_mode", t.output_mode, "t_filenameFieldRow");
  $("t_filename_field").value = t.filename_field || "";
  $("t_keep_lujin").checked = !!t.keep_lujin;
  $("t_keep_mingc").checked = !!t.keep_mingc;
  if (c.direction) sw(c.direction);
  const cn = $("cn");
  if (cn) cn.textContent = c.n || "自定义";
  document.querySelectorAll("#ch .chip").forEach((e) => e.classList.remove("on"));
  const cp = document.querySelector(`.chip[data-chip="${id}"]`);
  if (cp) cp.classList.add("on");
  localStorage.setItem("tg_last", id);
  updatePreview();
};

const saveOnly = function () {
  const cn = $("cn");
  if (!cn) return;
  const newName = (cn.textContent || "").trim();
  if (!newName) { toast("请输入配置名称", "err"); return; }
  let dupId = null;
  for (const [, v] of Object.entries(cfgs)) {
    if (v.n === newName) {
      if (v.id === cur) { dupId = cur; break; }
      toast("配置名「" + newName + "」已存在", "err"); return;
    }
  }
  const c = getConfig();
  const cfgObj = { id: dupId || "u" + Date.now(), n: newName, h: c.h, p: getSavedOptions(), f: c.f, t: getTxtOptions(), direction: document.querySelector(".app").dataset.mode, projection_form: window._projFormValue || "" };
  cfgs[cfgObj.id] = cfgObj;
  localStorage.setItem("tg_dark", JSON.stringify(cfgs));
  cur = cfgObj.id;
  cn.textContent = cfgObj.n;
  renderChips();
  toast("已保存 「" + cfgObj.n + "」", "ok");
};

const doDelCfg = () => {
  delete cfgs[cur];
  localStorage.setItem("tg_dark", JSON.stringify(cfgs));
  cur = "usr";
  ld("usr");
  renderChips();
  toast("已删除", "ok");
};

// ═══ Open GitHub ═══
const openGitHub = async function () {
  try {
    await shellOpen("https://github.com/edcfoshan/polygon-txt");
  } catch (e) { console.error("openGitHub:", e); }
};

// ═══ 自动更新（Tauri Updater） ═══
// 标题栏常驻三态按钮：idle(刷新图标) / available(绿箭头脉冲) / skipped(灰箭头) / loading(旋转)
// 流程：启动检查(24h节流) → 检测到新版亮箭头+自动弹窗 → 立即更新/稍后/跳过 → 失败兜底百度云
const BAIDU_PAN_URL = "https://pan.baidu.com/s/1xyW3-hyZrFDDG9ijYOf46g?pwd=e8vy";

const LS_LAST_CHECK = "tg_update_lastCheck";
const LS_SKIPPED = "tg_update_skipped";
const LS_KNOWN = "tg_update_known";
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24h 节流

let pendingUpdate = null;
let isUpdating = false;

let APP_VERSION = ""; // 启动时由 initVersion() 填充（= tauri.conf.json 的 version）

// 启动时拉取 Tauri 版本并填充标题栏 brand-sub
async function initVersion() {
  try { APP_VERSION = await getVersion(); } catch { APP_VERSION = ""; }
  const el = document.querySelector(".brand-sub");
  if (el) el.textContent = "V" + APP_VERSION;
}

// 当前应用版本（缓存），用于和远端比对
function currentAppVersion() {
  return APP_VERSION || "0.0.0";
}

// 语义化版本比较：a > b 返回 1，相等 0，小于 -1
function compareVersion(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

// 设置标题栏按钮状态
function setUpdateBtnState(state) {
  const btn = $("btnUpdate");
  if (!btn) return;
  btn.classList.remove("idle", "available", "skipped", "loading");
  btn.classList.add(state);
  const titles = {
    idle: "检查更新",
    available: "发现新版本，点击查看",
    skipped: "已跳过此版本（点击重新查看）",
    loading: "正在检查更新…",
  };
  btn.title = titles[state] || "检查更新";
}

// 读取/写入 localStorage 辅助
function readKnown() {
  try { return JSON.parse(localStorage.getItem(LS_KNOWN) || "null"); } catch { return null; }
}
function writeKnown(version, body) {
  localStorage.setItem(LS_KNOWN, JSON.stringify({ version, body }));
}
function readSkipped() { return localStorage.getItem(LS_SKIPPED) || ""; }
function writeSkipped(v) { localStorage.setItem(LS_SKIPPED, v); }

// 根据"已知最新版本"恢复按钮态（不触发网络）
function applyKnownState() {
  const known = readKnown();
  if (!known || !known.version) { setUpdateBtnState("idle"); return; }
  const cur = currentAppVersion();
  if (compareVersion(known.version, cur) !== 1) {
    setUpdateBtnState("idle");
    return;
  }
  const skipped = readSkipped();
  setUpdateBtnState(compareVersion(known.version, skipped) === 0 ? "skipped" : "available");
  return known;
}

// 检查更新。manual=true 表示用户手动触发（忽略节流、查完给反馈、有新版自动弹窗）
async function checkAppUpdate(manual = false) {
  // 启动模式 + 24h 内已查过：直接恢复态，不查网络、不弹窗
  if (!manual) {
    const last = parseInt(localStorage.getItem(LS_LAST_CHECK) || "0", 10);
    if (last && Date.now() - last < CHECK_INTERVAL_MS) {
      applyKnownState();
      return;
    }
  }
  setUpdateBtnState("loading");
  try {
    const upd = await checkForUpdater();
    localStorage.setItem(LS_LAST_CHECK, String(Date.now()));
    if (upd && upd.available) {
      pendingUpdate = upd;
      writeKnown(upd.version, upd.body || "");
      const isSkipped = compareVersion(upd.version, readSkipped()) === 0;
      setUpdateBtnState(isSkipped ? "skipped" : "available");
      // 启动时未跳过 → 自动弹窗；手动检查时无论是否跳过都弹（用户主动想知道）
      if (manual || !isSkipped) openUpdateModal();
    } else {
      pendingUpdate = null;
      setUpdateBtnState("idle");
      if (manual) toast("已是最新版本", "ok");
    }
  } catch (e) {
    console.warn("checkAppUpdate:", e);
    // 检查失败：恢复到已知态（若有），避免一直 loading
    applyKnownState();
    if (manual) toast("检查更新失败，请稍后重试", "err");
  }
}

// ═══ 更新说明渲染（按版本分组，cc-switch 式结构）═══
// 比当前版本新的版本：展开并逐条列出；已装过的版本：<details> 折叠，点开可看。
// 数据来自 latest.json 的 releases（gen-latest-json.js 从 CHANGELOG 抽取）。
const KIND_CLASS = { 新增: 'k-add', 修复: 'k-fix', 优化: 'k-opt', 提示: 'k-etc' };
const MAX_UPDATE_VERSIONS = 15;
const UPDATE_MANIFEST_URLS = [
  "https://cdn.jsdelivr.net/gh/edcfoshan/polygon-txt@master/latest.json",
  "https://github.com/edcfoshan/polygon-txt/releases/latest/download/latest.json",
];
let updateManifestCache = null;

// updater 未把 releases 带进 rawJson 时，直接读同一份最新清单补齐历史。
const fetchUpdateManifest = async function () {
  if (updateManifestCache) return updateManifestCache;
  for (const url of UPDATE_MANIFEST_URLS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await fetch(`${url}${url.includes("?") ? "&" : "?"}t=${Date.now()}`, { cache: "no-store", signal: ctrl.signal });
      if (!res.ok) continue;
      const data = await res.json();
      if (data && Array.isArray(data.releases) && data.releases.length) {
        updateManifestCache = data;
        return data;
      }
    } catch (e) {
      console.warn("update manifest fetch:", url, e);
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
};

const renderReleases = function (releases, currentVer, latestVer) {
  const box = $("updateReleases");
  if (!box) return;
  box.textContent = "";
  if (!Array.isArray(releases) || !releases.length) return;   // :empty 会隐藏整块

  // 按版本归组，保持 CHANGELOG 顺序（新 → 旧）
  const order = [];
  const byVer = new Map();
  for (const seg of releases) {
    if (!seg || !seg.version || !Array.isArray(seg.items) || !seg.items.length) continue;
    if (!byVer.has(seg.version)) { byVer.set(seg.version, { version: seg.version, date: seg.date || "", segs: [] }); order.push(seg.version); }
    byVer.get(seg.version).segs.push(seg);
  }

  const cur = currentVer || "0.0.0";
  const latest = latestVer || cur;
  for (const ver of order.slice(0, MAX_UPDATE_VERSIONS)) {
    const g = byVer.get(ver);
    let count = 0;
    for (const s of g.segs) count += s.items.length;
    const isNew = compareVersion(ver, cur) === 1;              // 比当前运行版本新 → 展开
    const el = document.createElement(isNew ? "div" : "details");
    el.className = isNew ? "upd-rel" : "upd-fold";

    const head = document.createElement(isNew ? "div" : "summary");
    head.className = "upd-rel-head";
    const vEl = document.createElement("span");
    vEl.className = "upd-rel-ver";
    vEl.textContent = "v" + ver;
    head.appendChild(vEl);
    if (g.date) {
      const dEl = document.createElement("span");
      dEl.className = "upd-rel-date";
      dEl.textContent = g.date;
      head.appendChild(dEl);
    }
    if (!isNew) {
      const bEl = document.createElement("span");
      bEl.className = "upd-rel-badge";
      bEl.textContent = count + " 条 · 点开查看";
      head.appendChild(bEl);
    }
    el.appendChild(head);

    const body = document.createElement("div");
    body.className = "upd-rel-body";
    for (const seg of g.segs) {
      for (const item of seg.items) {
        const row = document.createElement("div");
        row.className = "upd-row";
        const chip = document.createElement("span");
        chip.className = "upd-chip " + (KIND_CLASS[seg.kind] || "k-etc");
        chip.textContent = seg.kind;
        const tx = document.createElement("span");
        tx.className = "upd-row-tx";
        tx.textContent = item;
        row.appendChild(chip);
        row.appendChild(tx);
        body.appendChild(row);
      }
    }
    el.appendChild(body);

    // 新版展开时顺便标注，让用户一眼看到这次会升到哪
    if (isNew && ver === latest) {
      const b = document.createElement("span");
      b.className = "upd-rel-badge";
      b.textContent = "本次更新";
      head.appendChild(b);
    }
    box.appendChild(el);
  }
};

// 打开更新模态框：填充版本号 / 更新说明 / 重置进度条 / 跳过按钮显隐
const openUpdateModal = async function () {
  // 没有 pendingUpdate 时，从 localStorage 恢复一份给弹窗展示（用于"已跳过态"重新打开）
  if (!pendingUpdate) {
    const known = readKnown();
    if (known) pendingUpdate = { version: known.version, body: known.body, __restored: true };
  }
  if (!pendingUpdate) { checkAppUpdate(true); return; }
  const m = $("updateModal");
  if (!m) return;
  const vEl = $("updateVersion");
  if (vEl) vEl.textContent = pendingUpdate.version || "";
  const nEl = $("updateNotes");
  // 优先用 updater 返回的 releases；缺失时直接读更新清单补齐历史版本。
  let rel = pendingUpdate.rawJson?.releases;
  if (!Array.isArray(rel) || !rel.length) {
    const box = $("updateReleases");
    if (box) box.textContent = "正在加载更新记录…";
    const manifest = await fetchUpdateManifest();
    if (manifest) {
      pendingUpdate.rawJson = { ...(pendingUpdate.rawJson || {}), ...manifest };
      rel = manifest.releases;
    }
  }
  renderReleases(rel, currentAppVersion(), pendingUpdate.version);
  const hasReleases = Array.isArray(rel) && rel.length > 0;
  if (nEl) {
    if (hasReleases) {
      nEl.innerHTML = "";
      nEl.style.display = "none";
    } else {
      nEl.style.display = "";
      nEl.innerHTML = renderMarkdown(pendingUpdate.body || "*（暂无更新说明）*");
    }
  }
  const prog = $("updateProgress");
  if (prog) { prog.value = 0; prog.parentElement.style.display = "none"; }
  // 勾选项：记忆态（快捷方式修复默认勾、留包默认不勾）
  const fixCk = $("updFixLnk");
  if (fixCk) fixCk.checked = localStorage.getItem("tg_upd_fixlnk") !== "0";
  const keepCk = $("updKeepSave");
  if (keepCk) keepCk.checked = localStorage.getItem("tg_upd_keepsave") === "1";
  const doBtn = $("btnDoUpdate");
  if (doBtn) { doBtn.disabled = false; doBtn.textContent = "立即更新"; }
  // 已跳过态打开时（restored），隐藏"跳过此版本"按钮，置灰态不重复跳过
  const skipBtn = $("btnSkipUpdate");
  if (skipBtn) skipBtn.hidden = !!pendingUpdate.__restored;
  m.classList.add("on");
};

const closeUpdateModal = function (e) {
  if (e && e.target !== $("updateModal")) return;
  if (isUpdating) return; // 下载安装中禁止关闭
  const m = $("updateModal");
  if (m) m.classList.remove("on");
};

// 跳过当前版本：写入 localStorage，按钮转灰态，关弹窗
const skipCurrentVersion = function () {
  if (!pendingUpdate?.version) return;
  writeSkipped(pendingUpdate.version);
  setUpdateBtnState("skipped");
  closeUpdateModal();
  toast("已跳过 " + pendingUpdate.version + "，下次有更新还会提醒", "ok");
};

// 下载并安装：监听进度 → 更新进度条 → 重启进新装目录。失败兜底百度云。
// Windows 统一自管下载/验签，并把快捷方式选项交给安装器；不留包时使用临时目录。
const doUpdate = async function () {
  // restored 态（从 localStorage 恢复的）没有真实 update 对象，需重新检查拿真实句柄
  if (pendingUpdate?.__restored) {
    setUpdateBtnState("loading");
    try {
      pendingUpdate = await checkForUpdater();
    } catch (e) {
      toast("检查失败，请稍后重试", "err");
      setUpdateBtnState("available");
      return;
    }
  }
  if (!pendingUpdate || isUpdating) return;
  isUpdating = true;
  const doBtn = $("btnDoUpdate");
  const prog = $("updateProgress");
  const pct = $("updatePct");
  const fixLnk = $("updFixLnk") ? $("updFixLnk").checked : true;
  const keepSave = $("updKeepSave") ? $("updKeepSave").checked : false;
  try {
    if (doBtn) { doBtn.disabled = true; doBtn.textContent = "下载中…"; }
    if (prog) { prog.parentElement.style.display = "block"; prog.value = 0; }
    if (pct) pct.textContent = "0%";
    let downloaded = 0, total = 0;
    const onProg = (event) => {
      if (event.event === "Started" && event.data.contentLength) {
        total = event.data.contentLength;
      } else if (event.event === "Progress") {
        downloaded += event.data.chunkLength;
        if (prog && total > 0) prog.value = downloaded / total;
        if (pct && total > 0) pct.textContent = Math.round((downloaded / total) * 100) + "%";
      }
    };
    if (keepSave || navigator.userAgent.includes("Windows")) {
      // Windows 插件安装时会直接退出，安装后的前端修复无法执行，选项须传给安装器。
      const plat = pendingUpdate.rawJson?.platforms?.["windows-x86_64"];
      if (!plat?.url || !plat?.signature) throw new Error("latest.json 缺少下载地址或签名");
      const un = await listen("upd-dl-progress", (ev) => onProg(ev.payload));
      try {
        try {
          await tauriInvoke("download_and_run_setup", { url: plat.url, signature: plat.signature, version: pendingUpdate.version, keepSave, createShortcuts: fixLnk });
        } catch (err) {
          // Gitee 通道失败（网络/限流/附件缺失）→ 回退 GitHub 直链；两条都失败才走外层百度云兜底。
          if (!plat.github_url || plat.github_url === plat.url) throw err;
          console.warn("Gitee 下载失败，回退 GitHub：", err);
          downloaded = 0; total = 0;
          if (prog) prog.value = 0;
          if (pct) pct.textContent = "0%";
          await tauriInvoke("download_and_run_setup", { url: plat.github_url, signature: plat.signature, version: pendingUpdate.version, keepSave, createShortcuts: fixLnk });
        }
      } finally {
        un();
      }
      if (doBtn) doBtn.textContent = "安装已启动，即将退出…";
      // 安装包已带 /R 参数自行拉起新版，这里退出让安装器接管
      await exitApp();
    } else {
      // 主通道=latest.json 的 url（Gitee 附件）；Gitee 不可达/限流时改用 github_url 直链。
      try {
        await pendingUpdate.downloadAndInstall(onProg);
      } catch (err) {
        const plat = pendingUpdate.rawJson?.platforms?.["windows-x86_64"];
        if (!plat?.github_url || plat.github_url === plat.url || !plat.signature) throw err;
        console.warn("Gitee 通道失败，改用 GitHub 直链：", err);
        downloaded = 0; total = 0;
        if (prog) prog.value = 0;
        if (pct) pct.textContent = "0%";
        // GitHub 直链走“下载到桌面 + 验签 + 静默安装”，随后退出让安装器接管。
        const un = await listen("upd-dl-progress", (ev) => onProg(ev.payload));
        try {
          await tauriInvoke("download_and_run_setup", {
            url: plat.github_url,
            signature: plat.signature,
            version: pendingUpdate.version,
            keepSave,
            createShortcuts: fixLnk,
          });
        } finally {
          un();
        }
        if (doBtn) doBtn.textContent = "安装已启动，即将退出…";
        await exitApp();
        return;
      }
      if (doBtn) doBtn.textContent = "安装完成，即将重启…";
      // 重启进刚装好的目录：relaunch 会重启旧 exe——更新装进不同目录时（漂移修复场景）用户会看到旧版
      try {
        await tauriInvoke("restart_into_updated_app", { fixLinks: fixLnk });
      } catch (e) {
        console.warn("restart_into_updated_app:", e);
        await relaunch();
      }
    }
  } catch (e) {
    console.error("doUpdate:", e);
    isUpdating = false;
    if (doBtn) { doBtn.disabled = false; doBtn.textContent = "立即更新"; }
    if (prog) prog.parentElement.style.display = "none";
    // 兜底：引导跳转百度云手动下载（国内访问稳定）
    if (await uiConfirm("自动下载/安装失败，是否打开百度网盘手动下载？")) {
      shellOpen(BAIDU_PAN_URL);
    }
  }
};

// ═══ Modals ═══
const openAbout = function () { const m = $("aboutModal"); if (m) m.classList.add("on"); };
const closeAbout = function (e) { if (e && e.target !== $("aboutModal")) return; const m = $("aboutModal"); if (m) m.classList.remove("on"); };
const openSettings = function () { const m = $("settingsModal"); if (m) m.classList.add("on"); };
const closeSettings = function (e) { if (e && e.target !== $("settingsModal")) return; const m = $("settingsModal"); if (m) m.classList.remove("on"); };
document.addEventListener("keydown", function (e) {
  if (e.key === "Escape") { const am = $("aboutModal"); const gm = $("gdbSelectModal"); const um = $("updateModal"); const rm = $("settingsModal"); const pm = $("pointValueModal"); if (am) am.classList.remove("on"); if (gm) gm.classList.remove("on"); if (um && !isUpdating) um.classList.remove("on"); if (rm) rm.classList.remove("on"); if (pm) closePointValueEditor(); }
});

// ═══ 模态框焦点管理 ═══
// 各弹窗分散在多处用 classList.add("on") 打开（更新弹窗还会被后台自动打开），
// 因此用属性观察器统一接管：打开时移入首个可聚焦项并锁定 Tab，关闭时把焦点还给触发元素。
(function initModalFocusTrap() {
  const FOCUSABLE = 'button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],summary,[tabindex]:not([tabindex="-1"])';
  const visible = (el) => el.offsetParent !== null || el === document.activeElement;
  const items = (ov) => Array.from(ov.querySelectorAll(FOCUSABLE)).filter(visible);
  let lastFocus = null;

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    const open = document.querySelectorAll(".modal-overlay.on");
    const ov = open[open.length - 1];
    if (!ov) return;
    const list = items(ov);
    if (!list.length) return;
    const [first] = list;
    const last = list[list.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || !ov.contains(active))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (active === last || !ov.contains(active))) { e.preventDefault(); first.focus(); }
  }, true);

  const obs = new MutationObserver((records) => {
    for (const r of records) {
      const ov = r.target;
      if (!ov.classList || !ov.classList.contains("modal-overlay")) continue;
      const isOpen = ov.classList.contains("on");
      if (isOpen === ov._wasOpen) continue;
      ov._wasOpen = isOpen;
      if (isOpen) {
        lastFocus = document.activeElement;
        items(ov)[0]?.focus();
      } else {
        if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
        lastFocus = null;
      }
    }
  });
  document.querySelectorAll(".modal-overlay").forEach((ov) => {
    ov._wasOpen = ov.classList.contains("on");
    obs.observe(ov, { attributes: true, attributeFilter: ["class"] });
  });
})();

// ═══ Display ratio (s-mode three-column) ═══
const RATIO_PRESETS = [
  { id: "even",    label: "三栏等宽", c1: "100fr", c2: "100fr", c3: "100fr" },
  { id: "default", label: "默认",     c1: "100fr", c2: "100fr", c3: "130fr" },
  { id: "wide",    label: "宽预览",   c1: "100fr", c2: "100fr", c3: "180fr" },
  { id: "input",   label: "宽输入",   c1: "150fr", c2: "100fr", c3: "130fr" },
];
function applyRatio(preset) {
  document.documentElement.style.setProperty("--col1", preset.c1);
  document.documentElement.style.setProperty("--col2", preset.c2);
  document.documentElement.style.setProperty("--col3", preset.c3);
}
function getCurrentRatioId() {
  const saved = localStorage.getItem("tg_ratio");
  return saved && RATIO_PRESETS.some(p => p.id === saved) ? saved : "default";
}
function renderRatioChips() {
  const box = $("ratioChips");
  if (!box) return;
  const cur = getCurrentRatioId();
  box.innerHTML = "";
  for (const p of RATIO_PRESETS) {
    const c = document.createElement("button");
    c.type = "button";
    c.className = "chip" + (p.id === cur ? " on" : "");
    c.textContent = p.label;
    c.onclick = () => {
      localStorage.setItem("tg_ratio", p.id);
      applyRatio(p);
      renderRatioChips();
    };
    box.appendChild(c);
  }
}

// ═══ Init ═══
async function init() {
  initWindowState();
  await initThemeAndDisplay();   // 内含 await initVersion()（填充版本号，须在弹窗内容渲染前）
  initClickBindings();
  initUpdater();
  initInputBindings();
  initImportAndDrop();
  initRightPane();
}

// ═══ init 分段（按职责拆分；纯代码搬移，调用顺序与原 init 完全一致）═══

/// 窗口尺寸/位置记忆：恢复上次状态 + 同步快存 + 异步精修（含最大化过滤）
function initWindowState() {
  // ─── 窗口长宽+位置记忆（v3.0）：恢复上次状态；同步快存（防快速关闭丢失）+ 异步精修（含 x/y） ───
  try {
    const appWin = getCurrentWindow();
    // 恢复：尺寸必恢复；位置做屏幕内 clamp（防换小屏/拔显示器后窗口跑到屏幕外）
    const savedWin = JSON.parse(localStorage.getItem("tg_win") || "null");
    if (savedWin && savedWin.w >= 800 && savedWin.h >= 540) {
      appWin.setSize(new LogicalSize(savedWin.w, savedWin.h)).then(() => {
        if (Number.isFinite(savedWin.x) && Number.isFinite(savedWin.y)) {
          const sw = window.screen.availWidth || window.screen.width;
          const sh = window.screen.availHeight || window.screen.height;
          const x = Math.min(Math.max(savedWin.x, -savedWin.w + 200), sw - 200);
          const y = Math.min(Math.max(savedWin.y, 0), sh - 100);
          return appWin.setPosition(new LogicalPosition(x, y));
        }
      }).catch(() => {});
    }
    // 同步快存：仅尺寸（window.innerWidth 同步可读，防拖完立即关闭丢失）
    const quickSave = () => {
      try {
        const w = window.innerWidth, h = window.innerHeight;
        if (w >= 800 && h >= 540) {
          const old = JSON.parse(localStorage.getItem("tg_win") || "{}");
          localStorage.setItem("tg_win", JSON.stringify({ ...old, w, h }));
        }
      } catch (e) {}
    };
    // 异步精修：尺寸 + 位置 + 最大化过滤
    const fullSave = async () => {
      try {
        if (await appWin.isMaximized()) return;
        const [s, p, scale] = await Promise.all([appWin.innerSize(), appWin.outerPosition(), appWin.scaleFactor()]);
        const rec = {
          w: Math.round(s.width / scale), h: Math.round(s.height / scale),
          x: Math.round(p.x / scale), y: Math.round(p.y / scale),
        };
        if (rec.w >= 800 && rec.h >= 540) localStorage.setItem("tg_win", JSON.stringify(rec));
      } catch (e) {}
    };
    // 拖动窗口时 onResized 每帧触发，而 fullSave 要 3 个 IPC + localStorage 读写。
    // 尾部去抖：拖动过程中不落盘，停手 200ms 后存一次（关闭前的尺寸由 beforeunload→quickSave 兜底）
    let resizeSaveTimer = null;
    appWin.onResized(() => {
      clearTimeout(resizeSaveTimer);
      resizeSaveTimer = setTimeout(() => { quickSave(); fullSave(); }, 200);
    }).catch(() => {});
    appWin.onMoved(() => fullSave()).catch(() => {});
    window.addEventListener("beforeunload", quickSave);
  } catch (e) { /* 浏览器 dev 环境无窗口 API，跳过 */ }
}

/// 主题色系 / 显示比例 / 三区字号 / 配置预设恢复与 chip 渲染
async function initThemeAndDisplay() {
  const savedTheme = localStorage.getItem("tg_theme") || "light";
  // prototype: URL hash demo seeding (#demo=geodetic|projected-3|projected-6|unknown)
  const demoType = (location.hash.match(/demo=([\w-]+)/) || [])[1];
  if (demoType) {
    try {
      applyDemoSeed(demoType);
    } catch (e) {
      console.warn("demo seed failed:", e);
    }
  }
  theme = savedTheme;
  document.documentElement.setAttribute("data-t", theme);
  document.documentElement.setAttribute("data-c", themeColor); // v3.0 色系恢复
  syncThemeUI();

  // 应用保存的显示比例（s 模式三栏）
  const ratioId = getCurrentRatioId();
  const preset = RATIO_PRESETS.find(p => p.id === ratioId) || RATIO_PRESETS[1];
  applyRatio(preset);
  renderRatioChips();

  // 三区字号恢复 + 滑块事件（拖动即时生效，自动保存）
  const FS_SLIDERS = [["a", "fsA", "fsAv"], ["b", "fsB", "fsBv"], ["c", "fsC", "fsCv"]];
  FS_SLIDERS.forEach(([k, sid, vid]) => {
    applyFontScale(k);
    const sl = $(sid), vv = $(vid);
    if (!sl) return;
    sl.value = String(Math.round(readFontScale(k) * 100));
    if (vv) vv.textContent = sl.value + "%";
    sl.addEventListener("input", () => {
      setFontScale(k, parseInt(sl.value, 10));
      if (vv) vv.textContent = sl.value + "%";
    });
  });

  const s = localStorage.getItem("tg_dark");
  // 存档损坏不应导致启动失败：解析失败回退空对象，由下方 PP.forEach 重建内置预设
  try { cfgs = JSON.parse(s || "{}"); } catch { cfgs = {}; }
  PP.forEach((p) => {
    if (p.id === "usr") {
      // 恢复：localStorage 里的 usr 必须包含全部 DEFAULT_ATTRS 键，否则重建
      const u = cfgs[p.id];
      // v4.6：默认属性行可删，不能再要求 7 个键齐全；只校验结构完好
      const ok = u && typeof u === "object" && u.h && Array.isArray(u.h.attrs);
      if (!ok) cfgs[p.id] = p;
    } else if (!cfgs[p.id]) {
      cfgs[p.id] = p;
    }
  });
  renderChips();
  ld(localStorage.getItem("tg_last") || "usr");

  await initVersion(); // 填充 APP_VERSION + 标题栏 brand-sub（须在 about 渲染前）

}

/// 弹窗内容注入 + 全部点击绑定（原 init 中段 307 行）
function initClickBindings() {
  // ─── 注入弹窗内容（Markdown → HTML） ───
  const ab = $("aboutBody");
  if (ab) ab.innerHTML = renderMarkdown(aboutContent).replace(/\{\{version\}\}/g, APP_VERSION ? "V" + APP_VERSION : "")
    + `<div style="font-size:9px;color:var(--tx3);margin-top:10px;text-align:center">构建时间 ${typeof __BUILD_TS__ !== "undefined" ? __BUILD_TS__ : "dev"}</div>`;

  // ─── Bind click events (replaces inline onclick) ───
  const bind = (id, fn) => { const el = $(id); if (el) el.addEventListener("click", fn); };
  bind("btnGitHub", () => openGitHub());
  // 主题/色系/比例/字号统一收进设置面板（v3.1）
  const setModalEl = $("settingsModal");
  if (setModalEl) {
    setModalEl.querySelectorAll(".thopt").forEach((b) => b.addEventListener("click", () => pickTheme(b.dataset.t)));
    setModalEl.querySelectorAll(".copt").forEach((b) => b.addEventListener("click", () => pickColor(b.dataset.c)));
  }
  bind("btnAbout", () => openAbout());
  bind("btnSettings", () => openSettings());
  bind("btnConfigExchange", () => openConfigExchange());
  bind("btnConfigClose", () => $("configExchange").close());
  bind("btnConfigExport", () => exchangeAction(async () => {
    const text = await currentPortableText();
    if (await tauriInvoke("export_config_file", { text })) toast("配置文件已导出", "ok");
  }));
  bind("btnConfigImport", () => exchangeAction(async () => {
    const config = await tauriInvoke("import_config_file");
    if (config) installPortableConfig(config);
  }));
  bind("btnConfigPaste", () => exchangeAction(async () => {
    const config = await tauriInvoke("validate_config", { text: $("configExchangeText").value });
    installPortableConfig(config);
  }));
  bind("btnConfigCopy", () => exchangeAction(async () => {
    const text = await currentPortableText();
    $("configExchangeText").value = text;
    try { await navigator.clipboard.writeText(text); }
    catch {
      $("configExchangeText").focus(); $("configExchangeText").select();
      if (!document.execCommand("copy")) throw new Error("自动复制不可用，配置文本已选中，请按 Ctrl+C 复制");
    }
    toast("配置已复制", "ok");
  }));
  bind("btnSave", () => saveOnly());
  bind("btnDel", () => {
    if (cur === "usr") { toast("内置预设不可删除", "err"); return; }
    armButton($("btnDel"), "确认删除?", doDelCfg);
  });
  bind("btnWinMin", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    await runWindowCommand("minimize_window");
  });
  bind("btnWinMax", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    await runWindowCommand("toggle_maximize");
  });
  bind("btnWinClose", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    await runWindowCommand("close_window");
  });
  bind("dropZone", () => importShp());
  bind("dropGdb", () => importGdb());
  // 清空 = 丢弃全部已导入文件与筛选状态且不可撤销 → 复用两段式确认按钮
  bind("btnClearS", (e) => {
    if (!loadedFiles.length && !sourcePath) { toast("尚未导入文件", "err"); return; }
    armButton(e.currentTarget, "确认清空?", clearAllFiles);
  });
  bind("btnBrowseS", () => selectOutputDirS());

  // 分段开关高亮态：与选中 radio 同步（radio 隐藏在 label.seg 内，点 label 切换）
  function syncModeSeg(name) {
    document.querySelectorAll(`input[name="${name}"]`).forEach((r) => {
      r.closest(".seg")?.classList.toggle("on", r.checked);
    });
  }
  // 输出模式切换：控制文件名字段下拉框显示，并立即刷新预览
  const outputModeRadios = document.querySelectorAll('input[name="output_mode"]');
  outputModeRadios.forEach((r) => {
    r.addEventListener("change", () => {
      const row = $("filenameFieldRow");
      if (row) row.style.display = r.checked && r.value === "split_by_plot" ? "block" : "none";
      if (r.checked) { syncModeSeg("output_mode"); updatePreview(); }
    });
  });
  const ff = $("filename_field");
  if (ff) ff.addEventListener("change", () => { updatePreview(); });

  // 闭合点编号下拉：未勾「首末点重合」时置灰
  const oo = $("oo");
  const oc = $("oc");
  if (oo && oc) {
    const syncOcDisabled = () => { oc.disabled = !oo.checked; };
    syncOcDisabled();
    oo.addEventListener("change", syncOcDisabled);
    oc.addEventListener("change", () => { updatePreview(); });
  }

  // og 公里网：未勾时 oz 置灰；og/oz 变更刷新预览与软提示
  const og = $("og");
  const oz = $("oz");
  if (og && oz) {
    const syncOz = () => {
      oz.disabled = !og.checked;
      refreshOgWarn();
      updatePreview();
    };
    og.addEventListener("change", syncOz);
    oz.addEventListener("change", () => { updatePreview(); });
  }

  // 字段映射下拉框改选后刷新预览（fn/fi/fa/fu/fm/fd = 地块名/编号/面积/用途/图幅号/地类编码）
  ["fn", "fi", "fa", "fu", "fm", "fd"].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener("change", () => { if (id === "fa") syncSimpleAreaControls(); updatePreview(); });
  });

  // 字段映射高级模式：开关 / 补充耕地预设开关 / 添加 / 恢复默认 / 动态行事件
  const advModeEl = $("advMode");
  if (advModeEl) advModeEl.addEventListener("change", () => setAdvModeOn(advModeEl.checked));
  const fieldTabs = [...document.querySelectorAll(".field-mode-tab")];
  fieldTabs.forEach((tab, i) => {
    tab.addEventListener("click", () => setAdvModeOn(tab.dataset.fieldMode === "advanced"));
    tab.addEventListener("keydown", e => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const next = e.key === "Home" ? 0 : e.key === "End" ? 1 : 1 - i;
      setAdvModeOn(fieldTabs[next].dataset.fieldMode === "advanced");
      fieldTabs[next].focus();
    });
  });
  // 预设下拉（v3.0 取代补充耕地 checkbox）：选预设即重填列表；「自定义」仅是状态不主动载入
  const bcgSelEl = $("bcgSel");
  if (bcgSelEl) {
    bcgSelEl.addEventListener("change", () => {
      const v = bcgSelEl.value;
      if (v === "std" || v === "bcg") {
        const preset = v === "bcg" ? BCG_ADV_ROWS : STD_ADV_ROWS;
        renderFieldRows(preset.map((r) => ({ ...r })));
        advPreset = v;
      } else if (v && v !== "custom") {
        // 用户方案（id 前缀 t）：选中即载入整套字段清单
        const t = readAdvTpls().find((x) => x.id === v);
        if (t) {
          renderFieldRows(t.rows.map((r) => ({ name: r.name || "", source: r.source || "", area_decimals: areaDecimals(r.source, r.area_decimals) })));
          advPreset = v;
        }
      }
      // 显式选中即锁定显示：syncAdvPresetState 的 std→bcg→方案 判定会把「内容==预设」的方案覆盖成预设名
      renderBcgSel();
      updatePreview();
    });
  }
  // 方案命名输入框：回车提交（借 blur）、Esc 取消、失焦自动提交（点外部不再卡在编辑态导致「存为方案」按钮消失）
  const tplNameEl = $("tplNameInput");
  if (tplNameEl) {
    tplNameEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); tplNameEl.blur(); }
      else if (e.key === "Escape") { tplNameEl.dataset.cancel = "1"; tplNameEl.blur(); }
    });
    tplNameEl.addEventListener("input", () => {
      pendingOverwrite = ""; // 改名后覆盖意图失效
      disarmButton($("btnTplOk"));
    });
    tplNameEl.addEventListener("blur", () => {
      if (tplNameEl.style.display === "none") return;
      if (tplNameEl.dataset.cancel === "1") { delete tplNameEl.dataset.cancel; cancelAdvTplSave(); return; }
      const n = tplNameEl.value.trim();
      if (!n) { cancelAdvTplSave(); return; } // 空名失焦 = 放弃
      if (pendingOverwrite === n) { cancelAdvTplSave(); return; } // 重名待覆盖时失焦 = 放弃（防误覆盖）
      confirmAdvTplSave();
    });
  }
  // ✓/✕ 按钮阻止 mousedown 默认行为（防输入框 blur 先触发提交造成双保存），click 走 HTML onclick
  ["btnTplOk", "btnTplCancel"].forEach((id) => {
    const b = $(id);
    if (b) b.addEventListener("mousedown", (e) => e.preventDefault());
  });
  bind("btnAddField", () => {
    const rows = collectFieldRows();
    rows.push({ name: "", source: "" });
    renderFieldRows(rows);
    syncAdvPresetState();
    const box = $("fieldRows");
    if (box) box.scrollTop = box.scrollHeight;
    updatePreview();
  });
  bindFieldRowEvents();
  bindGripReorder($("fieldRows"), collectFieldRows, renderFieldRows);

  // TXT→面 输出模式切换：控制地块拆分文件名下拉框显示
  const tOutputModeRadios = document.querySelectorAll('input[name="t_output_mode"]');
  tOutputModeRadios.forEach((r) => {
    r.addEventListener("change", () => {
      const row = $("t_filenameFieldRow");
      if (row) row.style.display = r.checked && r.value === "split_by_plot" ? "block" : "none";
      if (r.checked) { syncModeSeg("t_output_mode"); syncTOutBadge(); }
    });
  });

  // 初始化：确保两个 filenameFieldRow 的显隐与当前选中模式一致
  // （防御 WebView2 对部分 inline style 的解析差异）
  function syncFilenameRows() {
    const sMode = document.querySelector('input[name="output_mode"]:checked')?.value;
    const tMode = document.querySelector('input[name="t_output_mode"]:checked')?.value;
    const sf = $("filenameFieldRow");
    if (sf) sf.style.display = sMode === "split_by_plot" ? "block" : "none";
    const tf = $("t_filenameFieldRow");
    if (tf) tf.style.display = tMode === "split_by_plot" ? "block" : "none";
  }
  syncMergeOutputOption();
  syncFilenameRows();
  syncModeSeg("output_mode");
  syncModeSeg("t_output_mode");
  syncTOutBadge();
  bind("dropZoneTxt", () => importTxt());
  bind("btnClearT", (e) => {
    if (!txtFiles.length) { toast("尚未导入文件", "err"); return; }
    armButton(e.currentTarget, "确认清空?", clearAllFilesTxt);
  });
  bind("out_btn", () => selectOutputDir());
  bind("hdrTabAttr", () => switchHdrTab("attr"));
  bind("hdrTabProj", () => switchHdrTab("proj"));
  bind("btnPrefill", () => prefillProject());
  bind("btnResetDefaults", () => resetDefaults());
  bind("btnResetProj", () => {
    resetProjMode();
    window._projNoPrefix = true;
    updateProjButton();
    updatePreview();
    clearTimeout(autoSaveTimer);
    flushAutoSave();
    toast("投影已恢复默认", "ok");
  });
  bind("btnResetFld", () => {
    ["fn", "fi", "fa", "fu", "fm", "fd"].forEach((k) => { const e = $(k); if (e) e.value = PP[0].f[k]; });
    $("areaDecimals").value = "4";
    syncSimpleAreaControls();
    applyAdvConfig(null);
    syncAdvPresetState();
    updatePreview();
    clearTimeout(autoSaveTimer);
    flushAutoSave();
    toast("字段映射已恢复默认", "ok");
  });
  bind("btnResetBb", () => {
    applyPointLayoutConfig(null);
    updatePreview();
    clearTimeout(autoSaveTimer);
    flushAutoSave();
    toast("界址点列已恢复默认", "ok");
  });
  bind("projSwitchToggle", () => { projMode === 'keep' ? openProjModal() : resetProjMode(); });
  bind("projSwitchLabel", () => openProjModal());
  const ppToggle = $('projPrefixToggle');
  if (ppToggle) ppToggle.addEventListener('change', toggleProjPrefix);
  bind("btnProjClose", () => closeProjModal());
  bind("btnProjCancel", () => closeProjModal());
  bind("btnProjApply", () => applyProjMode());
  // click outside proj modal closes it
  const projOverlay = projModal;
  bindModalBackdrop($("projModal"), closeProjModal);
  // esc closes proj modal
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && projOverlay && projOverlay.classList.contains("on")) closeProjModal(); });
  // initial gate state
  updateProjButton();
  bind("btnAddAttr", () => {
    const rows = collectAttrRows();
    rows.push({ k: "", v: "" });
    renderAttrRows(rows);
    const box = $("attrRows");
    if (box) box.scrollTop = box.scrollHeight;
    updatePreview();
  });
  // v4.6 输出开关：不输出表头 / 不输出字段内容（改动即刷新预览 + 落盘）
  ["hdrOmit", "fldOmit", "secOmit"].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener("change", () => {
      if (id === "secOmit") syncSecOmitHint();
      scheduleAutoSave();
      updatePreview();
    });
  });
  bindAttrRowEvents();
  bindGripReorder($("attrRows"), collectAttrRows, renderAttrRows);
  // 中栏页签：投影 / 表头 / 字段 / 界址点（默认激活「字段」，HTML 里 .on 控制）
  document.querySelectorAll(".mid-tab").forEach((b) => {
    b.addEventListener("click", () => {
      document.querySelectorAll(".mid-tab").forEach((x) => x.classList.toggle("on", x === b));
      document.querySelectorAll(".mid-pane").forEach((p) => p.classList.toggle("on", p.dataset.mp === b.dataset.mt));
    });
  });
  bind("btnRunStt", () => runShpToTxt());
  bind("btnAddPointColumn", () => {
    const rows = collectPointRows();
    const kind = $("bbNewKind")?.value || "field";
    rows.push({ kind, source: "", value: "", unit: "m", decimals: "3" });
    renderPointRows(rows);
    bbSyncTag();
    $("bbRows")?.scrollTo({ top: $("bbRows").scrollHeight });
    updatePreview();
  });
  const bbRows = $("bbRows");
  if (bbRows) {
    bbRows.addEventListener("click", (e) => {
      const seqBtn = e.target.closest("[data-seq-cont]");
      if (seqBtn) {
        const next = seqBtn.dataset.seqCont === "1";
        if (next !== seqContinuous) {
          seqContinuous = next;
          document.querySelectorAll("#bbRows .seq-seg-btn").forEach((btn) => {
            btn.classList.toggle("on", (btn.dataset.seqCont === "1") === seqContinuous);
          });
          updatePreview();
        }
        return;
      }
      const editBtn = e.target.closest("button[data-act='edit']");
      if (editBtn) {
        openPointValueEditor(parseInt(editBtn.dataset.i, 10));
        return;
      }
      const btn = e.target.closest("button[data-act='del']");
      if (btn) deleteRowByIndex(btn, collectPointRows, renderPointRows);
    });
    bbRows.addEventListener("change", (e) => {
      if (e.target.matches(".pk, .psource")) {
        renderPointRows(collectPointRows());
        updatePreview();
      }
      if (e.target.matches(".punit, .pprec")) {
        bbSyncTag();
        updatePreview();
      }
    });
    bindGripMouseReorder(bbRows, ".point-row", collectPointRows, renderPointRows);
    bindGripReorder(bbRows, collectPointRows, renderPointRows);
  }
  bind("btnPointValueStart", () => {
    const input = $("pointValueInput");
    const start = $("btnPointValueStart");
    if (input.readOnly) {
      input.readOnly = false;
      start.textContent = "完成修改";
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    } else {
      commitPointValueEditor();
    }
  });
  bind("btnPointValueCancel", () => closePointValueEditor());
  $("pointValueInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      commitPointValueEditor();
    }
  });
  bindModalBackdrop($("pointValueModal"), closePointValueEditor);
  renderPointRows(collectPointRows());
  bbSyncTag();
  bind("btnRunTts", () => runTxtToShp());
  bind("btnCloseAbout", () => closeAbout());
  bind("btnCloseSet", () => closeSettings());
  bind("btnFsReset", () => {
    ["a", "b", "c"].forEach((k) => setFontScale(k, 100));
    [["a", "fsA", "fsAv"], ["b", "fsB", "fsBv"], ["c", "fsC", "fsCv"]].forEach(([, sid, vid]) => {
      const sl = $(sid), vv = $(vid);
      if (sl) sl.value = "100";
      if (vv) vv.textContent = "100%";
    });
    toast("字号已恢复默认", "ok");
  });
  bind("btnUpdate", () => {
    // 手动点击必须重新联网检查；否则旧客户端会一直打开缓存里的 4.7.0 弹窗。
    const btn = $("btnUpdate");
    if (btn && !btn.classList.contains("loading")) {
      checkAppUpdate(true);
    }
  });
  bind("btnDoUpdate", () => doUpdate());
  bind("btnSkipUpdate", () => skipCurrentVersion());
  bind("btnCloseUpdate", () => closeUpdateModal());
  bind("btnCancelUpdate", () => closeUpdateModal());
  const updFixCk = $("updFixLnk");
  if (updFixCk) updFixCk.addEventListener("change", () => localStorage.setItem("tg_upd_fixlnk", updFixCk.checked ? "1" : "0"));
  const updKeepCk = $("updKeepSave");
  if (updKeepCk) updKeepCk.addEventListener("change", () => localStorage.setItem("tg_upd_keepsave", updKeepCk.checked ? "1" : "0"));
  const bdpan = $("bdpanLink");
  if (bdpan) bdpan.addEventListener("click", (e) => { e.preventDefault(); shellOpen(BAIDU_PAN_URL); });
  // 「查看完整更新内容」= 该版本的 GitHub Release 页（含下载表与全部条目）
  const relLink = $("relNotesLink");
  if (relLink) relLink.addEventListener("click", (e) => {
    e.preventDefault();
    const v = pendingUpdate?.version || currentAppVersion();
    shellOpen(`https://github.com/edcfoshan/polygon-txt/releases/tag/v${v}`);
  });
  bind("btnCancelGdbSelect", () => closeGdbSelectModal());
  bind("btnConfirmGdbSelect", () => confirmGdbSelect());

  // Tab bar switching
  document.querySelectorAll(".tab[data-t]").forEach((tab) => {
    tab.addEventListener("click", () => sw(tab.dataset.t));
  });

  // Modal overlay click-to-close
  bindModalBackdrop($("aboutModal"), closeAbout);
  bindModalBackdrop($("settingsModal"), closeSettings);
  bindModalBackdrop($("gdbSelectModal"), closeGdbSelectModal);
  bindModalBackdrop($("updateModal"), closeUpdateModal);

}

/// 启动时静默检查更新（失败不报错，仅在有新版本时显示绿色箭头）
function initUpdater() {
  // ─── 启动时静默检查更新（失败不报错，仅在有新版本时显示绿色箭头）───
  checkAppUpdate(false);
  // Prevent modal card click from closing
  document.querySelectorAll(".modal-card").forEach((card) => {
    card.addEventListener("click", (e) => e.stopPropagation());
  });

}

/// input/change 绑定 + 动态元素事件委派
function initInputBindings() {
  // ─── Bind input/change events (replaces inline oninput/onchange) ───
  // hc/hb/hj/hu/hz/ha/ht 已改为动态属性行，事件由 bindAttrRowEvents() 在 #attrRows 上委托
  const hpi = $("hpi");
  if (hpi) hpi.addEventListener("input", updatePreview);

  // All other inputs/selects trigger preview update
  document.querySelectorAll("input,select").forEach((el) => {
    // 属性表筛选工具条与地图工具条：各自模块内部管理事件（防勾选/击键误触发全量预览重取）
    if (el.closest("#paneTbl") || el.closest("#paneMap") || el.closest("#pointValueModal")) return;
    el.addEventListener("input", updatePreview);
    el.addEventListener("change", updatePreview);
  });

  // ─── Event delegation for dynamic elements ───
  // File list remove buttons
  const fl = $("fl");
  if (fl) fl.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-remove-file]");
    if (btn) removeFile(parseInt(btn.dataset.removeFile, 10));
  });
  // TXT file list remove buttons
  const flT = $("flT");
  if (flT) flT.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-remove-txt]");
    if (btn) removeTxtFile(parseInt(btn.dataset.removeTxt, 10));
  });
  // Config chips
  const ch = $("ch");
  if (ch) ch.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-chip]");
    if (chip) ld(chip.dataset.chip);
  });
}

/// 拖放导入区（SHP / TXT）
function initImportAndDrop() {
  // Drag & Drop — SHP / TXT（共用实现见 bindDropZone）
  bindDropZone("dropZone", ".shp", "pick_shp_files_from_paths", (result) => {
    if (result.skipped && result.skipped.length) {
      toast(`以下文件不是面状要素，已忽略：${result.skipped.join("、")}`, "err");
    }
    if (result.failed && result.failed.length) {
      toast("以下文件读取失败：" + result.failed.join("、"), "err");
    }
    if (result.files && result.files.length > 0) {
      loadedFiles = result.files; sourceType = null; sourcePath = null; gdbLayers = []; selectedLayers = []; renderFileList(); processImport();
    }
  });
  bindDropZone("dropZoneTxt", ".txt", "pick_txt_files_from_paths", (result) => {
    if (result.failed && result.failed.length) {
      toast("以下文件解析失败：" + result.failed.join("、"), "err");
    }
    if (result.files && result.files.length > 0) {
      txtFiles = result.files; renderTxtFileList(); renderTxtParseLog();
      if (result.files[0]?.crs_info) autoFillHeaderFromTxt(result.files[0].crs_info);
    }
  });
}

/// 右栏属性表 / 地图初始化 + 首帧预览
function initRightPane() {
  // ─── 右栏属性表/地图（v4.0）：结构化筛选条件（querybuilder）+ 状态持久化 ───
  TV.init();
  QB.init(() => {
    TV.applyFromBuilder(QB.getWhere());
    try { localStorage.setItem("tg_flt2", JSON.stringify(QB.getRows())); } catch (e) {}
    updatePreview();
  });
  try {
    const savedRows = JSON.parse(localStorage.getItem("tg_flt2") || "null");
    if (Array.isArray(savedRows)) QB.loadRows(savedRows);
  } catch (e) {}
  TV.reset();

  up();
}

init();
