use crate::gdb;
use crate::geometry::{indexed_rings_to_surface, is_polygon_geometry_type, surface_to_indexed_rings, SurfaceGeometry};
use crate::projection;
use crate::shp;
use crate::txt;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FieldMapping {
    pub name: String,
    pub id: String,
    pub area: String,
    /// 自动面积的小数位；旧方案省略时保留平方米2位、公顷4位。
    #[serde(default)]
    pub area_decimals: Option<u32>,
    pub use_field: String,
    pub tfh: String,
    pub dlbm: String,
    /// 高级字段模式：有序输出字段列。空 = 简单模式（走上方 6 槽位，行为不变）。
    #[serde(default)]
    pub columns: Vec<FieldColumn>,
}

/// 高级字段模式的一个输出字段列
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FieldColumn {
    /// 输出字段名（14 项固定清单内或用户自定义，如「图斑编号」「权利人」）
    pub name: String,
    /// 映射源："" 不填 | "__placeholder__" 占位 | "__area_sqm__"/"__area_ha__" 面积自动
    /// | "__count__" 坐标点个数(锁定) | "__geom__" 图形属性(固定"面") | 源字段名
    pub source: String,
    #[serde(default)]
    pub area_decimals: Option<u32>,
}

/// `__count__` 列在 resolve 阶段的占位哨兵：generate_txt 按 value==哨兵替换为真实点数。
/// 私用区字符，真实数据不可能出现——点数重算与字段名解耦（改名后仍正确）。
pub const COUNT_SENTINEL: &str = "\u{E000}CNT";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttrRow {
    pub k: String,
    pub v: String,
}

/// 表头配置。[属性描述] 段由 `attrs` 有序列表驱动（原 7 个固定项作为默认种子，
/// 用户可增删改键名、调顺序）。`project_info` 对应独立的 [项目信息] 段。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeaderConfig {
    pub attrs: Vec<AttrRow>,
    pub project_info: String,
    /// 勾选后整个表头段（[属性描述] + [项目信息]）都不输出（v4.6）。
    #[serde(default)]
    pub omit: bool,
}

impl HeaderConfig {
    /// 按键名查找属性行的值（trim 比对键名，找不到返回空串）。
    /// 供 TXT→SHP 流程读取"坐标系/几度分带/带号"等使用。
    pub fn attr(&self, key: &str) -> String {
        self.attrs
            .iter()
            .find(|r| r.k.trim() == key)
            .map(|r| r.v.clone())
            .unwrap_or_default()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShpToTxtOptions {
    /// XY 坐标标反：勾选时输出 (X,Y) 顺序（东坐标在前）；默认 (Y,X) 北坐标在前（标准界址点格式）
    pub ox: bool,
    /// 点号前加 "J"
    pub oj: bool,
    /// 起始点西北角
    pub on: bool,
    /// 首末点重合
    pub oo: bool,
    /// 闭合点编号模式：false=回到环首点（默认），true=续编下一号
    #[serde(default)]
    pub oc: bool,
    /// 输出模式："one_to_one"（一对一）/ "split_by_plot"（按地块拆分）/ "merge_all"（全合并）
    #[serde(default)]
    pub output_mode: String,
    /// 模式 2 下的文件名字段：DKMC / DKBH / FID / 空(序号)
    #[serde(default)]
    pub filename_field: String,
    /// 输出公里网：大地坐标系（度）→ CGCS2000 高斯-克吕格平面坐标（米）。仅对经纬度输入生效。
    #[serde(default)]
    pub og: bool,
    /// 带类型：3 = 3 度带（默认），6 = 6 度带。仅 og 时有意义。
    #[serde(default = "default_zone_type")]
    pub zone_type: u8,
    /// 动态投影模式："keep" = 不做投影（默认，仍可单独调带号前缀），"A"/"B"/"D"/"F"/"G"/"H"
    #[serde(default)]
    pub proj_mode: String,
    /// 用户在 modal 填的带号（仅 F/G 模式需要）
    #[serde(default)]
    pub proj_zone: Option<u32>,
    /// 不含带号前缀（自然值）：true 时东坐标不加 zone×1,000,000
    #[serde(default)]
    pub proj_no_prefix: bool,
    /// 地块级筛选：命中 (源下标, 源内序号) 列表；None = 不过滤。
    /// 前端由属性表筛选语句求值后下发，预览与导出共用（所见即所得）。
    #[serde(default)]
    pub plot_filter: Option<Vec<[usize; 2]>>,
    /// 界址点列布局：None = 标准 4 列；Some = 按界面配置列序输出。
    #[serde(default)]
    pub point_layout: Option<txt::PointLayout>,
    /// UTF-8（默认，无 BOM）或 GBK。
    #[serde(default)]
    pub txt_encoding: String,
    /// 勾选后每个地块的字段行（...,@）不输出，只留坐标行（v4.6）。
    #[serde(default)]
    pub omit_fields: bool,
    /// 勾选后「[地块坐标]」段标题不输出（v4.6）。注意：去掉后本工具自身无法再解析该 TXT。
    #[serde(default)]
    pub omit_coord_section: bool,
}

fn default_zone_type() -> u8 {
    3
}

// ─── og 公里网投影（仅大地坐标系输入生效） ───

/// 投影配置：og 勾选时由表头「带号」+ zone_type 解析得出，下传给各源函数。
#[derive(Debug, Clone, Copy)]
struct ProjectionConfig {
    zone: i32,
    zone_type: u8,
}

impl ProjectionConfig {
    /// og 未勾选 → None；勾选 → 从表头读带号（缺失则 zone=0，由源函数按需报错）。
    fn from_options(options: &ShpToTxtOptions, header_cfg: &HeaderConfig) -> Option<ProjectionConfig> {
        if !options.og {
            return None;
        }
        let zone = header_cfg.attr("带号").trim().parse::<i32>().unwrap_or(0);
        Some(ProjectionConfig {
            zone,
            zone_type: options.zone_type,
        })
    }
}

/// 从 crs_info 提取权威带号/分带（z 优先；无 z 时由中央经线 ÷ 分带推算）
fn authoritative_zone_band(crs_info: &HashMap<String, String>) -> (Option<u32>, Option<u8>) {
    let band = crs_info
        .get("b")
        .and_then(|s| s.trim().parse::<u8>().ok())
        .filter(|b| *b == 3 || *b == 6);
    let zone = crs_info
        .get("z")
        .and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|z| (1..=60).contains(z));
    let zone = match zone {
        Some(z) => Some(z),
        None => crs_info
            .get("cm")
            .and_then(|s| s.trim().parse::<f64>().ok())
            .map(|cm| (cm / band.unwrap_or(3) as f64).round() as u32)
            .filter(|z| (1..=60).contains(z)),
    };
    (zone, band)
}

/// 判定是否为大地坐标系（度）。优先坐标采样（PRJ 误标时仍可靠），回退 crs_info 的单位声明。
fn sample_is_geodetic(sample: Option<(f64, f64)>, crs_info: &HashMap<String, String>) -> bool {
    if let Some((x, y)) = sample {
        x.abs() <= 360.0 && y.abs() <= 90.0
    } else {
        crs_info.get("u").map(|s| s == "度").unwrap_or(false)
    }
}

/// F/G 模式：从源带号自动推算目标带号（3°↔6° 映射）。
/// 3° zone N → CM = 3N → 6° zone = round((CM+3)/6)
/// 6° zone M → CM = 6M−3 → 3° zone = round(CM/3)
fn compute_reband_dst_zone(src_band: Option<u8>, src_zone: Option<u32>, dst_band: Option<u8>) -> Option<u32> {
    let sb = src_band?;
    let sz = src_zone?;
    let db = dst_band?;
    let src_cm = if sb == 6 { sz as f64 * 6.0 - 3.0 } else { sz as f64 * 3.0 };
    let dz = if db == 6 { ((src_cm + 3.0) / 6.0).round() as u32 } else { (src_cm / 3.0).round() as u32 };
    Some(dz)
}

/// 对单个 surface 做高斯-克吕格投影并加带号前缀。仅在大地坐标系输入时调用。
/// 东坐标 = 带号×1,000,000 + 500km 假东偏 + 真东偏（投影本身已含 500km 假东偏）。
fn project_surface_with_prefix(
    surface: &SurfaceGeometry,
    cfg: &ProjectionConfig,
    ellipsoid: projection::Ellipsoid,
) -> Result<SurfaceGeometry, String> {
    if cfg.zone <= 0 {
        return Err("勾选了输出公里网但未填写带号".to_string());
    }
    let cm = if cfg.zone_type == 6 {
        cfg.zone as f64 * 6.0 - 3.0
    } else {
        cfg.zone as f64 * 3.0
    };
    let mut s = projection::project_surface(surface, cm, ellipsoid);
    let zone_f = cfg.zone as f64 * 1_000_000.0;
    for part in &mut s.parts {
        for (x, _) in &mut part.exterior {
            *x += zone_f;
        }
        for hole in &mut part.holes {
            for (x, _) in hole.iter_mut() {
                *x += zone_f;
            }
        }
    }
    Ok(s)
}

/// og 输出恒为米：克隆表头并把「计量单位」行改为「米」。
fn header_with_meter_unit(header_cfg: &HeaderConfig) -> HeaderConfig {
    let mut h = header_cfg.clone();
    for row in &mut h.attrs {
        if row.k.trim() == "计量单位" {
            row.v = "米".to_string();
            break;
        }
    }
    h
}

/// 界址点布局：解析埋桩列与自定义字段列——字段值优先，缺失/空值按列类型兜底
fn apply_point_layout_values(plots: &mut [PlotWithSource], options: &ShpToTxtOptions) {
    let Some(layout) = &options.point_layout else { return };
    let stake_column = layout.has_core("stake");
    let field_sources: Vec<String> = layout
        .columns
        .iter()
        .filter(|col| col.kind == "field" && !col.source.trim().is_empty())
        .map(|col| col.source.trim().to_string())
        .collect();
    let field = layout.stake_field.trim();
    for pws in plots.iter_mut() {
        if stake_column {
            let mut v = if field.is_empty() {
                String::new()
            } else {
                pws.attributes.get(field).cloned().unwrap_or_default()
            };
            v = v.trim().to_string();
            if v.is_empty() {
                v = layout.stake_default.clone();
            }
            pws.plot.stake = v;
        }
        pws.plot.custom_values = field_sources
            .iter()
            .map(|source| {
                (
                    source.clone(),
                    pws.attributes.get(source).cloned().unwrap_or_default(),
                )
            })
            .collect();
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TxtToShpOptions {
    pub output_shp: bool,
    /// 输出模式：one_to_one / split_by_plot / merge_all
    #[serde(default)]
    pub output_mode: String,
    /// split_by_plot 模式下的文件名字段：DKMC / FID / ""(序号)
    #[serde(default)]
    pub filename_field: String,
    pub output_dir: String,
    /// 保留输出路径：勾选后 DBF 增加 LUJIN 列（源 TXT 完整路径）
    #[serde(default)]
    pub keep_lujin: bool,
    /// 保留 txt 名称：勾选后 DBF 增加 MINGC 列（源 TXT 文件名带 .txt）
    #[serde(default)]
    pub keep_mingc: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConvertResult {
    pub success: bool,
    pub message: String,
    pub output_files: Vec<String>,
    pub processed_count: usize,
}

/// 单个地块 + 源信息（模式 2 按地块拆分用）
#[derive(Debug, Clone)]
pub struct PlotWithSource {
    pub plot: txt::PlotData,
    /// 源的 stem（shp 文件名 / GDB 文件夹名_图层名），用于建子目录
    #[allow(dead_code)]
    pub source_stem: String,
    /// 该地块在源内的序号（0-based）
    pub index_in_source: usize,
    /// 该地块的完整属性表（用于按字段取文件名）
    pub attributes: HashMap<String, String>,
}

/// 一个导入源：SHP 文件或 GDB 单个要素类
#[derive(Debug, Clone)]
pub struct ImportSource {
    /// 源的 stem，用于命名（SHP 文件名 / GDB 文件夹名_图层名）
    pub stem: String,
    /// 源内所有地块
    pub plots: Vec<PlotWithSource>,
    /// 源坐标系信息（PRJ/srs_wkt 解析产物，键 c/j/u/b/z/cm）；GDB 无 WKT 时为空表
    pub crs_info: HashMap<String, String>,
    /// 字段别名 (字段名 → 别名)；仅 GDB 图层字段区自带，SHP 为空表
    pub field_aliases: HashMap<String, String>,
    /// 源字段名（按数据内顺序）——属性表按此展示源字段全集
    pub field_names: Vec<String>,
    /// 权威带号（PRJ/srs_wkt 声明）：带号前缀/换带以此为准，不猜 x 百万位
    pub source_zone: Option<u32>,
    /// 权威分带
    pub source_band: Option<u8>,
}


pub fn shp_to_txt_preview(
    shp_paths: &[PathBuf],
    source_type: Option<&str>,
    source_path: Option<&PathBuf>,
    header_cfg: &HeaderConfig,
    field_mapping: &FieldMapping,
    options: &ShpToTxtOptions,
    selected_layers: Option<&[String]>,
) -> Result<String, String> {
    // og 输出恒为米：改写表头「计量单位」（仅 og 勾选时）
    let header_owned;
    let header_cfg: &HeaderConfig = if options.og {
        header_owned = header_with_meter_unit(header_cfg);
        &header_owned
    } else {
        header_cfg
    };
    let proj_cfg = ProjectionConfig::from_options(options, header_cfg);

    // 预览与导出走同一条管线：collect → 筛选 → 动态投影（权威带号）→ generate，
    // 保证预览文本与导出文件字节级一致（旧双路径已删）
    let mut sources = collect_import_sources(
        shp_paths,
        source_type,
        source_path,
        field_mapping,
        options,
        proj_cfg.as_ref(),
        selected_layers,
    )?;
    apply_plot_filter_to_sources(&mut sources, options)?;
    let header_for_txt = apply_dynamic_projection_to_sources_with_mapping(&mut sources, header_cfg, options, Some(field_mapping))?;
    let plots: Vec<txt::PlotData> = sources
        .iter()
        .flat_map(|s| s.plots.iter().map(|p| p.plot.clone()))
        .collect();
    let result = txt::generate_txt_with(
        &header_for_txt.project_info,
        &header_for_txt.attrs,
        &plots,
        options.oj,
        options.oc,
        options.point_layout.as_ref(),
        txt::TxtOmit { header: header_for_txt.omit, fields: options.omit_fields, coord_section: options.omit_coord_section },
    );

    Ok(result.lines().take(2000).collect::<Vec<_>>().join("\n"))
}

/// 仅调整带号前缀（前缀开关与投影正交）：coord = (北, 东)。
/// 先剥掉实际存在的前缀取自然值，再按目标带号加回；no_prefix=true 保持自然值。
fn adjust_zone_prefix(coord: &mut (f64, f64), zone_f: f64, no_prefix: bool, data_zone_f: Option<f64>) {
    let e = coord.1;
    // 自然值判定：声明带块剥出结果落在高斯自然东坐标合理区间（约 -100km~+1_100km）才算「带前缀」；
    // 否则 x 本身已是自然值（37 带剥后自然值 1_057_383 也会 ≥1e6）
    let natural = if e.abs() >= 1_000_000.0 {
        match data_zone_f {
            Some(dz) => {
                let stripped = e - dz;
                if stripped > -100_000.0 && stripped <= 1_100_000.0 { stripped } else { e }
            }
            None => e - (e / 1_000_000.0).floor() * 1_000_000.0,
        }
    } else {
        e
    };
    coord.1 = if no_prefix { natural } else { natural + zone_f };
}

/// 动态投影 + 头表同步 wrapper（Task 6 完整化）
pub fn apply_dynamic_projection_to_sources(
    sources: &mut Vec<ImportSource>,
    header: &HeaderConfig,
    options: &ShpToTxtOptions,
) -> Result<HeaderConfig, String> {
    apply_dynamic_projection_to_sources_with_mapping(sources, header, options, None)
}

pub fn apply_dynamic_projection_to_sources_with_mapping(
    sources: &mut Vec<ImportSource>,
    header: &HeaderConfig,
    options: &ShpToTxtOptions,
    field_mapping: Option<&FieldMapping>,
) -> Result<HeaderConfig, String> {
    if options.proj_mode.is_empty() || options.proj_mode == "keep" {
        // 前缀与投影正交：keep 下 proj_zone 有值时仍单独调整带号前缀。
        // 剥前缀按「数据声明带号」（PRJ 权威）——37 带东侧溢出数据 x 以 38 开头，
        // 按 floor(x/1e6) 剥会剥错块。
        let data_zone_f = sources.first().and_then(|s| s.source_zone).map(|z| z as f64 * 1_000_000.0);
        if let Some(z) = options.proj_zone {
            let zone_f = z as f64 * 1_000_000.0;
            for src in sources.iter_mut() {
                for pws in src.plots.iter_mut() {
                    txt::for_each_coord_mut(&mut pws.plot, |coord| {
                        adjust_zone_prefix(coord, zone_f, options.proj_no_prefix, data_zone_f);
                    });
                }
            }
        }
        return Ok(header.clone());
    }
    let mode = options.proj_mode.clone();
    let (src_band, header_zone) = extract_band_zone(header);
    let band_for_infer = src_band.unwrap_or(3);
    // src 带号：PRJ/srs_wkt 权威声明优先（跟随勾选的第一个图层）；坐标前缀推断在
    // 「东侧溢出」（37 带 x 以 38 开头）时不可靠，仅作无元数据兜底
    let src_zone = sources.first()
        .and_then(|s| s.source_zone)
        .or_else(|| {
            sources.first()
                .and_then(|s| s.plots.first())
                .and_then(|pws| pws.plot.coords.first())
                .and_then(|c| projection::infer_zone_from_x(c.1, band_for_infer))
        })
        .or(header_zone);
    let datum = parse_datum_for_proj(&header.attr("坐标系"));
    let dst_band: Option<u8> = match mode.as_str() {
        "A" | "G" => Some(3),
        "B" | "F" => Some(6),
        "H" => src_band,
        _ => None,
    };
    // F/G 模式：从源带号自动推算目标带号（3°zone↔6°zone 映射）；A/B：用户指定或沿用源带号
    let dst_zone = match mode.as_str() {
        "F" | "G" => compute_reband_dst_zone(src_band, src_zone, dst_band)
            .or(options.proj_zone)
            .or(src_zone),
        _ => options.proj_zone.or(src_zone),
    };
    transform_sources_dynamic(
        sources, &mode, src_band, src_zone, dst_band, dst_zone, datum, options.proj_no_prefix,
    ).map_err(|e| format!("动态投影失败: {}", e))?;
    let mut new_header = header.clone();
    sync_header_crs_fields(
        &mut new_header.attrs,
        &mode,
        dst_band,
        dst_zone,
        src_zone,
        &header.attr("坐标系"),
    );
    // 自动面积必须按投影后的平面坐标重算（A/B 输入经纬度时原值是平方度）
    if mode != "D" {
        if let Some(fm) = field_mapping {
            recompute_auto_areas(sources, fm);
        }
    }
    Ok(new_header)
}

fn parse_datum_for_proj(s: &str) -> projection::Ellipsoid {
    match s {
        "WGS84" => projection::Ellipsoid::WGS84,
        "Xian1980" | "1980西安坐标系" => projection::Ellipsoid::Xian1980,
        "Beijing1954" | "1954北京坐标系" => projection::Ellipsoid::Beijing1954,
        _ => projection::Ellipsoid::CGCS2000,
    }
}

fn extract_band_zone(header: &HeaderConfig) -> (Option<u8>, Option<u32>) {
    let band_s = header.attr("几度分带");
    let zone_s = header.attr("带号");
    let band = match band_s.as_str() {
        "3" | "3°带" => Some(3),
        "6" | "6°带" => Some(6),
        _ => None,
    };
    let zone = zone_s.trim().parse::<u32>().ok().filter(|z| *z > 0);
    (band, zone)
}

fn transform_xy(
    x: f64, y: f64,
    mode: &str,
    src_band: Option<u8>,
    src_zone: Option<u32>,
    dst_band: Option<u8>,
    dst_zone: Option<u32>,
    datum: projection::Ellipsoid,
    no_prefix: bool,
) -> (f64, f64) {
    match mode {
        "A" | "B" => {
            let bw = dst_band.unwrap_or(3);
            let zone = dst_zone.or(src_zone).unwrap_or(38);
            let cm = if bw == 6 { zone as f64 * 6.0 - 3.0 } else { zone as f64 * 3.0 };
            let (ex, ny) = projection::gauss_kruger_forward(y, x, cm, datum);
            if no_prefix { (ex, ny) }
            else { let zone_f = zone as f64 * 1_000_000.0; ((ex + zone_f), ny) }
        }
        "D" => {
            // 投影→大地：逆投影，米坐标转回经纬度（度）
            let bw = src_band.unwrap_or(3);
            let zone = src_zone.unwrap_or(38);
            let cm = if bw == 6 { zone as f64 * 6.0 - 3.0 } else { zone as f64 * 3.0 };
            projection::gauss_kruger_inverse(y, x, cm, datum)
        }
        "F" | "G" | "H" => {
            let sb = src_band.unwrap_or(3);
            let sz = src_zone.unwrap_or(38);
            let db = dst_band.unwrap_or(6);
            let dz = dst_zone.unwrap_or(38);
            let (ex, ny) = projection::reband_projected(y, x, sb, sz, db, dz, datum);
            if no_prefix { (ex, ny) }
            else { let zone_f = dz as f64 * 1_000_000.0; ((ex + zone_f), ny) }
        }
        _ => (x, y),
    }
}

fn transform_sources_dynamic(
    sources: &mut Vec<ImportSource>,
    mode: &str,
    src_band: Option<u8>,
    src_zone: Option<u32>,
    dst_band: Option<u8>,
    dst_zone: Option<u32>,
    datum: projection::Ellipsoid,
    no_prefix: bool,
) -> Result<(), String> {
    for src in sources.iter_mut() {
        for pws in src.plots.iter_mut() {
            // rings 为唯一数据源；变换后重新展平 coords。
            // （generate_txt 优先使用 rings，两者不一致会导致导出用原始坐标）
            txt::for_each_coord_mut(&mut pws.plot, |coord| {
                let (nx, ny) = transform_xy(coord.0, coord.1, mode, src_band, src_zone, dst_band, dst_zone, datum, no_prefix);
                coord.0 = ny;
                coord.1 = nx;
            });
        }
    }
    Ok(())
}

fn sync_header_crs_fields(
    attrs: &mut Vec<AttrRow>,
    mode: &str,
    dst_band: Option<u8>,
    dst_zone: Option<u32>,
    src_zone: Option<u32>,
    datum_name: &str,
) {
    let find_attr = |attrs: &Vec<AttrRow>, key: &str| -> Option<usize> {
        attrs.iter().position(|a| a.k == key)
    };
    let set_val = |attrs: &mut Vec<AttrRow>, key: &str, val: String| {
        if let Some(i) = find_attr(attrs, key) {
            attrs[i].v = val;
        }
    };
    set_val(attrs, "坐标系", datum_name.to_string());
    match mode {
        "A" | "B" | "F" | "G" | "H" => {
            set_val(attrs, "形式", "投影（米）".to_string());
            let bw = dst_band.unwrap_or(3);
            set_val(attrs, "几度分带", match bw { 3 => "3°带".to_string(), 6 => "6°带".to_string(), _ => "—".to_string() });
            set_val(attrs, "投影类型", "高斯克吕格".to_string());
            set_val(attrs, "计量单位", "米".to_string());
            if let Some(z) = dst_zone {
                set_val(attrs, "带号", z.to_string());
            } else if let Some(sz) = src_zone {
                set_val(attrs, "带号", sz.to_string());
            }
        }
        "D" => {
            // 投影→大地：逆投影输出为度
            set_val(attrs, "形式", "大地（度）".to_string());
            set_val(attrs, "几度分带", "—".to_string());
            set_val(attrs, "投影类型", "—".to_string());
            set_val(attrs, "计量单位", "—".to_string());
            set_val(attrs, "带号", "".to_string());
        }
        _ => {}
    }
}

pub fn convert_shp_to_txt(
    shp_paths: &[PathBuf],
    source_type: Option<&str>,
    source_path: Option<&PathBuf>,
    header_cfg: &HeaderConfig,
    field_mapping: &FieldMapping,
    options: &ShpToTxtOptions,
    output_dir: &Path,
    selected_layers: Option<&[String]>,
) -> Result<ConvertResult, String> {
    crate::output::create_dir_all(output_dir)
        .map_err(|e| format!("创建输出目录失败: {}", e))?;

    // og 输出恒为米：改写表头「计量单位」（仅 og 勾选时）
    let header_owned;
    let header_cfg: &HeaderConfig = if options.og {
        header_owned = header_with_meter_unit(header_cfg);
        &header_owned
    } else {
        header_cfg
    };
    let proj_cfg = ProjectionConfig::from_options(options, header_cfg);

    // 统一展开成「导入源列表」
    let mut sources = collect_import_sources(
        shp_paths,
        source_type,
        source_path,
        field_mapping,
        options,
        proj_cfg.as_ref(),
        selected_layers,
    )?;

    // Task 6 完整化：动态投影（mutates sources + returns updated header）
    let header_for_convert = apply_dynamic_projection_to_sources_with_mapping(&mut sources, header_cfg, options, Some(field_mapping))?;

    // 地块级筛选（与预览同一 uid 口径）：在 output_mode 分发前过滤，三种模式天然覆盖
    apply_plot_filter_to_sources(&mut sources, options)?;

    // 整批校验后再写文件：后面的地块含生僻字时也不会留下半批GBK结果。
    if options.txt_encoding != "" && options.txt_encoding != "utf8" && options.txt_encoding != "utf-8" {
        for src in &sources {
            let plots: Vec<_> = src.plots.iter().map(|p| p.plot.clone()).collect();
            let content = txt::generate_txt_with(&header_for_convert.project_info, &header_for_convert.attrs,
                &plots, options.oj, options.oc, options.point_layout.as_ref(),
                txt::TxtOmit { header: header_for_convert.omit, fields: options.omit_fields, coord_section: options.omit_coord_section });
            txt::encode_txt(&content, &options.txt_encoding)?;
        }
    }

    match options.output_mode.as_str() {
        "split_by_plot" => convert_split_by_plot(sources, &header_for_convert, options, output_dir),
        "merge_all" => convert_merge_all(sources, &header_for_convert, options, output_dir),
        _ => convert_one_to_one(sources, &header_for_convert, options, output_dir),
    }
}

/// 把 SHP / GDB 统一展开成 ImportSource 列表
fn collect_import_sources(
    shp_paths: &[PathBuf],
    source_type: Option<&str>,
    source_path: Option<&PathBuf>,
    field_mapping: &FieldMapping,
    options: &ShpToTxtOptions,
    proj_cfg: Option<&ProjectionConfig>,
    selected_layers: Option<&[String]>,
) -> Result<Vec<ImportSource>, String> {
    let mut sources = Vec::new();
    match source_type {
        Some("gdb") => {
            let path = source_path.ok_or_else(|| "缺少 GDB 路径".to_string())?;
            // 按所选图层过滤：未勾选的图层跳过要素解码（多图层大库预览/导出提速）
            let info = gdb::read_gdb_filtered(
                path,
                selected_layers.filter(|l| !l.is_empty()),
            )?;
            sources = gdb_to_sources(&info, field_mapping, options, proj_cfg, selected_layers)?;
        }
        _ => {
            for shp_path in shp_paths {
                sources.push(single_shp_to_source(shp_path, field_mapping, options, proj_cfg)?);
            }
        }
    }
    Ok(sources)
}

// ─── 属性表 + 地图视图：结构化地块数据（WGS84 环坐标） ───

#[derive(Debug, Serialize)]
pub struct PlotTableSource {
    pub name: String,
    /// 无法确定中央经线（无带号前缀且无 crs_info）→ 不可上图，表格仍可用
    pub degraded: bool,
    /// 源坐标为大地坐标（度），直接上图
    pub geodetic: bool,
}

#[derive(Debug, Serialize)]
pub struct PlotTablePlot {
    /// 源下标（与导出/预览的 sources 口径一致）
    pub si: usize,
    /// 源内序号（0-based）
    pub pi: usize,
    /// 有序 (字段名, 值)；旧 8 字段格式合成固定 6 列
    pub attrs: Vec<(String, String)>,
    /// [lon, lat] 环坐标（6 位小数）；首环为外环，其余为洞
    pub rings: Vec<Vec<[f64; 2]>>,
    /// 界址点标签（与 generate_txt 编号口径一致，oj/oc 生效），坐标同 rings 管线
    pub points: Vec<PlotPointLabel>,
}

#[derive(Debug, Serialize)]
pub struct PlotPointLabel {
    /// [lon, lat]（6 位小数）
    pub xy: [f64; 2],
    /// 点号标签（oj=true 为 "J1" 形态，false 为 "1"）
    pub label: String,
}

#[derive(Debug, Serialize)]
pub struct PlotTableGeo {
    pub sources: Vec<PlotTableSource>,
    pub plots: Vec<PlotTablePlot>,
    /// 字段别名 (字段名, 别名)，跨源合并（GDB 图层字段区自带）；SHP 为空
    pub source_aliases: Vec<(String, String)>,
}

/// 为右栏属性表/地图视图返回结构化地块数据。
/// 不做动态投影（地图显示真实地理位置）；og 公里网与预览/导出口径一致（含带号前缀，可正确逆推）。
pub fn plot_table_geo(
    shp_paths: &[PathBuf],
    source_type: Option<&str>,
    source_path: Option<&PathBuf>,
    header_cfg: &HeaderConfig,
    field_mapping: &FieldMapping,
    options: &ShpToTxtOptions,
    selected_layers: Option<&[String]>,
) -> Result<PlotTableGeo, String> {
    let proj_cfg = ProjectionConfig::from_options(options, header_cfg);
    let sources = collect_import_sources(
        shp_paths,
        source_type,
        source_path,
        field_mapping,
        options,
        proj_cfg.as_ref(),
        selected_layers,
    )?;
    let datum = parse_datum_for_proj(&header_cfg.attr("坐标系"));

    let mut out = PlotTableGeo {
        sources: Vec::new(),
        plots: Vec::new(),
        source_aliases: Vec::new(),
    };
    let mut alias_seen = HashSet::new();
    for src in sources.iter() {
        for (k, v) in &src.field_aliases {
            if alias_seen.insert(k.clone()) {
                out.source_aliases.push((k.clone(), v.clone()));
            }
        }
    }
    for (si, src) in sources.iter().enumerate() {
        // PlotData.coords 为 TXT 序 (y, x) = (北, 东)
        let sample: Option<(f64, f64)> = src
            .plots
            .first()
            .and_then(|p| p.plot.coords.first())
            .copied();
        let geodetic = match sample {
            Some((y, x)) => x.abs() <= 360.0 && y.abs() <= 90.0,
            None => src.crs_info.get("u").map(|s| s == "度").unwrap_or(false),
        };

        // 中央经线推定优先级：crs_info 的中央经线/带号（PRJ/WKT 权威元数据）→ 坐标前缀推断（无元数据兜底）。
        // 前缀推断有天然歧义：37 带东侧点的东坐标可溢出到 38M 块（如揭阳 38_057_383 = 37_500_000 + 557_383），
        // floor(x/1e6) 会误判 38 带 —— 有元数据时绝不依赖前缀。
        let band = src
            .crs_info
            .get("b")
            .and_then(|s| s.trim().parse::<u8>().ok())
            .filter(|b| *b == 3 || *b == 6);
        let crs_zone = src
            .crs_info
            .get("z")
            .and_then(|s| s.trim().parse::<u32>().ok())
            .filter(|z| (1..=60).contains(z));
        let crs_cm = src
            .crs_info
            .get("cm")
            .and_then(|s| s.trim().parse::<f64>().ok());
        let prefix_zone = sample.and_then(|(_, x)| {
            let ax = x.abs();
            if (10_000_000.0..100_000_000.0).contains(&ax) {
                let z = (ax / 1_000_000.0) as u32;
                if (13..=45).contains(&z) { Some(z) } else { None }
            } else {
                None
            }
        });
        let (degraded, cm, zone_for_offset) = if geodetic {
            (false, None, None)
        } else if let Some(c) = crs_cm {
            // cm 直读（不依赖 b——parse_prj_text 对 6° 带 WKT 也会写 b=3）
            (false, Some(c), crs_zone.or(Some((c / 3.0).round() as u32)))
        } else if let Some(z) = crs_zone {
            (false, Some(projection::cm_for_band(band.unwrap_or(3), z)), Some(z))
        } else if let Some(z) = prefix_zone {
            (false, Some(projection::cm_for_band(band.unwrap_or(3), z)), Some(z))
        } else {
            (true, None, None)
        };
        out.sources.push(PlotTableSource { name: src.stem.clone(), degraded, geodetic });

        // 投影坐标 → WGS84（rings 与界址点标签共用）：degraded 源 cm 为 None，不调用
        let to_wgs84 = |y: f64, x: f64| -> (f64, f64) {
            if geodetic {
                return (x, y);
            }
            let cmv = cm.unwrap();
            // 东坐标块重贴：先按「数据声明带号」剥出自然值（带可用性守卫——剥后须落在
            // 高斯自然东坐标合理区间，否则 x 已是自然值），再贴到「cm 对应 3° 带块」。
            //  - 37 带东侧溢出（38_057_383 = 37_500_000+557_383）：剥 37e6 得 1_057_383，
            //    加 37e6 还原 → EPSG37 网格 ✓
            //  - 6° 带 20 带（20_500_000，cm117）：剥 20e6 得 500_000，加 39e6 → EPSG39 ✓
            //  - 自然值：跳过剥块，逆投影按 round(cm/3) 自补前缀 ✓
            let natural = match zone_for_offset {
                Some(z) => {
                    let stripped = x - (z as f64) * 1_000_000.0;
                    if stripped > -100_000.0 && stripped <= 1_100_000.0 { stripped } else { x }
                }
                None => x,
            };
            let e = natural + (cmv / 3.0).round() * 1_000_000.0;
            projection::gauss_kruger_inverse(e, y, cmv, datum)
        };

        for pws in &src.plots {
            let ring_coords: Vec<&[(f64, f64)]> = if degraded {
                Vec::new()
            } else if pws.plot.rings.is_empty() {
                vec![&pws.plot.coords[..]]
            } else {
                pws.plot.rings.iter().map(|r| &r.coords[..]).collect()
            };
            let mut rings = Vec::with_capacity(ring_coords.len());
            // 投影结果顺带展平一份：number_plot_points 的输出与「环序 × 环内点序」同序，
            // 标签直接按下标取已算好的坐标，不再对同一批点二次投影
            let mut flat_projected: Vec<[f64; 2]> = Vec::new();
            for rc in ring_coords {
                let mut ring = Vec::with_capacity(rc.len());
                for &(y, x) in rc {
                    let (lon, lat) = to_wgs84(y, x);
                    let xy = [(lon * 1e6).round() / 1e6, (lat * 1e6).round() / 1e6];
                    ring.push(xy);
                    flat_projected.push(xy);
                }
                rings.push(ring);
            }
            // 界址点标签：与 generate_txt 编号口径一致（oj/oc 生效）；degraded 源无坐标不标
            let labels = if degraded {
                Vec::new()
            } else {
                txt::number_plot_points(&pws.plot, options.oj, options.oc)
            };
            debug_assert_eq!(
                labels.len(),
                flat_projected.len(),
                "编号数与投影坐标数应一致（两者同序同源）"
            );
            let points: Vec<PlotPointLabel> = labels
                .into_iter()
                .zip(flat_projected)
                .map(|((label, _part, _y, _x), xy)| PlotPointLabel { xy, label })
                .collect();
            // 属性表 = 源数据字段全集（按字段区顺序，含 OBJECTID/Shape_* 等），
            // 而非 TXT 输出列——GIS 用户按源表查看/筛选，别名切换也基于源字段名
            let attrs: Vec<(String, String)> = src
                .field_names
                .iter()
                .map(|name| {
                    let v = pws.attributes.get(name).cloned().unwrap_or_default();
                    (name.clone(), v)
                })
                .collect();
            out.plots.push(PlotTablePlot { si, pi: pws.index_in_source, attrs, rings, points });
        }
    }
    Ok(out)
}

/// 模式 1：一对一。SHP→每个文件一个 TXT；GDB→每个要素类一个 TXT。
/// 跨源同名冲突自动追加 _2/_3。
fn convert_one_to_one(
    sources: Vec<ImportSource>,
    header_cfg: &HeaderConfig,
    options: &ShpToTxtOptions,
    output_dir: &Path,
) -> Result<ConvertResult, String> {
    let mut output_files = Vec::new();
    let mut used_names: HashMap<String, usize> = HashMap::new();
    let mut conflict_count = 0usize;

    for src in &sources {
        let plots: Vec<txt::PlotData> = src.plots.iter().map(|p| p.plot.clone()).collect();
        let txt_content = txt::generate_txt_with(
            &header_cfg.project_info,
            &header_cfg.attrs,
            &plots,
            options.oj,
            options.oc,
            options.point_layout.as_ref(),
            txt::TxtOmit { header: header_cfg.omit, fields: options.omit_fields, coord_section: options.omit_coord_section },
        );
        let (final_name, bumped) = allocate_unique_name(&src.stem, &mut used_names);
        if bumped {
            conflict_count += 1;
        }
        let txt_path = output_dir.join(format!("{}.txt", final_name));
        crate::output::write(&txt_path, txt::encode_txt(&txt_content, &options.txt_encoding)?)
            .map_err(|e| format!("写 TXT 失败: {}", e))?;
        output_files.push(txt_path.to_string_lossy().to_string());
    }

    let count = output_files.len();
    let mut message = format!("成功转换 {} 个文件", count);
    if conflict_count > 0 {
        message.push_str(&format!("（{} 个文件名冲突已自动追加序号）", conflict_count));
    }
    Ok(ConvertResult {
        success: true,
        message,
        output_files,
        processed_count: count,
    })
}

/// 模式 2：按地块拆分。每个源建子目录，内部按地块拆。
fn convert_split_by_plot(
    sources: Vec<ImportSource>,
    header_cfg: &HeaderConfig,
    options: &ShpToTxtOptions,
    output_dir: &Path,
) -> Result<ConvertResult, String> {
    let mut output_files = Vec::new();
    let mut subdir_count = 0usize;
    let mut fallback_count = 0usize; // 源未找到所选字段、用序号命名的源数
    let mut conflict_count = 0usize; // 文件名冲突次数
    let mut used_dirs: HashMap<String, usize> = HashMap::new();

    for src in &sources {
        // 不同目录下的同名 SHP（如 dirA/parcels.shp、dirB/parcels.shp）不能共用一个子目录
        let (dir_stem, _) = allocate_unique_name(&src.stem, &mut used_dirs);
        let subdir = output_dir.join(&dir_stem);
        crate::output::create_dir_all(&subdir)
            .map_err(|e| format!("创建子目录失败: {}", e))?;
        subdir_count += 1;

        // 该源是否含所选字段
        let field_exists = src
            .plots
            .iter()
            .any(|p| !options.filename_field.is_empty() && p.attributes.contains_key(&options.filename_field));

        let mut used_names: HashMap<String, usize> = HashMap::new();

        for p in &src.plots {
            // 一个 feature = 一个文件，多部件合在一起
            let base_name = if !options.filename_field.is_empty() && field_exists {
                // 取所选字段值
                let raw = p
                    .attributes
                    .get(&options.filename_field)
                    .cloned()
                    .unwrap_or_default();
                sanitize_filename(&raw)
            } else {
                // 字段不存在 / 选了"序号" / 值为空 → 序号兜底
                String::new()
            };
            let base_name = if base_name.is_empty() {
                format!("{}_{}", src.stem, p.index_in_source + 1)
            } else {
                base_name
            };

            if !options.filename_field.is_empty() && !field_exists {
                fallback_count += 1; // 仅在有选字段但源里没该字段时累加（每个地块一次）
            }

            let (final_name, bumped) = allocate_unique_name(&base_name, &mut used_names);
            if bumped {
                conflict_count += 1;
            }

            let txt_content = txt::generate_txt_with(
                &header_cfg.project_info,
                &header_cfg.attrs,
                &[p.plot.clone()],
                options.oj,
                options.oc,
                options.point_layout.as_ref(),
                txt::TxtOmit { header: header_cfg.omit, fields: options.omit_fields, coord_section: options.omit_coord_section },
            );
            let txt_path = subdir.join(format!("{}.txt", final_name));
            crate::output::write(&txt_path, txt::encode_txt(&txt_content, &options.txt_encoding)?)
                .map_err(|e| format!("写 TXT 失败: {}", e))?;
            output_files.push(txt_path.to_string_lossy().to_string());
        }
    }

    let count = output_files.len();
    let mut message = format!("成功拆分为 {} 个文件（位于 {} 个子目录）", count, subdir_count);
    if fallback_count > 0 {
        message.push_str(&format!("（{} 个地块未找到所选字段，已用序号命名）", fallback_count));
    }
    if conflict_count > 0 {
        message.push_str(&format!("（{} 个文件名冲突已自动追加序号）", conflict_count));
    }
    Ok(ConvertResult {
        success: true,
        message,
        output_files,
        processed_count: count,
    })
}

/// 模式 3：全合并为一个 TXT（文件名带时间戳）
fn convert_merge_all(
    sources: Vec<ImportSource>,
    header_cfg: &HeaderConfig,
    options: &ShpToTxtOptions,
    output_dir: &Path,
) -> Result<ConvertResult, String> {
    let mut all_plots: Vec<txt::PlotData> = Vec::new();
    for src in &sources {
        for p in &src.plots {
            all_plots.push(p.plot.clone());
        }
    }

    let timestamp = chrono::Local::now().format("%Y%m%d_%H%M%S").to_string();
    let filename = format!("merged_output_{}.txt", timestamp);
    let txt_content = txt::generate_txt_with(
        &header_cfg.project_info,
        &header_cfg.attrs,
        &all_plots,
        options.oj,
        options.oc,
        options.point_layout.as_ref(),
        txt::TxtOmit { header: header_cfg.omit, fields: options.omit_fields, coord_section: options.omit_coord_section },
    );
    let txt_path = output_dir.join(&filename);
    crate::output::write(&txt_path, txt::encode_txt(&txt_content, &options.txt_encoding)?).map_err(|e| format!("写 TXT 失败: {}", e))?;

    let output_files = vec![txt_path.to_string_lossy().to_string()];
    Ok(ConvertResult {
        success: true,
        message: format!("已合并输出：{}", filename),
        output_files,
        processed_count: 1,
    })
}

/// 为文件名分配唯一名：遇到重名追加 _2、_3...
/// 返回 (最终 stem, 是否发生过冲突)
fn allocate_unique_name(base: &str, used: &mut HashMap<String, usize>) -> (String, bool) {
    let base = if base.is_empty() { "output".to_string() } else { base.to_string() };
    if !used.contains_key(&base) {
        used.insert(base.clone(), 1);
        return (base, false);
    }
    let mut count = used.get(&base).copied().unwrap_or(1);
    loop {
        count += 1;
        let candidate = format!("{}_{}", base, count);
        if !used.contains_key(&candidate) {
            used.insert(base, count);
            used.insert(candidate.clone(), 1);
            return (candidate, true);
        }
    }
}

/// 清理文件名中的非法字符（Windows: / \ : * ? " < > |），用 _ 替换
fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            _ => c,
        })
        .collect::<String>()
        .trim()
        .to_string();
    cleaned
}

pub fn convert_txt_to_shp(
    txt_paths: &[PathBuf],
    options: &TxtToShpOptions,
    header_cfg: &HeaderConfig,
) -> Result<ConvertResult, String> {
    let output_dir = Path::new(&options.output_dir);
    crate::output::create_dir_all(output_dir)
        .map_err(|e| format!("创建输出目录失败: {}", e))?;

    match options.output_mode.as_str() {
        "split_by_plot" => txt_to_shp_split_by_plot(txt_paths, options, header_cfg, output_dir),
        "merge_all" => txt_to_shp_merge_all(txt_paths, options, header_cfg, output_dir),
        _ => txt_to_shp_one_to_one(txt_paths, options, header_cfg, output_dir),
    }
}

/// 模式 1：一对一。每个 TXT 输出一个 SHP（含该 TXT 的所有地块作为要素），平铺到 output_dir 根目录。
fn txt_to_shp_one_to_one(
    txt_paths: &[PathBuf],
    options: &TxtToShpOptions,
    header_cfg: &HeaderConfig,
    output_dir: &Path,
) -> Result<ConvertResult, String> {
    let mut output_files = Vec::new();
    let mut used_names: HashMap<String, usize> = HashMap::new();
    let mut conflict_count = 0usize;
    let mut skipped_count = 0usize;
    let mut warnings: Vec<String> = Vec::new();
    for txt_path in txt_paths {
        let text = txt::read_text_file(txt_path)?;
        let parsed = txt::parse_txt(&text);
        let stem = txt_path
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "output".to_string());
        if parsed.skipped_coords > 0 {
            warnings.push(format!("{}：跳过 {} 行非法坐标/环号", stem, parsed.skipped_coords));
        }

        // 带号优先级：TXT 声明 > 坐标前缀推断 > 无（跳过）。
        // 37 带东侧点的东坐标会溢出到下一百万块（x=38_057_383 = 37_500_000+557_383），
        // 数字前缀不等于带号——声明值由导出方按数据真实带号写定，视为权威；
        // 无声明时才用前缀推断兜底，矛盾时记提示。
        let extracted = extract_zone_from_coords(&parsed.plots);
        let declared = parsed.attrs.get("带号").map(|s| s.as_str());
        let final_zone = match resolve_txt_zone(
            extracted,
            declared,
            &header_cfg.attr("带号"),
            &stem,
            &mut warnings,
        ) {
            Some(z) => z,
            None => {
                skipped_count += 1;
                continue;
            }
        };

        if options.output_shp {
            let (final_name, bumped) = allocate_unique_name(&stem, &mut used_names);
            if bumped {
                conflict_count += 1;
            }
            let (geometries, mut attributes) = plots_to_surfaces_and_attributes(&parsed.plots);
            tag_attrs_with_source(&mut attributes, txt_path, options.keep_lujin, options.keep_mingc);
            let shp_files = shp::write_shapefile_structured(
                output_dir,
                &final_name,
                &geometries,
                &attributes,
                &txt_crs(&parsed, header_cfg),
                &normalized_band_str(parsed.attrs.get("几度分带").map(|s| s.as_str()), &header_cfg.attr("几度分带")),
                &final_zone,
            )?;
            output_files.extend(shp_files);
        }
    }
    let count = txt_paths.len() - skipped_count;
    let mut message = format!("成功转换 {} 个 TXT 文件", count);
    if skipped_count > 0 {
        message.push_str(&format!("（{} 个因无法确定带号已跳过，请手动填写带号）", skipped_count));
    }
    if conflict_count > 0 {
        message.push_str(&format!("（{} 个文件名冲突已自动追加序号）", conflict_count));
    }
    for w in &warnings {
        message.push_str(&format!("；{}", w));
    }
    Ok(ConvertResult {
        success: true,
        message,
        output_files,
        processed_count: count,
    })
}

/// 模式 2：按地块拆分。每个 TXT 建子目录 output_dir/{txt_stem}/，内部每个地块一个 SHP。
fn txt_to_shp_split_by_plot(
    txt_paths: &[PathBuf],
    options: &TxtToShpOptions,
    header_cfg: &HeaderConfig,
    output_dir: &Path,
) -> Result<ConvertResult, String> {
    let mut output_files = Vec::new();
    let mut subdir_count = 0usize;
    let mut fallback_count = 0usize; // 字段缺失/空值兜底为序号的地块数
    let mut conflict_count = 0usize; // 文件名冲突次数
    let mut skipped_count = 0usize; // 无法确定带号而跳过的 TXT 数
    let mut warnings: Vec<String> = Vec::new();
    let mut used_dirs: HashMap<String, usize> = HashMap::new();

    for txt_path in txt_paths {
        let text = txt::read_text_file(txt_path)?;
        let parsed = txt::parse_txt(&text);
        let txt_stem = txt_path
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "output".to_string());
        if parsed.skipped_coords > 0 {
            warnings.push(format!("{}：跳过 {} 行非法坐标/环号", txt_stem, parsed.skipped_coords));
        }

        // 带号判定：TXT 声明 > 坐标前缀推断 > 表单值（37 带东侧溢出时前缀≠带号，声明权威）
        let extracted = extract_zone_from_coords(&parsed.plots);
        let declared = parsed.attrs.get("带号").map(|s| s.as_str());
        let final_zone = match resolve_txt_zone(
            extracted,
            declared,
            &header_cfg.attr("带号"),
            &txt_stem,
            &mut warnings,
        ) {
            Some(z) => z,
            None => {
                skipped_count += 1;
                continue;
            }
        };

        let (dir_stem, _) = allocate_unique_name(&txt_stem, &mut used_dirs);
        let subdir = output_dir.join(&dir_stem);
        crate::output::create_dir_all(&subdir)
            .map_err(|e| format!("创建子目录失败: {}", e))?;
        subdir_count += 1;

        // 冲突计数作用域：每个 TXT 子目录独立
        let mut used_names: HashMap<String, usize> = HashMap::new();

        for (idx, plot) in parsed.plots.iter().enumerate() {
            // 选 filename_field：DKMC 取 plot.name，FID 取 plot.fid，"" 或未知字段走序号兜底
            let raw = match options.filename_field.as_str() {
                "DKMC" => plot.name.clone(),
                "FID" => plot.fid.clone(),
                _ => String::new(),
            };
            let base_name = sanitize_filename(&raw);
            let base_name = if base_name.is_empty() {
                fallback_count += 1;
                format!("{}_{}", txt_stem, idx + 1)
            } else {
                base_name
            };

            let (final_name, bumped) = allocate_unique_name(&base_name, &mut used_names);
            if bumped {
                conflict_count += 1;
            }

            // 每地块一个 SHP（单要素）
            let (geometries, mut attributes) = plots_to_surfaces_and_attributes(std::slice::from_ref(plot));
            if geometries.is_empty() {
                continue; // 空地块跳过（与 plots_to_surfaces_and_attributes 的空 surface 跳过一致）
            }
            tag_attrs_with_source(&mut attributes, txt_path, options.keep_lujin, options.keep_mingc);
            let shp_files = shp::write_shapefile_structured(
                &subdir,
                &final_name,
                &geometries,
                &attributes,
                &txt_crs(&parsed, header_cfg),
                &normalized_band_str(parsed.attrs.get("几度分带").map(|s| s.as_str()), &header_cfg.attr("几度分带")),
                &final_zone,
            )?;
            output_files.extend(shp_files);
        }
    }

    let count = output_files
        .iter()
        .filter(|f| f.ends_with(".shp"))
        .count();
    let mut message = format!("成功拆分为 {} 个文件（位于 {} 个子目录）", count, subdir_count);
    if skipped_count > 0 {
        message.push_str(&format!("（{} 个 TXT 因无法确定带号已跳过，请手动填写带号）", skipped_count));
    }
    if fallback_count > 0 {
        message.push_str(&format!("（{} 个地块未找到所选字段，已用序号命名）", fallback_count));
    }
    if conflict_count > 0 {
        message.push_str(&format!("（{} 个文件名冲突已自动追加序号）", conflict_count));
    }
    for w in &warnings {
        message.push_str(&format!("；{}", w));
    }
    Ok(ConvertResult {
        success: true,
        message,
        output_files,
        processed_count: count,
    })
}

/// 模式 3：全合并为一个 SHP（文件名带时间戳，避免重跑覆盖）。
fn txt_to_shp_merge_all(
    txt_paths: &[PathBuf],
    options: &TxtToShpOptions,
    header_cfg: &HeaderConfig,
    output_dir: &Path,
) -> Result<ConvertResult, String> {
    // 逐文件确定带号（声明 > 提取 > 表单），检测冲突：merge_all 要求所有 TXT 带号一致
    let mut zones: Vec<Option<i32>> = Vec::new();
    let mut first_band: Option<String> = None;
    let mut first_crs: Option<String> = None;
    for txt_path in txt_paths {
        let text = txt::read_text_file(txt_path)?;
        let parsed = txt::parse_txt(&text);
        if first_band.is_none() {
            first_band = parsed.attrs.get("几度分带").cloned();
        }
        let declared_crs = parsed
            .attrs
            .get("坐标系")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(c) = declared_crs {
            if let Some(prev) = &first_crs {
                if prev != &c {
                    return Err(format!(
                        "合并失败：各 TXT 坐标系不一致（{}/{}），无法合并为同一 PRJ，请先统一坐标系",
                        prev, c
                    ));
                }
            } else {
                first_crs = Some(c);
            }
        }
        let extracted = extract_zone_from_coords(&parsed.plots);
        let declared_zone = parsed
            .attrs
            .get("带号")
            .and_then(|d| d.trim().parse::<i32>().ok())
            .filter(|z| (1..=60).contains(z));
        let effective = declared_zone.or(extracted);
        if let Some(zv) = effective {
            zones.push(Some(zv));
        } else if !header_cfg.attr("带号").is_empty() {
            // 两者皆无时回退表单值（后续统一用表单值，此处只用于冲突检测）
            zones.push(None);
        } else {
            return Err(format!(
                "无法确定 {} 的带号（坐标无8位前缀且表单未填写），请手动填写带号",
                txt_path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
            ));
        }
    }
    let mut seen: Vec<i32> = Vec::new();
    for z in zones.iter().flatten() {
        if !seen.contains(z) {
            seen.push(*z);
        }
    }
    if seen.len() > 1 {
        return Err(format!(
            "合并失败：各 TXT 带号不一致（{}），无法合并为同一坐标系，请先统一带号",
            seen.iter().map(|z| z.to_string()).collect::<Vec<_>>().join("/")
        ));
    }

    // 按 TXT 分组构建几何+属性，每组构建后立即 tag 来源路径/名称，再合并
    // （保证 geometry 与 attribute 顺序对齐，且每个 plot 记录正确的源 TXT）
    let mut all_geometries: Vec<SurfaceGeometry> = Vec::new();
    let mut all_attributes: Vec<HashMap<String, String>> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    for txt_path in txt_paths {
        let text = txt::read_text_file(txt_path)?;
        let parsed = txt::parse_txt(&text);
        if parsed.skipped_coords > 0 {
            warnings.push(format!(
                "{}：跳过 {} 行非法坐标/环号",
                txt_path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
                parsed.skipped_coords
            ));
        }
        // 矛盾检测（merge 模式下带号已统一，仅记录矛盾提示）
        if let Some(z) = extract_zone_from_coords(&parsed.plots) {
            if let Some(d) = parsed.attrs.get("带号") {
                if let Ok(dz) = d.trim().parse::<i32>() {
                    if dz != z {
                        warnings.push(format!(
                            "{}：声明带号{}与坐标前缀推断{}不一致（东侧溢出属正常现象），以声明为准",
                            txt_path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
                            dz, z
                        ));
                    }
                }
            }
        }
        let (geos, mut attrs) = plots_to_surfaces_and_attributes(&parsed.plots);
        tag_attrs_with_source(&mut attrs, txt_path, options.keep_lujin, options.keep_mingc);
        all_geometries.extend(geos);
        all_attributes.extend(attrs);
    }
    let mut output_files = Vec::new();
    if options.output_shp {
        let timestamp = chrono::Local::now().format("%Y%m%d_%H%M%S").to_string();
        let filename = format!("merged_output_{}", timestamp);
        // 确定最终带号：提取值优先，否则回退表单值（前面已保证不会两者皆空）
        let final_zone = seen.first().map(|z| z.to_string()).unwrap_or_else(|| header_cfg.attr("带号"));
        let shp_files = shp::write_shapefile_structured(
            output_dir,
            &filename,
            &all_geometries,
            &all_attributes,
            first_crs.as_deref().unwrap_or(&header_cfg.attr("坐标系")),
            &normalized_band_str(first_band.as_deref(), &header_cfg.attr("几度分带")),
            &final_zone,
        )?;
        output_files.extend(shp_files);
        let mut message = format!("已合并输出：{}.shp", filename);
        for w in &warnings {
            message.push_str(&format!("；{}", w));
        }
        Ok(ConvertResult {
            success: true,
            message,
            output_files,
            processed_count: 1,
        })
    } else {
        Ok(ConvertResult {
            success: true,
            message: "未选择 SHP 输出".to_string(),
            output_files,
            processed_count: 0,
        })
    }
}

/// plot_filter 的 uid 集合（(源下标, 源内序号)）；None = 不筛。
/// si 口径：SHP = shp_paths 下标；GDB = gdb_to_sources 产出列表下标（仅含面状+选中图层）。
fn plot_filter_set(options: &ShpToTxtOptions) -> Option<HashSet<(usize, usize)>> {
    options
        .plot_filter
        .as_ref()
        .map(|v| v.iter().map(|p| (p[0], p[1])).collect())
}

/// 地块级筛选：按 (源下标, 源内序号) 集合过滤；筛 0 条报错
fn apply_plot_filter_to_sources(sources: &mut [ImportSource], options: &ShpToTxtOptions) -> Result<(), String> {
    if let Some(set) = plot_filter_set(options) {
        for (si, src) in sources.iter_mut().enumerate() {
            src.plots.retain(|p| set.contains(&(si, p.index_in_source)));
        }
        let total: usize = sources.iter().map(|s| s.plots.len()).sum();
        if total == 0 {
            return Err("筛选结果为空，请调整筛选条件".to_string());
        }
    }
    Ok(())
}

/// 把单个 SHP 文件解析为一个 ImportSource（保留每个地块的完整属性）
fn single_shp_to_source(
    shp_path: &PathBuf,
    field_mapping: &FieldMapping,
    options: &ShpToTxtOptions,
    proj_cfg: Option<&ProjectionConfig>,
) -> Result<ImportSource, String> {
    let (info, features) = shp::read_shp_file_group(shp_path)?;
    let stem = shp_path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "output".to_string());

    // og 投影：采样判大地坐标系，是则对每个 feature 投影（仅大地坐标系输入生效）
    let sample = features
        .first()
        .and_then(|f| f.surface.parts.first())
        .and_then(|p| p.exterior.first())
        .copied();
    let ellipsoid = info
        .crs_info
        .get("c")
        .and_then(|n| projection::Ellipsoid::from_crs_name(n))
        .unwrap_or(projection::Ellipsoid::CGCS2000);
    let proj_apply = match proj_cfg {
        Some(cfg) if sample_is_geodetic(sample, &info.crs_info) => {
            if cfg.zone <= 0 {
                return Err("勾选了输出公里网但未填写带号".to_string());
            }
            true
        }
        _ => false,
    };

    let mut plots = Vec::new();
    for (fi, feat) in features.iter().enumerate() {
        let record = info.field_records.get(fi).cloned().unwrap_or_default();
        let projected;
        let surface: &SurfaceGeometry = if proj_apply {
            projected = project_surface_with_prefix(&feat.surface, proj_cfg.unwrap(), ellipsoid)?;
            &projected
        } else {
            &feat.surface
        };
        let plot_name = resolve_value(&field_mapping.name, "name", &info.field_names, &record);
        let plot_area = resolve_area(&field_mapping.area, field_mapping.area_decimals, surface, &info.field_names, &record);
        let plot_use = resolve_value(&field_mapping.use_field, "use_field", &info.field_names, &record);
        let plot_tfh = resolve_value(&field_mapping.tfh, "tfh", &info.field_names, &record);
        let plot_dlbm = resolve_value(&field_mapping.dlbm, "dlbm", &info.field_names, &record);
        let plot_id = {
            let v = resolve_value(&field_mapping.id, "id", &info.field_names, &record);
            if v.is_empty() { (fi + 1).to_string() } else { v }
        };

        // 完整属性表（用于模式 2 按字段命名）
        let mut attributes = HashMap::new();
        for (idx, fname) in info.field_names.iter().enumerate() {
            if let Some(val) = record.get(idx) {
                attributes.insert(fname.clone(), val.clone());
            }
        }

        plots.push(PlotWithSource {
            plot: build_plot_data(
                surface,
                plot_id,
                plot_name,
                plot_area,
                plot_use,
                plot_tfh,
                plot_dlbm,
                resolve_columns(&field_mapping.columns, surface, &info.field_names, &record),
                options,
            ),
            source_stem: stem.clone(),
            index_in_source: fi,
            attributes,
        });
    }

    apply_point_layout_values(&mut plots, options);

    let (source_zone, source_band) = authoritative_zone_band(&info.crs_info);
    Ok(ImportSource {
        stem,
        plots,
        crs_info: info.crs_info.clone(),
        field_aliases: HashMap::new(),
        field_names: info.field_names.clone(),
        source_zone,
        source_band,
    })
}

/// 把 GDB 解析为多个 ImportSource（每个要素类一个源）
fn gdb_to_sources(
    info: &gdb::GdbFileInfo,
    field_mapping: &FieldMapping,
    options: &ShpToTxtOptions,
    proj_cfg: Option<&ProjectionConfig>,
    selected_layers: Option<&[String]>,
) -> Result<Vec<ImportSource>, String> {
    let gdb_stem = info.name.clone();
    let mut sources = Vec::new();
    let empty_crs: HashMap<String, String> = HashMap::new();
    // srs_wkt（首面状图层几何字段坐标系）解析成 crs_info，供地图视图逐源推带号
    let gdb_crs_info: HashMap<String, String> = info
        .srs_wkt
        .as_deref()
        .map(shp::parse_prj_text)
        .unwrap_or_default();

    for (layer_idx, features) in info.all_features.iter().enumerate() {
        let layer_info = info.layers.get(layer_idx);
        let layer_name = layer_info.map(|l| l.name.as_str()).unwrap_or("");
        let geom_type = layer_info.map(|l| l.geometry_type.as_str()).unwrap_or("");
        // 本图层自身 CRS（多图层可能各不相同），权威带号与椭球都从本层取
        let layer_crs: HashMap<String, String> = layer_info
            .map(|li| li.crs_info.clone())
            .filter(|m| !m.is_empty())
            .unwrap_or_else(|| gdb_crs_info.clone());
        let ellipsoid = layer_crs
            .get("c")
            .and_then(|n| projection::Ellipsoid::from_crs_name(n))
            .unwrap_or(projection::Ellipsoid::CGCS2000);

        // 仅处理面状图层（导入时已过滤，这里兜底防止漏网）
        if !is_polygon_geometry_type(geom_type) {
            continue;
        }

        if let Some(sel) = selected_layers {
            if !sel.is_empty() && !sel.iter().any(|n| n == layer_name) {
                continue;
            }
        }

        // og 投影：采样本图层首个点判大地坐标系（是则投影，仅大地坐标系输入生效）
        let sample = features
            .first()
            .and_then(|f| f.surface.parts.first())
            .and_then(|p| p.exterior.first())
            .copied();
        let proj_apply = match proj_cfg {
            Some(cfg) if sample_is_geodetic(sample, &empty_crs) => {
                if cfg.zone <= 0 {
                    return Err("勾选了输出公里网但未填写带号".to_string());
                }
                true
            }
            _ => false,
        };

        let stem = format!("{}_{}", gdb_stem, layer_name);
        let mut plots = Vec::new();
        for (fi, feat) in features.iter().enumerate() {
            let projected;
            let surface: &SurfaceGeometry = if proj_apply {
                projected = project_surface_with_prefix(&feat.surface, proj_cfg.unwrap(), ellipsoid)?;
                &projected
            } else {
                &feat.surface
            };
            let plot_name = resolve_value_map(&field_mapping.name, "name", &feat.attributes);
            let plot_area = resolve_area_map(&field_mapping.area, field_mapping.area_decimals, surface, &feat.attributes);
            let plot_use = resolve_value_map(&field_mapping.use_field, "use_field", &feat.attributes);
            let plot_tfh = resolve_value_map(&field_mapping.tfh, "tfh", &feat.attributes);
            let plot_dlbm = resolve_value_map(&field_mapping.dlbm, "dlbm", &feat.attributes);
            let plot_id = {
                let v = resolve_value_map(&field_mapping.id, "id", &feat.attributes);
                if v.is_empty() { (fi + 1).to_string() } else { v }
            };

            plots.push(PlotWithSource {
                plot: build_plot_data(
                    surface,
                    plot_id,
                    plot_name,
                    plot_area,
                    plot_use,
                    plot_tfh,
                    plot_dlbm,
                    resolve_columns_map(&field_mapping.columns, surface, &feat.attributes),
                    options,
                ),
                source_stem: stem.clone(),
                index_in_source: fi,
                attributes: feat.attributes.clone(),
            });
        }
        let mut aliases = HashMap::new();
        if let Some(li) = layer_info {
            for (k, v) in &li.field_aliases {
                aliases.insert(k.clone(), v.clone());
            }
        }
        let field_names = layer_info.map(|li| li.field_names.clone()).unwrap_or_default();
        // GDB 层按 OBJECTID 升序排序（属性表展示顺序 = 导出顺序），重排序号保持口径一致
        plots.sort_by(|a, b| {
            let ka = a.attributes.get("OBJECTID").and_then(|v| v.trim().parse::<i64>().ok());
            let kb = b.attributes.get("OBJECTID").and_then(|v| v.trim().parse::<i64>().ok());
            match (ka, kb) {
                (Some(x), Some(y)) => x.cmp(&y),
                _ => std::cmp::Ordering::Equal,
            }
        });
        for (i, pws) in plots.iter_mut().enumerate() {
            pws.index_in_source = i;
        }
        apply_point_layout_values(&mut plots, options);
        let (source_zone, source_band) = authoritative_zone_band(&layer_crs);
        sources.push(ImportSource {
            stem,
            plots,
            crs_info: layer_crs,
            field_aliases: aliases,
            field_names,
            source_zone,
            source_band,
        });
    }

    // 用户勾选顺序 = 「导入软件的第一个图层」语义：src 带号推断/表头自动填都跟
    // 随勾选的第一个图层，因此 sources 按勾选顺序重排（未列出的保持库内顺序垫底）
    if let Some(sel) = selected_layers {
        if !sel.is_empty() {
            sources.sort_by_key(|s| {
                sel.iter()
                    .position(|n| s.stem.ends_with(&format!("_{}", n)))
                    .unwrap_or(usize::MAX)
            });
        }
    }

    Ok(sources)
}

fn build_plot_data(
    surface: &SurfaceGeometry,
    plot_id: String,
    plot_name: String,
    plot_area: String,
    plot_use: String,
    plot_tfh: String,
    plot_dlbm: String,
    fields: Vec<(String, String)>,
    options: &ShpToTxtOptions,
) -> txt::PlotData {
    // 默认 (ox=false) 输出标准 (Y,X)（北坐标在前，与 TXT→SHP 认定的输入顺序一致，保证往返）；
    // 勾选 ox 时输出 (X,Y)（东坐标在前，标反）。取反是因为 swap_xy=true 才执行 xy_to_yx 交换。
    let rings = surface_to_indexed_rings(surface, options.on, options.oo, !options.ox);
    let coords = rings.iter().flat_map(|ring| ring.coords.iter().copied()).collect::<Vec<_>>();

    // 高级字段模式（fields 非空）：按语义名回填 6 槽位，供 DKBH/解析日志等旧消费者使用。
    // 此时忽略简单模式传入的 6 槽位值（前端 columns 非空即高级模式）。
    let (plot_id, plot_name, plot_area, plot_use, plot_tfh, plot_dlbm, mut geom_type) =
        if fields.is_empty() {
            (plot_id, plot_name, plot_area, plot_use, plot_tfh, plot_dlbm, "面".to_string())
        } else {
            let find = |names: &[&str]| {
                fields
                    .iter()
                    .find(|(n, _)| names.contains(&n.as_str()))
                    .map(|(_, v)| v.clone())
                    .unwrap_or_default()
            };
            (
                find(&["图斑编号", "地块编号"]),
                find(&["地块名称"]),
                find(&["图斑面积", "地块面积"]),
                find(&["地块用途"]),
                find(&["图幅号"]),
                find(&["地类"]),
                find(&["图形属性"]),
            )
        };
    if geom_type.is_empty() {
        geom_type = "面".to_string();
    }

    txt::PlotData {
        point_count: coords.len() as u32,
        area: plot_area,
        fid: plot_id,
        name: plot_name,
        geom_type,
        tfh: plot_tfh,
        use_field: plot_use,
        dlbm: plot_dlbm,
        coords,
        rings,
        fields,
        custom_values: HashMap::new(),
        // 埋桩与自定义字段值由 apply_point_layout_values 在源构建阶段回填
        stake: String::new(),
    }
}

/// 给一批属性行注入来源 TXT 路径/名称（按勾选状态）。
/// keep_lujin → 每行插入 "LUJIN" = 源 TXT 完整路径
/// keep_mingc → 每行插入 "MINGC" = 源 TXT 文件名（带 .txt）
fn tag_attrs_with_source(
    attributes: &mut [HashMap<String, String>],
    txt_path: &std::path::Path,
    keep_lujin: bool,
    keep_mingc: bool,
) {
    if keep_lujin {
        let p = txt_path.to_string_lossy().to_string();
        for a in attributes.iter_mut() {
            a.insert("LUJIN".to_string(), p.clone());
        }
    }
    if keep_mingc {
        let n = txt_path
            .file_name()
            .map(|f| f.to_string_lossy().to_string())
            .unwrap_or_default();
        for a in attributes.iter_mut() {
            a.insert("MINGC".to_string(), n.clone());
        }
    }
}

/// 标准 8 字段元数据行（旧格式）的字段名序列——TXT→SHP 时与之完全一致才走 6 拼音键输出
const STANDARD_META_FIELDS: [&str; 8] = [
    "坐标点个数",
    "地块面积",
    "地块编号",
    "地块名称",
    "图形属性",
    "图幅号",
    "地块用途",
    "地类",
];

fn plots_to_surfaces_and_attributes(
    plots: &[txt::PlotData],
) -> (Vec<SurfaceGeometry>, Vec<HashMap<String, String>>) {
    let mut geometries = Vec::new();
    let mut attributes = Vec::new();

    for plot in plots {
        let surface = if plot.rings.is_empty() {
            indexed_rings_to_surface(&[crate::geometry::IndexedRing {
                part_index: 1,
                coords: plot.coords.clone(),
            }])
        } else {
            indexed_rings_to_surface(&plot.rings)
        };
        if !surface.parts.is_empty() {
            geometries.push(surface);

            // 字段序列与标准 8 字段完全一致（或旧格式 fields 为空）→ 拼音键；
            // 否则（如 12 字段补充耕地格式）→ FIELD1~FIELDn 全字段（按元数据行顺序）
            let is_standard = plot.fields.is_empty()
                || plot
                    .fields
                    .iter()
                    .map(|(n, _)| n.as_str())
                    .eq(STANDARD_META_FIELDS.iter().copied());
            let mut attr = HashMap::new();
            if is_standard {
                attr.insert("DKMC".to_string(), plot.name.clone());
                attr.insert("DKBH".to_string(), plot.fid.clone());
                attr.insert("MJ".to_string(), plot.area.clone());
                attr.insert("DKYT".to_string(), plot.use_field.clone());
                attr.insert("TFH".to_string(), plot.tfh.clone());
                attr.insert("DLBM".to_string(), plot.dlbm.clone());
            } else {
                for (idx, (_, v)) in plot.fields.iter().enumerate() {
                    attr.insert(format!("FIELD{}", idx + 1), v.clone());
                }
            }
            attributes.push(attr);
        }
    }

    (geometries, attributes)
}

// ═══ 统一字段映射解析 ═══

/// 各字段对应的占位文字
fn field_placeholder(field_key: &str) -> &'static str {
    match field_key {
        "name" => "DKMC",
        "id" => "DKBH",
        "area" => "MJ",
        "use_field" => "DKYT",
        "tfh" => "TFH",
        "dlbm" => "DLBM",
        _ => "",
    }
}

/// 高级字段模式：输出字段名 → 占位文字（前端 ADV_PLACEHOLDER 的 Rust 镜像，双端同步维护）
fn adv_placeholder(field_name: &str) -> &'static str {
    match field_name {
        "地块名称" => "DKMC",
        "地块编号" | "图斑编号" => "DKBH",
        "地块面积" | "图斑面积" => "MJ",
        "地块用途" => "DKYT",
        "图幅号" => "TFH",
        "地类" => "DLBM",
        _ => "",
    }
}

/// 解析字段值（SHP 版，index 查找）
fn resolve_value(
    mapping: &str,
    field_key: &str,
    field_names: &[String],
    record: &[String],
) -> String {
    match mapping {
        "" => String::new(),
        "__placeholder__" => field_placeholder(field_key).to_string(),
        other => {
            if let Some(pos) = field_names.iter().position(|n| n == other) {
                if pos < record.len() {
                    return record[pos].clone();
                }
            }
            String::new()
        }
    }
}

/// 解析字段值（GDB 版，HashMap 查找）
fn resolve_value_map(
    mapping: &str,
    field_key: &str,
    attrs: &HashMap<String, String>,
) -> String {
    match mapping {
        "" => String::new(),
        "__placeholder__" => field_placeholder(field_key).to_string(),
        other => attrs.get(other).cloned().unwrap_or_default(),
    }
}

/// 从 SurfaceGeometry 计算多边形面积（外环面积 - 孔面积），单位：平方米
fn calculate_area_from_surface(surface: &SurfaceGeometry) -> f64 {
    let mut total = 0.0f64;
    for part in &surface.parts {
        total += crate::geometry::signed_area(&part.exterior).abs();
        for hole in &part.holes {
            total -= crate::geometry::signed_area(hole).abs();
        }
    }
    total.abs()
}

fn automatic_area_factor(source: &str) -> Option<f64> {
    match source {
        "__area_sqm__" => Some(1.0),
        "__area_mu__" => Some(0.0015),
        "__area_ha__" => Some(0.0001),
        "__area_km2__" => Some(0.000001),
        _ => None,
    }
}

fn format_automatic_area(source: &str, decimals: Option<u32>, surface: &SurfaceGeometry) -> String {
    format_area_value(source, decimals, calculate_area_from_surface(surface) * automatic_area_factor(source).unwrap_or(1.0))
}

fn format_area_value(source: &str, decimals: Option<u32>, value: f64) -> String {
    let decimals = decimals.unwrap_or(if source == "__area_sqm__" { 2 } else { 4 }).min(6);
    let scale = 10_f64.powi(decimals as i32);
    format!("{:.*}", decimals as usize, (value * scale).round() / scale)
}

/// 投影后的净面积（外环减孔）：环按 (Y,X) 或 (X,Y) 存储只影响符号，取绝对值即可。
fn plot_area_from_rings(plot: &txt::PlotData) -> f64 {
    let sum: f64 = plot
        .rings
        .iter()
        .map(|ring| crate::geometry::signed_area(&ring.coords))
        .sum();
    sum.abs()
}

/// 动态投影后重算自动面积列；源字段直接映射的面积不动。
fn recompute_auto_areas(sources: &mut [ImportSource], field_mapping: &FieldMapping) {
    for src in sources.iter_mut() {
        for pws in src.plots.iter_mut() {
            let area = plot_area_from_rings(&pws.plot);
            if !field_mapping.columns.is_empty() {
                for (col, (_, val)) in field_mapping.columns.iter().zip(pws.plot.fields.iter_mut()) {
                    if let Some(factor) = automatic_area_factor(&col.source) {
                        *val = format_area_value(&col.source, col.area_decimals, area * factor);
                    }
                }
                if let Some((_, v)) = pws
                    .plot
                    .fields
                    .iter()
                    .find(|(n, _)| n == "图斑面积" || n == "地块面积")
                {
                    pws.plot.area = v.clone();
                }
            } else if let Some(factor) = automatic_area_factor(&field_mapping.area) {
                pws.plot.area = format_area_value(&field_mapping.area, field_mapping.area_decimals, area * factor);
            }
        }
    }
}

/// 解析面积值（SHP 版，含自动计算）
fn resolve_area(
    mapping: &str,
    decimals: Option<u32>,
    surface: &SurfaceGeometry,
    field_names: &[String],
    record: &[String],
) -> String {
    match mapping {
        "" => String::new(),
        "__placeholder__" => "MJ".to_string(),
        auto if automatic_area_factor(auto).is_some() => format_automatic_area(auto, decimals, surface),
        other => resolve_value(other, "area", field_names, record),
    }
}

/// 解析面积值（GDB 版，含自动计算）
fn resolve_area_map(
    mapping: &str,
    decimals: Option<u32>,
    surface: &SurfaceGeometry,
    attrs: &HashMap<String, String>,
) -> String {
    match mapping {
        "" => String::new(),
        "__placeholder__" => "MJ".to_string(),
        auto if automatic_area_factor(auto).is_some() => format_automatic_area(auto, decimals, surface),
        other => resolve_value_map(other, "area", attrs),
    }
}

/// 高级字段模式：按列配置解析出有序 (字段名, 值) 列表（SHP 版）。
/// "__count__" 填 "0" 占位，真正的点数由 generate_txt 按 rings 重算（单一事实源）。
fn resolve_columns(
    columns: &[FieldColumn],
    surface: &SurfaceGeometry,
    field_names: &[String],
    record: &[String],
) -> Vec<(String, String)> {
    columns
        .iter()
        .map(|col| {
            let val = match col.source.as_str() {
                "" => String::new(),
                "__placeholder__" => adv_placeholder(&col.name).to_string(),
                "__count__" => COUNT_SENTINEL.to_string(),
                "__geom__" => "面".to_string(),
                auto if automatic_area_factor(auto).is_some() => format_automatic_area(auto, col.area_decimals, surface),
                other => resolve_value(other, "", field_names, record),
            };
            (col.name.clone(), val)
        })
        .collect()
}

/// 高级字段模式：按列配置解析出有序 (字段名, 值) 列表（GDB 版）
fn resolve_columns_map(
    columns: &[FieldColumn],
    surface: &SurfaceGeometry,
    attrs: &HashMap<String, String>,
) -> Vec<(String, String)> {
    columns
        .iter()
        .map(|col| {
            let val = match col.source.as_str() {
                "" => String::new(),
                "__placeholder__" => adv_placeholder(&col.name).to_string(),
                "__count__" => COUNT_SENTINEL.to_string(),
                "__geom__" => "面".to_string(),
                auto if automatic_area_factor(auto).is_some() => format_automatic_area(auto, col.area_decimals, surface),
                other => resolve_value_map(other, "", attrs),
            };
            (col.name.clone(), val)
        })
        .collect()
}
/// TXT 分带值规范化："3"/"6"/"3°带"/"6°带" → "3"/"6"；无法识别返回空。
/// TXT→SHP 写 PRJ 时 band 必须是数字（write_prj 解析失败会默认 3°，"6°带"直传会错）。
fn normalized_band_str(txt_band: Option<&str>, header_band: &str) -> String {
    let norm = |s: &str| {
        let t = s.trim().trim_end_matches("°带").trim();
        if t == "3" || t == "6" { t.to_string() } else { String::new() }
    };
    if let Some(t) = txt_band {
        let n = norm(t);
        if !n.is_empty() {
            return n;
        }
    }
    let n = norm(header_band);
    if n.is_empty() { "3".to_string() } else { n }
}

/// TXT 自带的坐标系声明优先于表单表头（与带号判定口径一致）。
fn txt_crs(parsed: &txt::TxtParseResult, header_cfg: &HeaderConfig) -> String {
    parsed
        .attrs
        .get("坐标系")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| header_cfg.attr("坐标系"))
}

/// TXT→SHP 带号判定：TXT 声明 > 坐标前缀推断 > 表单值 > None（跳过）。
/// 37 带东侧点 x 溢出到下一百万块（前缀≠带号），声明值由导出方按数据真实带号写定视为权威。
pub fn resolve_txt_zone(
    extracted: Option<i32>,
    declared: Option<&str>,
    header_band: &str,
    stem_for_log: &str,
    warnings: &mut Vec<String>,
) -> Option<String> {
    let declared_zone = declared
        .and_then(|d| d.trim().parse::<i32>().ok())
        .filter(|z| (1..=60).contains(z));
    match declared_zone {
        Some(dz) => {
            if let Some(z) = extracted {
                if z as i32 != dz {
                    warnings.push(format!(
                        "{}：声明带号{}与坐标前缀推断{}不一致（东侧溢出属正常现象），以声明为准",
                        stem_for_log, dz, z
                    ));
                }
            }
            Some(dz.to_string())
        }
        None => {
            if let Some(z) = extracted {
                return Some(z.to_string());
            }
            let fz = header_band.trim();
            if fz.is_empty() { None } else { Some(fz.to_string()) }
        }
    }
}

/// 从坐标点列表中提取高斯-克吕格带号。
/// 扫描所有地块的所有点，找第一个整数部分为 8 位的 X 值（东坐标），
/// 取其前两位作为带号，若前两位落在 13-45 区间则返回，否则继续扫描。
/// 全部不合法返回 None，交由调用方回退。
pub fn extract_zone_from_coords(plots: &[txt::PlotData]) -> Option<i32> {
    for plot in plots {
        // coords 存储为 (y, x) = (northing, easting)，x 在第二位
        for &(_, x) in &plot.coords {
            let abs_x = x.abs();
            if abs_x >= 10_000_000.0 && abs_x < 100_000_000.0 {
                let prefix = (abs_x / 1_000_000.0) as i32;
                if (13..=45).contains(&prefix) {
                    return Some(prefix);
                }
            }
            // 同时检查 rings 里的坐标（多部件情况）
        }
        // rings 与 coords 内容重叠（parse 时同时填入），上面已遍历 coords 即可
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::txt::PlotData;

    #[test]
    fn area_mapping_preserves_source_values_and_gdb_columns_have_independent_precision() {
        let surface = SurfaceGeometry { parts: vec![crate::geometry::PolygonPart {
            exterior: vec![(0.0,0.0),(100.0,0.0),(100.0,100.0),(0.0,100.0)], holes: vec![],
        }] };
        let attrs = HashMap::from([("MJ".to_string(), "001.230000".to_string())]);
        let columns = vec![
            FieldColumn { name:"平方米".into(), source:"__area_sqm__".into(), area_decimals:Some(0) },
            FieldColumn { name:"亩".into(), source:"__area_mu__".into(), area_decimals:Some(6) },
            FieldColumn { name:"源面积".into(), source:"MJ".into(), area_decimals:Some(0) },
        ];
        assert_eq!(resolve_columns_map(&columns,&surface,&attrs),vec![
            ("平方米".into(),"10000".into()),("亩".into(),"15.000000".into()),("源面积".into(),"001.230000".into())
        ]);
        assert_eq!(resolve_area_map("MJ",Some(0),&surface,&attrs),"001.230000");
        assert_eq!(resolve_area("MJ",Some(0),&surface,&["MJ".into()],&["001.230000".into()]),"001.230000");
    }

    fn plot_with_coords(coords: Vec<(f64, f64)>) -> PlotData {
        PlotData {
            point_count: coords.len() as u32,
            area: String::new(),
            fid: String::new(),
            name: String::new(),
            geom_type: "面".to_string(),
            tfh: String::new(),
            use_field: String::new(),
            dlbm: String::new(),
            coords,
            rings: Vec::new(),
            fields: Vec::new(),
            stake: String::new(),
            custom_values: HashMap::new(),
        }
    }

    #[test]
    fn extract_zone_8digit_prefix() {
        // 38378508 -> 前两位 38
        let p = plot_with_coords(vec![(2585776.157, 38378508.034)]);
        assert_eq!(extract_zone_from_coords(&[p]), Some(38));
    }

    #[test]
    fn extract_zone_6digit_natural_value() {
        // 6位自然值，无带号前缀 -> None
        let p = plot_with_coords(vec![(3000000.0, 450000.123)]);
        assert_eq!(extract_zone_from_coords(&[p]), None);
    }

    #[test]
    fn extract_zone_out_of_range_prefix() {
        // 05xxxxxx -> 前两位 05，不在 13-45 范围 -> None
        let p = plot_with_coords(vec![(1000000.0, 5000000.0)]);
        assert_eq!(extract_zone_from_coords(&[p]), None);
    }

    #[test]
    fn extract_zone_empty_coords() {
        let p = plot_with_coords(vec![]);
        assert_eq!(extract_zone_from_coords(&[p]), None);
    }

    #[test]
    fn extract_zone_skips_invalid_finds_valid() {
        // 第一个点 6 位不合法，第二个点 8 位合法 -> 返回第二个的带号
        let p = plot_with_coords(vec![(3000000.0, 450000.0), (2585776.0, 39378508.0)]);
        assert_eq!(extract_zone_from_coords(&[p]), Some(39));
    }

    #[test]
    fn extract_zone_negative_x() {
        // 负坐标取绝对值后判断（理论上东坐标不应为负，但防御性测试）
        let p = plot_with_coords(vec![(-1000000.0, -38378508.0)]);
        assert_eq!(extract_zone_from_coords(&[p]), Some(38));
    }
}
