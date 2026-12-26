// TXT 格式解析与生成模块
use crate::convert::AttrRow;
use crate::geometry::IndexedRing;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt::Write;
use std::path::Path;

/// 读取文本文件，按 BOM → UTF-8 → GBK 顺序探测编码解码。
///
/// 替代 `std::fs::read_to_string`（仅支持 UTF-8），兼容中国大陆常见的 GBK 编码 TXT。
/// GBK 解码器（encoding_rs）永不失败，最差情况返回含替换字符的字符串。
pub fn read_text_file<P: AsRef<Path>>(path: P) -> Result<String, String> {
    let path = path.as_ref();
    let bytes = std::fs::read(path).map_err(|e| format!("读取文件失败: {}", e))?;

    // 1. BOM 探测
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8(bytes[3..].to_vec())
            .map_err(|e| format!("UTF-8 BOM 解码失败: {}", e));
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        return Ok(encoding_rs::UTF_16LE.decode(&bytes[2..]).0.into_owned());
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        return Ok(encoding_rs::UTF_16BE.decode(&bytes[2..]).0.into_owned());
    }

    // 2. 严格 UTF-8
    if let Ok(s) = std::str::from_utf8(&bytes) {
        return Ok(s.to_string());
    }

    // 3. 回退 GBK
    let (cow, _, had_errors) = encoding_rs::GBK.decode(&bytes);
    if had_errors {
        eprintln!("警告：文件既非 UTF-8 也非完整 GBK: {}", path.display());
    }
    Ok(cow.into_owned())
}

/// 编码导出文本；GBK遇到无法表示的字符时明确失败，不产生替换字节。
pub fn encode_txt(text: &str, encoding: &str) -> Result<Vec<u8>, String> {
    match encoding {
        "" | "utf8" | "utf-8" => Ok(text.as_bytes().to_vec()),
        "gbk" => {
            let (bytes, _, errors) = encoding_rs::GBK.encode(text);
            if errors {
                let mut unsupported = Vec::new();
                for ch in text.chars() {
                    if !unsupported.contains(&ch) && encoding_rs::GBK.encode(&ch.to_string()).2 {
                        unsupported.push(ch);
                        if unsupported.len() == 8 { break; }
                    }
                }
                let details = unsupported.iter().map(|c| format!("「{}」(U+{:04X})", c, *c as u32)).collect::<Vec<_>>().join("、");
                return Err(format!("ANSI（GBK）无法编码字符：{}。请改用 UTF-8 后导出。", details));
            }
            Ok(bytes.into_owned())
        }
        _ => Err(format!("不支持的 TXT 编码：{}", encoding)),
    }
}

/// 一个地块
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlotData {
    pub point_count: u32,
    pub area: String,
    pub fid: String,
    pub name: String,
    pub geom_type: String,
    pub tfh: String,
    pub use_field: String,
    pub dlbm: String,
    pub coords: Vec<(f64, f64)>, // (y, x) = (northing, easting) — as stored in TXT
    #[serde(default)]
    pub rings: Vec<IndexedRing>,
    /// 高级字段模式：有序 (字段名, 值) 列表（如 12 字段补充耕地格式）。
    /// 空 = 旧 8 字段标准格式（元数据行走固定槽位，字节级兼容）。
    #[serde(default)]
    pub fields: Vec<(String, String)>,
    /// 部备案模板：界址点类型（埋桩）。导入时按「字段值优先，空值用手动兜底值」
    /// 解析为全地块统一值；仅布局包含埋桩列时输出。
    #[serde(default)]
    pub stake: String,
    /// 自定义坐标列的已解析源字段值（键 = 源字段名）。TXT 解析侧不产生该数据。
    #[serde(default)]
    pub custom_values: HashMap<String, String>,
}

/// 界址点坐标行的一个输出列。核心列由生成器赋予固定语义；自定义列取地块字段或固定文本。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PointColumn {
    /// point | ring | y | x | sequence | distance | stake | field | fixed
    pub kind: String,
    /// kind = field 时的源字段名
    #[serde(default)]
    pub source: String,
    /// kind = fixed 时的输出文本
    #[serde(default)]
    pub value: String,
    /// kind = distance 时的单位；None 回退布局全局单位
    #[serde(default)]
    pub distance_unit: Option<String>,
    /// kind = distance 时的小数位；None 回退布局全局小数位
    #[serde(default)]
    pub distance_decimals: Option<u32>,
}

/// 界址点坐标行布局。`generate_txt` 不带此参数 = 标准 4 列输出，行为不变。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PointLayout {
    /// 有序输出列。前端内置模板保证核心列完整；空列表按标准 4 列兜底。
    pub columns: Vec<PointColumn>,
    /// 埋桩（界址点类型）来源字段名；空 = 不读字段，全部用 stake_default
    #[serde(default)]
    pub stake_field: String,
    /// 埋桩字段缺失或为空时的兜底值
    #[serde(default)]
    pub stake_default: String,
    /// 距离单位："m"（米，原值）/"km"（千米，÷1000）/"cm"（厘米，×100）
    pub distance_unit: String,
    /// 距离小数位（>6 按 6 处理）
    pub distance_decimals: u32,
    /// 序号跨地块连续；默认 true，每个生成的 TXT 独立从1开始。
    #[serde(default = "default_sequence_continuous")]
    pub sequence_continuous: bool,
}

fn default_sequence_continuous() -> bool { true }

impl PointLayout {
    pub fn has_core(&self, kind: &str) -> bool {
        self.columns.iter().any(|c| c.kind == kind)
    }
}

/// TXT 解析结果
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TxtParseResult {
    pub project_info: String,
    pub attrs: HashMap<String, String>,
    pub plots: Vec<PlotData>,
    /// [地块坐标] 后的字段名列表行 `【字段1,...,@】`（高级格式才有，旧格式为空）
    #[serde(default)]
    pub meta_fields: Vec<String>,
    /// 坐标/环号非法而跳过的行数（不再用 0 或 1 兜底污染几何）
    #[serde(default)]
    pub skipped_coords: usize,
}

/// 解析 TXT 内容
pub fn parse_txt(text: &str) -> TxtParseResult {
    let mut attrs = HashMap::new();
    let mut plots = Vec::new();

    let lines: Vec<&str> = text.lines().collect();
    let mut section = String::new();
    let mut proj_lines: Vec<String> = Vec::new();
    let mut current_plot: Option<PlotData> = None;
    // 高级格式：字段名列表行 `【字段1,...,@】` 的字段名；空 = 旧 8 字段标准格式
    let mut meta_names: Vec<String> = Vec::new();
    // 模板说明块跨行跳过状态（如「【地块坐标要求：...」到「...。】」）
    let mut desc_block = false;
    let mut skipped_coords = 0usize;

    for line in &lines {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        if trimmed == "[项目信息]" {
            section = "proj".to_string();
            proj_lines.clear();
            continue;
        }
        if trimmed == "[属性描述]" {
            section = "attr".to_string();
            continue;
        }
        if trimmed == "[地块坐标]" {
            // 如果上一个地块还没 push，先 flush
            if let Some(plot) = current_plot.take() {
                plots.push(plot);
            }
            section = "coord".to_string();
            continue;
        }

        match section.as_str() {
            "proj" => {
                proj_lines.push(trimmed.to_string());
            }
            "attr" => {
                if let Some(eq) = trimmed.find('=') {
                    let key = trimmed[..eq].trim().to_string();
                    let val = trimmed[eq + 1..].trim().to_string();
                    attrs.insert(key, val);
                }
            }
            "coord" => {
                // 【...,@】= 高级格式的字段名列表行；其他【...】= 模板说明块（跳过）。
                // 必须在下方 contains(",@") 判定之前，否则列表行会被误判为元数据行。
                if trimmed.starts_with('【') {
                    if trimmed.ends_with(",@】") {
                        let inner = trimmed.trim_start_matches('【').trim_end_matches(",@】");
                        meta_names = inner
                            .split(',')
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .collect();
                    } else if !trimmed.ends_with('】') {
                        // 说明块首行（如「【地块坐标要求：」），后续行直到以】结尾都跳过
                        desc_block = true;
                    }
                    continue;
                }
                if desc_block {
                    if trimmed.ends_with('】') {
                        desc_block = false;
                    }
                    continue;
                }
                // metadata line: count,area,FID,name,type,tfh,use,dlbm,@
                if trimmed.contains(",@") || trimmed.ends_with('@') {
                    // Flush previous plot
                    if let Some(plot) = current_plot.take() {
                        plots.push(plot);
                    }
                    // 只剥结尾 "@" 及其前的单个逗号。
                    // 不能用 trim_end_matches(',')——会把末尾连续空字段整列剥掉，
                    // 新格式（12 列末尾多个空字段）列数对不上列表行会误回退旧格式解析。
                    let meta_line = trimmed.strip_suffix('@').unwrap_or(trimmed);
                    let meta_line = meta_line.strip_suffix(',').unwrap_or(meta_line);
                    let parts: Vec<&str> = meta_line.split(',').collect();

                    let plot = if !meta_names.is_empty() && parts.len() >= meta_names.len() {
                        // 高级格式：按列表行字段名配对（多余列丢弃），并按语义名回填旧槽位
                        let fields: Vec<(String, String)> = meta_names
                            .iter()
                            .zip(parts.iter())
                            .map(|(n, v)| (n.clone(), v.trim().to_string()))
                            .collect();
                        let find = |names: &[&str]| {
                            fields
                                .iter()
                                .find(|(n, _)| names.contains(&n.as_str()))
                                .map(|(_, v)| v.clone())
                                .unwrap_or_default()
                        };
                        let count = fields
                            .iter()
                            .find(|(n, _)| n == "坐标点个数")
                            .and_then(|(_, v)| v.parse().ok())
                            .unwrap_or(0);
                        let mut geom_type = find(&["图形属性"]);
                        if geom_type.is_empty() {
                            geom_type = "面".to_string();
                        }
                        PlotData {
                            point_count: count,
                            area: find(&["图斑面积", "地块面积"]),
                            fid: find(&["图斑编号", "地块编号"]),
                            name: find(&["地块名称"]),
                            geom_type,
                            tfh: find(&["图幅号"]),
                            use_field: find(&["地块用途"]),
                            dlbm: find(&["地类"]),
                            coords: Vec::new(),
                            rings: Vec::new(),
                            fields,
                            stake: String::new(),
                            custom_values: HashMap::new(),
                        }
                    } else {
                        // 旧 8 字段标准格式：按位置切分
                        PlotData {
                            point_count: parts.first().and_then(|s| s.parse().ok()).unwrap_or(0),
                            area: parts.get(1).unwrap_or(&"").to_string(),
                            fid: parts.get(2).unwrap_or(&"").to_string(),
                            name: parts.get(3).unwrap_or(&"").to_string(),
                            geom_type: parts.get(4).unwrap_or(&"面").to_string(),
                            tfh: parts.get(5).unwrap_or(&"").to_string(),
                            use_field: parts.get(6).unwrap_or(&"").to_string(),
                            dlbm: parts.get(7).unwrap_or(&"").to_string(),
                            coords: Vec::new(),
                            rings: Vec::new(),
                            fields: Vec::new(),
                            stake: String::new(),
                            custom_values: HashMap::new(),
                        }
                    };
                    current_plot = Some(plot);
                } else if let Some(ref mut plot) = current_plot {
                    // J1,1,y,x or 1,1,y,x or J1,y,x ...
                    // Skip lines that don't look like coordinates
                    if !trimmed.contains(',') {
                        continue;
                    }
                    let parts: Vec<&str> = trimmed.split(',').collect();
                    // Various formats: J1,1,Y,X or J1,Y,X or 1,Y,X
                    let (part_index, y_str, x_str) = if parts.len() >= 4 {
                        // J1,1,2582988.976,38383243.971
                        match parts[1].parse::<u32>() {
                            Ok(v) => (v, parts[2], parts[3]),
                            Err(_) => { skipped_coords += 1; continue; }
                        }
                    } else if parts.len() >= 3 {
                        // J1,2582988.976,38383243.971 or 1,2582988.976,38383243.971
                        (1, parts[1], parts[2])
                    } else {
                        continue;
                    };

                    let (Ok(y), Ok(x)) = (y_str.parse::<f64>(), x_str.parse::<f64>()) else {
                        skipped_coords += 1;
                        continue;
                    };
                    plot.coords.push((y, x));
                    if let Some(last) = plot.rings.last_mut() {
                        if last.part_index == part_index {
                            last.coords.push((y, x));
                        } else {
                            plot.rings.push(IndexedRing {
                                part_index,
                                coords: vec![(y, x)],
                            });
                        }
                    } else {
                        plot.rings.push(IndexedRing {
                            part_index,
                            coords: vec![(y, x)],
                        });
                    }
                }
            }
            _ => {}
        }
    }

    // Flush last
    if let Some(plot) = current_plot.take() {
        plots.push(plot);
    }

    let project_info = proj_lines.join("\n");

    TxtParseResult {
        project_info,
        attrs,
        plots,
        meta_fields: meta_names,
        skipped_coords,
    }
}

/// 精度字符串 → 小数位数（动态计算，支持任意精度如 0.00000001）
fn precision_to_decimals(precision: &str) -> u32 {
    if let Some(dot_pos) = precision.find('.') {
        let decimals = precision[dot_pos + 1..].len() as u32;
        if decimals > 0 { decimals } else { 3 }
    } else {
        // 无小数点 → 0 位小数（如 "1"）
        0
    }
}

/// 对地块的全部坐标做一次变换，避免调用方同时遍历 coords 与 rings（同一批点被算两遍）。
///
/// 约定：`coords` 恒为 `rings` 的展平（顺序 = 环序 × 环内点序，见 txt 解析与 collect_import_sources），
/// 因此以 rings 为唯一数据源、变换后重新展平回 coords 与原实现等价。
/// 例外：rings 为空时（仅 coords 的兜底数据）只变换 coords，保持 rings 为空。
pub fn for_each_coord_mut(plot: &mut PlotData, mut f: impl FnMut(&mut (f64, f64))) {
    if plot.rings.is_empty() {
        for coord in plot.coords.iter_mut() {
            f(coord);
        }
        return;
    }
    // coords 必须恰好等于 rings 展平；否则本函数会丢掉 rings 之外的坐标（refactor 的隐含前提）
    debug_assert_eq!(
        plot.coords.len(),
        plot.rings.iter().map(|r| r.coords.len()).sum::<usize>(),
        "coords 应恰好等于 rings 展平，存在 rings 之外的坐标"
    );
    for ring in plot.rings.iter_mut() {
        for coord in ring.coords.iter_mut() {
            f(coord);
        }
    }
    plot.coords = plot.rings.iter().flat_map(|r| r.coords.iter().copied()).collect();
}

/// 单地块界址点编号（与 generate_txt 输出口径完全一致，地图标注复用）：
/// rings 空时 coords 整体当单环；每地块从 1 起跨环（外环/洞/多部件）连续递增；
/// 闭合点（末点与环首点重合，仅 oo=true 时存在）oc=false 用环首号不占号、oc=true 续编；
/// oj=true 标签带 "J" 前缀。返回 (标签, part_index, y北, x东) 列表。
pub fn number_plot_points(plot: &PlotData, oj: bool, oc: bool) -> Vec<(String, u32, f64, f64)> {
    let plot_rings = if plot.rings.is_empty() {
        vec![IndexedRing {
            part_index: 1,
            coords: plot.coords.clone(),
        }]
    } else {
        plot.rings.clone()
    };
    let mut out = Vec::new();
    let mut counter: u32 = 1;
    for ring in &plot_rings {
        let ring_start = counter;
        for (i, (y, x)) in ring.coords.iter().enumerate() {
            let is_closing = i > 0
                && i == ring.coords.len() - 1
                && (y - ring.coords[0].0).abs() < 1e-9
                && (x - ring.coords[0].1).abs() < 1e-9;
            let seq = if is_closing && !oc {
                ring_start
            } else {
                let s = counter;
                counter += 1;
                s
            };
            let label = if oj { format!("J{}", seq) } else { seq.to_string() };
            out.push((label, ring.part_index, *y, *x));
        }
    }
    out
}

/// 每个界址点到「下一个界址点」的平面直线距离，与 number_plot_points 输出同序。
/// 环内闭合计：末点连回首点——末点与首点重合（闭合点）时距离自然为 0，
/// 不重合（开口环）时为末点→首点的闭合边长。
fn point_distances(plot: &PlotData) -> Vec<f64> {
    let rings: Vec<&[(f64, f64)]> = if plot.rings.is_empty() {
        vec![&plot.coords[..]]
    } else {
        plot.rings.iter().map(|r| &r.coords[..]).collect()
    };
    let mut out = Vec::new();
    for coords in &rings {
        let n = coords.len();
        for i in 0..n {
            let next = coords[(i + 1) % n];
            out.push(((next.0 - coords[i].0).powi(2) + (next.1 - coords[i].1).powi(2)).sqrt());
        }
    }
    out
}

/// 界址点布局距离列的换算系数与格式化；列级参数优先，布局全局参数兜底。
fn format_distance(d: f64, layout: &PointLayout, column: &PointColumn) -> String {
    let unit = column.distance_unit.as_deref().unwrap_or(&layout.distance_unit);
    let decimals = column.distance_decimals.unwrap_or(layout.distance_decimals);
    let factor = match unit {
        "km" => 0.001,
        "cm" => 100.0,
        _ => 1.0,
    };
    format!("{:.*}", decimals.min(6) as usize, d * factor)
}

/// 生成 TXT 内容（标准 4 列坐标行）
pub fn generate_txt(
    project_info: &str,
    attrs: &[AttrRow],
    features: &[PlotData],
    oj: bool,
    oc: bool,
) -> String {
    generate_txt_ex(project_info, attrs, features, oj, oc, None)
}

/// TXT 是逗号分列、按行分段的纯文本，属性值里的逗号/换行必须清洗，否则行列错位。
fn txt_safe(s: &str) -> String {
    s.replace(',', "，").replace(['\r', '\n'], " ")
}

/// 输出开关（v4.6）：整段表头 / 每个地块的字段行，可分别整体省略。
#[derive(Debug, Clone, Copy, Default)]
pub struct TxtOmit {
    /// 整个表头段（[属性描述] + [项目信息]）都不输出
    pub header: bool,
    /// 每个地块的字段行（...,@）不输出，只留坐标行
    pub fields: bool,
    /// 「[地块坐标]」段标题不输出。注意：去掉后本工具自身无法再解析该文件。
    pub coord_section: bool,
}

/// 生成 TXT 内容（不省略任何段落）。layout=Some 时按配置列序输出；空列兜底为标准 4 列。
pub fn generate_txt_ex(
    project_info: &str,
    attrs: &[AttrRow],
    features: &[PlotData],
    oj: bool,
    oc: bool,
    layout: Option<&PointLayout>,
) -> String {
    generate_txt_with(project_info, attrs, features, oj, oc, layout, TxtOmit::default())
}

/// 生成 TXT 内容。layout=Some 时按配置列序输出；空列兜底为标准 4 列。
/// 其余行（头部/元数据）与标准格式一致。omit 控制是否整段省略表头 / 字段行。
pub fn generate_txt_with(
    project_info: &str,
    attrs: &[AttrRow],
    features: &[PlotData],
    oj: bool,
    oc: bool,
    layout: Option<&PointLayout>,
    omit: TxtOmit,
) -> String {
    let mut out = String::new();

    // 从属性中读取精度配置（"精度"行被删/改名时兜底 0.001）
    let precision_str = attrs
        .iter()
        .find(|r| r.k.trim() == "精度")
        .map(|r| r.v.as_str())
        .unwrap_or("0.001");
    let decimals = precision_to_decimals(precision_str);

    if !omit.header && !project_info.is_empty() {
        out.push_str("[项目信息]\n");
        out.push_str(project_info);
        out.push('\n');
    }

    // [属性描述] 段：按 attrs 列表顺序输出，键值都空的行跳过（非强制）。
    // 勾选「不输出表头」时连段标题一起省略。
    if !omit.header {
        out.push_str("[属性描述]\n");
        for row in attrs {
            if row.k.trim().is_empty() && row.v.trim().is_empty() {
                continue;
            }
            out.push_str(&row.k);
            out.push('=');
            out.push_str(&row.v);
            out.push('\n');
        }
    }

    if !omit.coord_section {
        out.push_str("[地块坐标]\n");
    }
    let effective_layout = layout.filter(|l| !l.columns.is_empty());
    // 高级格式不输出字段名列表行（用户需求：接收系统按约定列序解析）；
    // 解析侧仍识别外部文件自带的【...,@】列表行（parse_txt）
    let mut sequence = 0usize;
    for plot in features {
        if effective_layout.map(|l| !l.sequence_continuous).unwrap_or(false) {
            sequence = 0;
        }
        // 编号与点序列统一走 number_plot_points（地图界址点标注共用同一套口径）
        let numbered = number_plot_points(plot, oj, oc);
        let point_count = numbered.len();
        // v4.6：勾选「不输出字段内容」→ 字段行（含标准 8 列）整体省略，只留坐标行
        if !omit.fields {
            if !plot.fields.is_empty() {
                // 高级格式：按列顺序输出；__count__ 列（value==哨兵，与字段名无关）强制用本块实际点数
                for (i, (_, v)) in plot.fields.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    if v == crate::convert::COUNT_SENTINEL {
                        let _ = write!(out, "{}", point_count);
                    } else {
                        out.push_str(&txt_safe(v));
                    }
                }
                out.push_str(",@\n");
            } else {
                let _ = write!(
                    out,
                    "{},{},{},{},{},{},{},{},@\n",
                    point_count,
                    txt_safe(&plot.area),
                    txt_safe(&plot.fid),
                    txt_safe(&plot.name),
                    txt_safe(&plot.geom_type),
                    txt_safe(&plot.tfh),
                    txt_safe(&plot.use_field),
                    txt_safe(&plot.dlbm),
                );
            }
        }
        let distances = effective_layout
            .filter(|l| l.has_core("distance"))
            .map(|_| point_distances(plot));
        for (idx, (label, part_index, y, x)) in numbered.iter().enumerate() {
            sequence += 1;
            let Some(spec) = effective_layout else {
                let _ = write!(
                    out,
                    "{},{},{:.*},{:.*}\n",
                    label,
                    part_index,
                    decimals as usize,
                    *y,
                    decimals as usize,
                    *x,
                );
                continue;
            };
            let d = distances
                .as_ref()
                .and_then(|v| v.get(idx).copied())
                .unwrap_or(0.0);
            for (i, col) in spec.columns.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                match col.kind.as_str() {
                    "sequence" => { let _ = write!(out, "{}", sequence); }
                    "point" => out.push_str(label),
                    "ring" => {
                        let _ = write!(out, "{}", part_index);
                    }
                    "y" => {
                        let _ = write!(out, "{:.*}", decimals as usize, *y);
                    }
                    "x" => {
                        let _ = write!(out, "{:.*}", decimals as usize, *x);
                    }
                    "distance" => out.push_str(&format_distance(d, spec, col)),
                    "stake" => out.push_str(&txt_safe(&plot.stake)),
                    "field" => out.push_str(
                        &txt_safe(plot.custom_values
                            .get(&col.source)
                            .map(|s| s.as_str())
                            .unwrap_or("")),
                    ),
                    "fixed" => out.push_str(&txt_safe(&col.value)),
                    _ => {}
                }
            }
            out.push('\n');
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::{generate_txt, number_plot_points, parse_txt, AttrRow, PlotData};
    use crate::geometry::IndexedRing;
    use std::collections::HashMap;

    #[test]
    fn multi_part_indices_survive_txt_roundtrip() {
        let text = "[属性描述]
坐标系=2000国家大地坐标系
几度分带=3
投影类型=高斯克吕格
计量单位=米
带号=38
精度=0.001
转换参数=,,,,,,
[地块坐标]
8,1,FID_0,多部件地块,面,,,@
J1,1,10.000,10.000
J2,1,10.000,20.000
J3,1,20.000,20.000
J1,1,10.000,10.000
J1,2,30.000,30.000
J2,2,30.000,40.000
J3,2,40.000,40.000
J1,2,30.000,30.000";

        let parsed = parse_txt(text);
        let attrs_vec: Vec<AttrRow> = parsed
            .attrs
            .iter()
            .map(|(k, v)| AttrRow {
                k: k.clone(),
                v: v.clone(),
            })
            .collect();
        let generated = generate_txt(&parsed.project_info, &attrs_vec, &parsed.plots, true, false);

        assert!(
            generated.contains("J4,2,30.000,30.000"),
            "第二个部件的 part index 应被保留且 J 序号跨环连续（首点 J4），实际输出为:\n{}",
            generated
        );
    }

    fn two_closed_rings_plot() -> PlotData {
        PlotData {
            point_count: 8,
            area: "100".into(),
            fid: "F1".into(),
            name: "标注地块".into(),
            geom_type: "面".into(),
            tfh: "".into(),
            use_field: "".into(),
            dlbm: "".into(),
            coords: vec![],
            rings: vec![
                IndexedRing {
                    part_index: 1,
                    coords: vec![(10.0, 10.0), (10.0, 20.0), (20.0, 20.0), (10.0, 10.0)],
                },
                IndexedRing {
                    part_index: 2,
                    coords: vec![(30.0, 30.0), (30.0, 40.0), (40.0, 40.0), (30.0, 30.0)],
                },
            ],
            fields: vec![],
            stake: String::new(),
            custom_values: HashMap::new(),
        }
    }

    #[test]
    fn number_plot_points_matches_generate_txt() {
        // 与 generate_txt 编号口径完全一致（oc=false 闭合点回到环首号）
        let plot = two_closed_rings_plot();
        let labels: Vec<String> = number_plot_points(&plot, true, false)
            .into_iter()
            .map(|(l, _, _, _)| l)
            .collect();
        assert_eq!(
            labels,
            vec!["J1", "J2", "J3", "J1", "J4", "J5", "J6", "J4"],
            "跨环连续 + 闭合点回到环首号"
        );
        // generate_txt 输出中逐行点号与 number_plot_points 一致
        let attrs = vec![AttrRow { k: "精度".into(), v: "0.001".into() }];
        let out = generate_txt("", &attrs, &[plot.clone()], true, false);
        let txt_labels: Vec<String> = out
            .lines()
            .filter(|l| l.contains(',') && !l.starts_with('[') && !l.ends_with(",@") && !l.ends_with("@"))
            .filter_map(|l| l.split(',').next())
            .map(|s| s.to_string())
            .collect();
        assert_eq!(labels, txt_labels, "编号函数与 generate_txt 输出必须一致");
    }

    #[test]
    fn number_plot_points_oc_continue() {
        let plot = two_closed_rings_plot();
        let labels: Vec<String> = number_plot_points(&plot, true, true)
            .into_iter()
            .map(|(l, _, _, _)| l)
            .collect();
        assert_eq!(labels, vec!["J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8"]);
    }

    #[test]
    fn number_plot_points_without_oj() {
        let plot = two_closed_rings_plot();
        let labels: Vec<String> = number_plot_points(&plot, false, false)
            .into_iter()
            .map(|(l, _, _, _)| l)
            .collect();
        assert_eq!(labels[0], "1", "oj=false 无 J 前缀");
        assert_eq!(labels[3], "1", "闭合点回环首号");
    }

    #[test]
    fn number_plot_points_coords_fallback_single_ring() {
        let plot = PlotData {
            point_count: 3,
            area: String::new(),
            fid: String::new(),
            name: String::new(),
            geom_type: "面".into(),
            tfh: String::new(),
            use_field: String::new(),
            dlbm: String::new(),
            coords: vec![(1.0, 2.0), (3.0, 4.0), (1.0, 2.0)],
            rings: vec![],
            fields: vec![],
            stake: String::new(),
            custom_values: HashMap::new(),
        };
        let numbered = number_plot_points(&plot, true, false);
        assert_eq!(numbered.len(), 3);
        assert_eq!(numbered[0].0, "J1");
        assert_eq!(numbered[2].0, "J1", "闭合点回环首号");
        assert_eq!(numbered[0].1, 1, "part_index 兜底为 1");
    }

    #[test]
    fn closing_point_continue_mode() {
        // oc=true（续编）：闭合点占下一个连续序号，下一环起始号随之递增。
        // 第一环 3 真实点 + 闭合 → J1,J2,J3,J4(闭合)；第二环 → J5,J6,J7,J8(闭合)。
        let plots = vec![PlotData {
            point_count: 8,
            area: "100".into(),
            fid: "F1".into(),
            name: "续编地块".into(),
            geom_type: "面".into(),
            tfh: "".into(),
            use_field: "".into(),
            dlbm: "".into(),
            coords: vec![],
            rings: vec![
                IndexedRing {
                    part_index: 1,
                    coords: vec![(10.0, 10.0), (10.0, 20.0), (20.0, 20.0), (10.0, 10.0)],
                },
                IndexedRing {
                    part_index: 2,
                    coords: vec![(30.0, 30.0), (30.0, 40.0), (40.0, 40.0), (30.0, 30.0)],
                },
            ],
            fields: vec![],
            stake: String::new(),
            custom_values: HashMap::new(),
        }];
        let attrs = vec![AttrRow {
            k: "精度".into(),
            v: "0.001".into(),
        }];
        let out = generate_txt("", &attrs, &plots, true, true);

        assert!(out.contains("J1,1,10.000,10.000"), "首点应 J1:\n{}", out);
        assert!(
            out.contains("J4,1,10.000,10.000"),
            "续编模式第一环闭合点应为 J4:\n{}",
            out
        );
        assert!(
            out.contains("J5,2,30.000,30.000"),
            "续编模式第二环首点应为 J5:\n{}",
            out
        );
        assert!(
            out.contains("J8,2,30.000,30.000"),
            "续编模式第二环闭合点应为 J8:\n{}",
            out
        );
    }

    #[test]
    fn custom_attr_rows_preserve_order_skip_empty_and_precision_fallback() {
        // 用户在固定项之前插入 3 行自定义，末尾留一个空行（应被跳过）
        let attrs = vec![
            AttrRow { k: "格式版本号".into(),   v: "1.01版本".into() },
            AttrRow { k: "数据产生单位".into(), v: "有限公司".into() },
            AttrRow { k: "坐标系".into(),       v: "2000国家大地坐标系".into() },
            AttrRow { k: "几度分带".into(),     v: "3".into() },
            AttrRow { k: "精度".into(),         v: "0.0001".into() },
            AttrRow { k: "".into(),             v: "".into() }, // 空行 → 跳过
        ];
        let plots = vec![PlotData {
            point_count: 1,
            area: "0".into(),
            fid: "FID_0".into(),
            name: "测试".into(),
            geom_type: "面".into(),
            tfh: "".into(),
            use_field: "".into(),
            dlbm: "".into(),
            coords: vec![(10.0, 20.0)],
            rings: vec![],
            fields: vec![],
            stake: String::new(),
            custom_values: HashMap::new(),
        }];
        let out = generate_txt("", &attrs, &plots, true, false);

        // 自定义行出现在固定项之前
        let pos_custom = out.find("格式版本号=1.01版本").unwrap();
        let pos_std = out.find("坐标系=2000国家大地坐标系").unwrap();
        assert!(pos_custom < pos_std, "自定义行应在固定项之前:\n{}", out);
        // 精度=4 → 坐标 4 位小数
        assert!(out.contains("J1,1,10.0000,20.0000"), "精度应作用于坐标:\n{}", out);
        // 空行不输出（不出现行首裸 "="）
        assert!(!out.contains("\n=\n"), "空行不应输出:\n{}", out);

        // 精度行被删 → 兜底 0.001（3 位小数）
        let attrs_no_prec = vec![
            AttrRow { k: "坐标系".into(), v: "2000国家大地坐标系".into() },
        ];
        let out2 = generate_txt("", &attrs_no_prec, &plots, true, false);
        assert!(out2.contains("J1,1,10.000,20.000"), "精度行缺失应兜底 0.001:\n{}", out2);
    }
}
