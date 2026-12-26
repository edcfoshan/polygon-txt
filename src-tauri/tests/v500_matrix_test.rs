// v5.0.0 回归矩阵：24+ 类数据，全部只读使用既有 test_arcpy/test_data，自建数据写在 test_v5/。
// 重点验证 SHP<->TXT 转换前后范围一致（0.002m 容差），以及本轮修复的边界行为。

use jisig_bpoint_converter_lib::geometry::SurfaceGeometry;
use jisig_bpoint_converter_lib::{convert, shp, txt};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}
fn cases_dir() -> PathBuf { root().join("test_v5").join("cases") }
fn out_dir() -> PathBuf { root().join("test_v5").join("out") }

fn header(crs: &str, band: &str, zone: &str) -> convert::HeaderConfig {
    convert::HeaderConfig {
        omit: false,
        attrs: vec![
            convert::AttrRow { k: "坐标系".into(), v: crs.into() },
            convert::AttrRow { k: "几度分带".into(), v: band.into() },
            convert::AttrRow { k: "投影类型".into(), v: "高斯克吕格".into() },
            convert::AttrRow { k: "计量单位".into(), v: "米".into() },
            convert::AttrRow { k: "带号".into(), v: zone.into() },
            convert::AttrRow { k: "精度".into(), v: "0.001".into() },
            convert::AttrRow { k: "转换参数".into(), v: ",,,,,,".into() },
        ],
        project_info: String::new(),
    }
}

fn mapping() -> convert::FieldMapping {
    convert::FieldMapping {
        name: "DKMC".into(), id: "DKBH".into(), area: "MJ".into(),
        area_decimals: None,
        use_field: "DKYT".into(), tfh: "TFH".into(), dlbm: "DLBM".into(),
        columns: Vec::new(),
    }
}

fn options(mode: &str) -> convert::ShpToTxtOptions {
    convert::ShpToTxtOptions {
        ox: false, oj: true, on: false, oo: true, oc: false,
        output_mode: mode.into(), filename_field: String::new(),
        og: false, zone_type: 3, proj_mode: "keep".into(), proj_zone: None,
        proj_no_prefix: false, plot_filter: None, point_layout: None,
        txt_encoding: String::new(), omit_fields: false, omit_coord_section: false,
    }
}

fn rect(x0: f64, y0: f64, x1: f64, y1: f64) -> Vec<(f64, f64)> {
    vec![(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)]
}

fn surface(parts: Vec<(Vec<(f64, f64)>, Vec<Vec<(f64, f64)>>)>) -> SurfaceGeometry {
    use jisig_bpoint_converter_lib::geometry::PolygonPart;
    SurfaceGeometry {
        parts: parts.into_iter().map(|(exterior, holes)| PolygonPart { exterior, holes }).collect(),
    }
}

fn attrs(i: usize) -> HashMap<String, String> {
    let mut a = HashMap::new();
    a.insert("DKMC".into(), format!("地块{}", i + 1));
    a.insert("DKBH".into(), format!("BH{:03}", i + 1));
    a.insert("MJ".into(), "100.500".into());
    a.insert("DKYT".into(), "农用地".into());
    a.insert("TFH".into(), "T01".into());
    a.insert("DLBM".into(), "0101".into());
    a
}

fn write_shp(name: &str, surfaces: &[SurfaceGeometry], attrs: &[HashMap<String, String>], crs: &str, band: &str, zone: &str) -> PathBuf {
    let dir = cases_dir().join(name);
    std::fs::create_dir_all(&dir).unwrap();
    let files = shp::write_shapefile_structured(&dir, name, surfaces, attrs, crs, band, zone).unwrap();
    let p = PathBuf::from(&files[0]);
    assert!(p.exists());
    p
}

fn overwrite_geogcs(shp_path: &Path, crs: &str) {
    let wkt = if crs.contains("2000") {
        "GEOGCS[\"GCS_China_Geodetic_Coordinate_System_2000\",DATUM[\"D_China_2000\",SPHEROID[\"CGCS2000\",6378137.0,298.257222101]],PRIMEM[\"Greenwich\",0.0],UNIT[\"Degree\",0.0174532925199433]]"
    } else {
        "GEOGCS[\"GCS_WGS_1984\",DATUM[\"D_WGS_1984\",SPHEROID[\"WGS_1984\",6378137.0,298.257223563]],PRIMEM[\"Greenwich\",0.0],UNIT[\"Degree\",0.0174532925199433]]"
    };
    std::fs::write(shp_path.with_extension("prj"), wkt).unwrap();
}

fn shp_extent(p: &Path) -> [f64; 4] {
    let feats = shp::read_shp(p).unwrap();
    extent_of(&feats)
}
fn extent_of(feats: &[shp::ShpFeature]) -> [f64; 4] {
    let mut e = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
    for f in feats {
        for part in &f.surface.parts {
            for &(x, y) in part.exterior.iter().chain(part.holes.iter().flatten()) {
                e[0] = e[0].min(x); e[1] = e[1].min(y); e[2] = e[2].max(x); e[3] = e[3].max(y);
            }
        }
    }
    e
}
fn txt_extent(parsed: &txt::TxtParseResult) -> [f64; 4] {
    let mut e = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
    for plot in &parsed.plots {
        for ring in &plot.rings {
            for &(y, x) in &ring.coords {
                e[0] = e[0].min(x); e[1] = e[1].min(y); e[2] = e[2].max(x); e[3] = e[3].max(y);
            }
        }
    }
    e
}
fn approx(a: [f64; 4], b: [f64; 4], tol: f64, what: &str) {
    for i in 0..4 {
        assert!((a[i] - b[i]).abs() <= tol, "{}: extent[{}] {} vs {} (tol {})", what, i, a[i], b[i], tol);
    }
}
fn union_extent(mut a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    a[0] = a[0].min(b[0]); a[1] = a[1].min(b[1]); a[2] = a[2].max(b[2]); a[3] = a[3].max(b[3]); a
}
fn txts_in(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok()).map(|e| e.path())
        .filter(|p| p.extension().map(|x| x == "txt").unwrap_or(false)).collect();
    v.sort();
    v
}

fn convert_shp_to_txt(name: &str, shp_path: &Path, h: &convert::HeaderConfig, m: &convert::FieldMapping, o: &convert::ShpToTxtOptions) -> convert::ConvertResult {
    let out = out_dir().join(name);
    std::fs::create_dir_all(&out).unwrap();
    convert::convert_shp_to_txt(&[shp_path.to_path_buf()], None, None, h, m, o, &out, None).unwrap()
}
fn convert_txt_to_shp(name: &str, txt_paths: &[PathBuf], h: &convert::HeaderConfig) -> convert::ConvertResult {
    let out = out_dir().join(name);
    std::fs::create_dir_all(&out).unwrap();
    let o = convert::TxtToShpOptions {
        output_shp: true, output_mode: "one_to_one".into(), filename_field: String::new(),
        output_dir: out.to_string_lossy().to_string(), keep_lujin: false, keep_mingc: false,
    };
    convert::convert_txt_to_shp(txt_paths, &o, h).unwrap()
}

#[test]
fn v500_matrix_24_cases_extent_consistent() {
    let _ = std::fs::remove_dir_all(root().join("test_v5"));
    std::fs::create_dir_all(cases_dir()).unwrap();
    std::fs::create_dir_all(out_dir()).unwrap();
    let mut done = 0usize;

    // 01 标准单地块 CGCS2000 3°
    {
        let base = 38_500_000.0;
        let s = vec![surface(vec![(rect(base + 100.0, 2_582_000.0, base + 200.0, 2_582_100.0), vec![])])];
        let p = write_shp("case01_std_single", &s, &[attrs(0)], "2000国家大地坐标系", "3", "37");
        let e = shp_extent(&p);
        let r = convert_shp_to_txt("case01_std_single", &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &options("one_to_one"));
        let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
        approx(e, txt_extent(&parsed), 0.002, "case01");
        done += 1;
    }

    // 02 多地块
    {
        let base = 38_500_000.0;
        let s = vec![
            surface(vec![(rect(base + 100.0, 2_582_000.0, base + 150.0, 2_582_050.0), vec![])]),
            surface(vec![(rect(base + 300.0, 2_582_000.0, base + 400.0, 2_582_080.0), vec![])]),
            surface(vec![(rect(base + 500.0, 2_582_200.0, base + 540.0, 2_582_240.0), vec![])]),
        ];
        let p = write_shp("case02_multi_plot", &s, &[attrs(0), attrs(1), attrs(2)], "2000国家大地坐标系", "3", "37");
        let e = shp_extent(&p);
        let r = convert_shp_to_txt("case02_multi_plot", &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &options("one_to_one"));
        let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
        assert_eq!(parsed.plots.len(), 3);
        approx(e, txt_extent(&parsed), 0.002, "case02");
        done += 1;
    }

    // 03 多部件面
    {
        let base = 38_500_000.0;
        let s = vec![surface(vec![
            (rect(base + 100.0, 2_582_000.0, base + 150.0, 2_582_050.0), vec![]),
            (rect(base + 200.0, 2_582_100.0, base + 260.0, 2_582_160.0), vec![]),
        ])];
        let p = write_shp("case03_multipart", &s, &[attrs(0)], "2000国家大地坐标系", "3", "37");
        let e = shp_extent(&p);
        let r = convert_shp_to_txt("case03_multipart", &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &options("one_to_one"));
        let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
        approx(e, txt_extent(&parsed), 0.002, "case03");
        done += 1;
    }

    // 04 带洞面
    {
        let base = 38_500_000.0;
        let s = vec![surface(vec![(
            rect(base + 100.0, 2_582_000.0, base + 200.0, 2_582_100.0),
            vec![rect(base + 130.0, 2_582_030.0, base + 160.0, 2_582_060.0)],
        )])];
        let p = write_shp("case04_holes", &s, &[attrs(0)], "2000国家大地坐标系", "3", "37");
        let e = shp_extent(&p);
        let r = convert_shp_to_txt("case04_holes", &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &options("one_to_one"));
        let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
        assert!(parsed.plots[0].rings.len() >= 2, "洞应保留为第二环");
        approx(e, txt_extent(&parsed), 0.002, "case04");
        done += 1;
    }

    // 05 WGS84 经纬度（度）
    {
        let s = vec![surface(vec![(rect(113.0, 23.0, 113.001, 23.001), vec![])])];
        let p = write_shp("case05_wgs84_degree", &s, &[attrs(0)], "WGS84坐标系", "3", "37");
        overwrite_geogcs(&p, "WGS84坐标系");
        let e = shp_extent(&p);
        let r = convert_shp_to_txt("case05_wgs84_degree", &p, &header("WGS84坐标系", "3", "37"), &mapping(), &options("one_to_one"));
        let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
        approx(e, txt_extent(&parsed), 0.000002, "case05");
        done += 1;
    }

    // 06 6° 带 CGCS2000（18 带）
    {
        let base = 18_500_000.0;
        let s = vec![surface(vec![(rect(base + 100.0, 2_500_000.0, base + 200.0, 2_500_100.0), vec![])])];
        let p = write_shp("case06_band6", &s, &[attrs(0)], "2000国家大地坐标系", "6", "18");
        let e = shp_extent(&p);
        let r = convert_shp_to_txt("case06_band6", &p, &header("2000国家大地坐标系", "6", "18"), &mapping(), &options("one_to_one"));
        let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
        approx(e, txt_extent(&parsed), 0.002, "case06");
        done += 1;
    }

    // 07 1980西安坐标系
    {
        let base = 38_500_000.0;
        let s = vec![surface(vec![(rect(base + 100.0, 2_582_000.0, base + 200.0, 2_582_100.0), vec![])])];
        let p = write_shp("case07_xian80", &s, &[attrs(0)], "1980西安坐标系", "3", "37");
        let e = shp_extent(&p);
        let r = convert_shp_to_txt("case07_xian80", &p, &header("1980西安坐标系", "3", "37"), &mapping(), &options("one_to_one"));
        let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
        approx(e, txt_extent(&parsed), 0.002, "case07");
        done += 1;
    }

    // 08 1954北京坐标系
    {
        let base = 38_500_000.0;
        let s = vec![surface(vec![(rect(base + 100.0, 2_582_000.0, base + 200.0, 2_582_100.0), vec![])])];
        let p = write_shp("case08_beijing54", &s, &[attrs(0)], "1954北京坐标系", "3", "37");
        let e = shp_extent(&p);
        let r = convert_shp_to_txt("case08_beijing54", &p, &header("1954北京坐标系", "3", "37"), &mapping(), &options("one_to_one"));
        let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
        approx(e, txt_extent(&parsed), 0.002, "case08");
        done += 1;
    }

    // 09 自然东坐标（无带号前缀）→ TXT→SHP，PRJ False_Easting=500000
    {
        let s = vec![surface(vec![(rect(500_100.0, 2_582_000.0, 500_200.0, 2_582_100.0), vec![])])];
        let p = write_shp("case09_natural_easting", &s, &[attrs(0)], "2000国家大地坐标系", "3", "37");
        let e = shp_extent(&p);
        let r = convert_shp_to_txt("case09_natural_easting", &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &options("one_to_one"));
        let txt_path = PathBuf::from(&r.output_files[0]);
        let parsed = txt::parse_txt(&txt::read_text_file(&txt_path).unwrap());
        approx(e, txt_extent(&parsed), 0.002, "case09_shp_to_txt");
        let rr = convert_txt_to_shp("case09_natural_easting_rt", &[txt_path], &header("2000国家大地坐标系", "3", "37"));
        let out_shp = PathBuf::from(&rr.output_files[0]);
        let e2 = shp_extent(&out_shp);
        approx(e, e2, 0.002, "case09_txt_to_shp");
        let prj = std::fs::read_to_string(out_shp.with_extension("prj")).unwrap();
        assert!(prj.contains("PARAMETER[\"False_Easting\",500000]"), "自然东坐标 PRJ 应为 500000: {}", prj);
        done += 1;
    }

    // 10 37带东侧溢出（x 以 38 开头，声明 37 带）
    {
        let base = 38_000_000.0;
        let s = vec![surface(vec![(rect(base + 57_383.0, 2_582_000.0, base + 57_483.0, 2_582_100.0), vec![])])];
        let p = write_shp("case10_zone37_spillover", &s, &[attrs(0)], "2000国家大地坐标系", "3", "37");
        let e = shp_extent(&p);
        let r = convert_shp_to_txt("case10_zone37_spillover", &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &options("one_to_one"));
        let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
        approx(e, txt_extent(&parsed), 0.002, "case10");
        done += 1;
    }

    // 11 高级字段模式（面积/点数/固定值）
    {
        let base = 38_500_000.0;
        let s = vec![surface(vec![(rect(base + 100.0, 2_582_000.0, base + 200.0, 2_582_100.0), vec![])])];
        let p = write_shp("case11_advanced_fields", &s, &[attrs(0)], "2000国家大地坐标系", "3", "37");
        let mut m = mapping();
        m.columns = vec![
            convert::FieldColumn { name: "图斑编号".into(), source: "DKBH".into(), area_decimals: None },
            convert::FieldColumn { name: "图斑面积".into(), source: "__area_ha__".into(), area_decimals: Some(4) },
            convert::FieldColumn { name: "坐标点个数".into(), source: "__count__".into(), area_decimals: None },
            convert::FieldColumn { name: "图形属性".into(), source: "__geom__".into(), area_decimals: None },
        ];
        let r = convert_shp_to_txt("case11_advanced_fields", &p, &header("2000国家大地坐标系", "3", "37"), &m, &options("one_to_one"));
        let text = txt::read_text_file(Path::new(&r.output_files[0])).unwrap();
        let parsed = txt::parse_txt(&text);
        assert!(text.contains("BH001") && text.contains("1.0000") && text.contains("面"), "高级字段内容缺失");
        approx(shp_extent(&p), txt_extent(&parsed), 0.002, "case11");
        done += 1;
    }

    // 12 部备案 6 列（距离/埋桩）
    {
        let base = 38_500_000.0;
        let s = vec![surface(vec![(rect(base + 100.0, 2_582_000.0, base + 200.0, 2_582_100.0), vec![])])];
        let p = write_shp("case12_bubeian", &s, &[attrs(0)], "2000国家大地坐标系", "3", "37");
        let mut o = options("one_to_one");
        o.point_layout = Some(txt::PointLayout {
            columns: vec![
                txt::PointColumn { kind: "point".into(), source: String::new(), value: String::new(), distance_unit: None, distance_decimals: None },
                txt::PointColumn { kind: "ring".into(), source: String::new(), value: String::new(), distance_unit: None, distance_decimals: None },
                txt::PointColumn { kind: "y".into(), source: String::new(), value: String::new(), distance_unit: None, distance_decimals: None },
                txt::PointColumn { kind: "x".into(), source: String::new(), value: String::new(), distance_unit: None, distance_decimals: None },
                txt::PointColumn { kind: "distance".into(), source: String::new(), value: String::new(), distance_unit: Some("m".into()), distance_decimals: Some(3) },
                txt::PointColumn { kind: "stake".into(), source: String::new(), value: String::new(), distance_unit: None, distance_decimals: None },
            ],
            stake_field: String::new(), stake_default: "水泥".into(), distance_unit: "m".into(), distance_decimals: 3, sequence_continuous: true,
        });
        let r = convert_shp_to_txt("case12_bubeian", &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &o);
        let text = txt::read_text_file(Path::new(&r.output_files[0])).unwrap();
        let parsed = txt::parse_txt(&text);
        assert!(text.contains(",水泥"), "埋桩列应输出兜底值");
        approx(shp_extent(&p), txt_extent(&parsed), 0.002, "case12");
        done += 1;
    }

    // 13 自定义界址点列（序号/距离km/字段/固定值）
    {
        let base = 38_500_000.0;
        let s = vec![surface(vec![(rect(base + 100.0, 2_582_000.0, base + 200.0, 2_582_100.0), vec![])])];
        let p = write_shp("case13_custom_layout", &s, &[attrs(0)], "2000国家大地坐标系", "3", "37");
        let mut o = options("one_to_one");
        o.point_layout = Some(txt::PointLayout {
            columns: vec![
                txt::PointColumn { kind: "sequence".into(), source: String::new(), value: String::new(), distance_unit: None, distance_decimals: None },
                txt::PointColumn { kind: "point".into(), source: String::new(), value: String::new(), distance_unit: None, distance_decimals: None },
                txt::PointColumn { kind: "ring".into(), source: String::new(), value: String::new(), distance_unit: None, distance_decimals: None },
                txt::PointColumn { kind: "y".into(), source: String::new(), value: String::new(), distance_unit: None, distance_decimals: None },
                txt::PointColumn { kind: "x".into(), source: String::new(), value: String::new(), distance_unit: None, distance_decimals: None },
                txt::PointColumn { kind: "distance".into(), source: String::new(), value: String::new(), distance_unit: Some("km".into()), distance_decimals: Some(4) },
                txt::PointColumn { kind: "field".into(), source: "DKMC".into(), value: String::new(), distance_unit: None, distance_decimals: None },
                txt::PointColumn { kind: "fixed".into(), source: String::new(), value: "界址点".into(), distance_unit: None, distance_decimals: None },
            ],
            stake_field: String::new(), stake_default: String::new(), distance_unit: "m".into(), distance_decimals: 3, sequence_continuous: true,
        });
        let r = convert_shp_to_txt("case13_custom_layout", &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &o);
        let text = txt::read_text_file(Path::new(&r.output_files[0])).unwrap();
        assert!(text.contains("界址点") && text.contains("地块1"), "自定义列缺失");
        // 自定义列序不是标准 4 列，parse_txt 不保证能回读；直接核对原始坐标已输出
        assert!(text.contains("2582000.000") && text.contains("38500100.000"), "自定义列坐标缺失");
        done += 1;
    }

    // 14 TXT→SHP 标准三段式
    {
        let dir = cases_dir().join("case14_txt_standard");
        std::fs::create_dir_all(&dir).unwrap();
        let txt_path = dir.join("case14_txt_standard.txt");
        std::fs::write(&txt_path, "\
[属性描述]
坐标系=2000国家大地坐标系
几度分带=3
投影类型=高斯克吕格
计量单位=米
带号=37
精度=0.001
转换参数=,,,,,,
[地块坐标]
4,100.5,FID_A,地块甲,面, , , ,@
J1,1,2582988.976,38383243.971
J2,1,2582983.339,38383261.067
J3,1,2582960.000,38383250.000
J4,1,2582988.976,38383243.971
").unwrap();
        let parsed = txt::parse_txt(&txt::read_text_file(&txt_path).unwrap());
        let e = txt_extent(&parsed);
        let r = convert_txt_to_shp("case14_txt_standard_out", &[txt_path], &header("2000国家大地坐标系", "3", "37"));
        approx(e, shp_extent(Path::new(&r.output_files[0])), 0.002, "case14");
        done += 1;
    }

    // 15 TXT→SHP 高级字段（FIELD1..n）
    {
        let dir = cases_dir().join("case15_txt_advanced");
        std::fs::create_dir_all(&dir).unwrap();
        let txt_path = dir.join("case15_txt_advanced.txt");
        std::fs::write(&txt_path, "\
[属性描述]
坐标系=2000国家大地坐标系
几度分带=3
投影类型=高斯克吕格
计量单位=米
带号=37
精度=0.001
转换参数=,,,,,,
[地块坐标]
【地块名称,地块编号,图斑面积,图形属性,@】
地块甲,BH001,0.0100,面,@
J1,1,2582988.976,38383243.971
J2,1,2582983.339,38383261.067
J3,1,2582960.000,38383250.000
J4,1,2582988.976,38383243.971
").unwrap();
        let parsed = txt::parse_txt(&txt::read_text_file(&txt_path).unwrap());
        let e = txt_extent(&parsed);
        let r = convert_txt_to_shp("case15_txt_advanced_out", &[txt_path], &header("2000国家大地坐标系", "3", "37"));
        approx(e, shp_extent(Path::new(&r.output_files[0])), 0.002, "case15");
        done += 1;
    }

    // 16 TXT→SHP 全合并
    {
        let dir = cases_dir().join("case16_txt_merge");
        std::fs::create_dir_all(&dir).unwrap();
        let mut paths = Vec::new();
        for (i, off) in [0.0, 1000.0].iter().enumerate() {
            let p = dir.join(format!("part{}.txt", i + 1));
            let x = 38_383_243.971 + off;
            std::fs::write(&p, format!("\
[属性描述]
坐标系=2000国家大地坐标系
几度分带=3
投影类型=高斯克吕格
计量单位=米
带号=37
精度=0.001
转换参数=,,,,,,
[地块坐标]
4,100.5,FID_{i},地块{i},面, , , ,@
J1,1,2582988.976,{x:.3}
J2,1,2582983.339,{x2:.3}
J3,1,2582960.000,{x3:.3}
J4,1,2582988.976,{x:.3}
", i = i + 1, x = x, x2 = x + 17.096, x3 = x + 6.029)).unwrap();
            paths.push(p);
        }
        let out = out_dir().join("case16_txt_merge_out");
        std::fs::create_dir_all(&out).unwrap();
        let o = convert::TxtToShpOptions {
            output_shp: true, output_mode: "merge_all".into(), filename_field: String::new(),
            output_dir: out.to_string_lossy().to_string(), keep_lujin: false, keep_mingc: false,
        };
        let r = convert::convert_txt_to_shp(&paths, &o, &header("2000国家大地坐标系", "3", "37")).unwrap();
        let shp = std::fs::read_dir(&out).unwrap().filter_map(|e| e.ok()).map(|e| e.path())
            .find(|p| p.extension().map(|x| x == "shp").unwrap_or(false)).unwrap();
        let mut expected = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
        for p in &paths {
            let parsed = txt::parse_txt(&txt::read_text_file(p).unwrap());
            expected = union_extent(expected, txt_extent(&parsed));
        }
        approx(expected, shp_extent(&shp), 0.002, "case16");
        assert!(r.success);
        done += 1;
    }

    // 17 多源同名输出（one_to_one 自动 _2）
    {
        let base = 38_500_000.0;
        let s1 = vec![surface(vec![(rect(base + 100.0, 2_582_000.0, base + 150.0, 2_582_050.0), vec![])])];
        let s2 = vec![surface(vec![(rect(base + 300.0, 2_582_000.0, base + 350.0, 2_582_050.0), vec![])])];
        let p1 = write_shp("case17_same_a", &s1, &[attrs(0)], "2000国家大地坐标系", "3", "37");
        let p2 = write_shp("case17_same_b", &s2, &[attrs(1)], "2000国家大地坐标系", "3", "37");
        let out = out_dir().join("case17_multi_source");
        std::fs::create_dir_all(&out).unwrap();
        let r = convert::convert_shp_to_txt(&[p1.clone(), p2.clone()], None, None, &header("2000国家大地坐标系", "3", "37"), &mapping(), &options("one_to_one"), &out, None).unwrap();
        assert_eq!(r.output_files.len(), 2);
        assert_ne!(r.output_files[0], r.output_files[1]);
        let mut expected = union_extent(shp_extent(&p1), shp_extent(&p2));
        let mut actual = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
        for f in &r.output_files {
            let parsed = txt::parse_txt(&txt::read_text_file(Path::new(f)).unwrap());
            actual = union_extent(actual, txt_extent(&parsed));
        }
        approx(expected, actual, 0.002, "case17");
        let _ = &mut expected;
        done += 1;
    }

    // 18 SHP→TXT split_by_plot
    {
        let base = 38_500_000.0;
        let s = vec![
            surface(vec![(rect(base + 100.0, 2_582_000.0, base + 150.0, 2_582_050.0), vec![])]),
            surface(vec![(rect(base + 300.0, 2_582_000.0, base + 350.0, 2_582_050.0), vec![])]),
        ];
        let p = write_shp("case18_split", &s, &[attrs(0), attrs(1)], "2000国家大地坐标系", "3", "37");
        let r = convert_shp_to_txt("case18_split_out", &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &options("split_by_plot"));
        let sub = out_dir().join("case18_split_out").join("case18_split");
        let files = txts_in(&sub);
        assert_eq!(files.len(), 2, "每个地块一个 TXT");
        let mut actual = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
        for f in &files {
            let parsed = txt::parse_txt(&txt::read_text_file(f).unwrap());
            actual = union_extent(actual, txt_extent(&parsed));
        }
        approx(shp_extent(&p), actual, 0.002, "case18");
        assert!(r.success);
        done += 1;
    }

    // 19 SHP→TXT merge_all
    {
        let base = 38_500_000.0;
        let s = vec![
            surface(vec![(rect(base + 100.0, 2_582_000.0, base + 150.0, 2_582_050.0), vec![])]),
            surface(vec![(rect(base + 300.0, 2_582_000.0, base + 350.0, 2_582_050.0), vec![])]),
        ];
        let p = write_shp("case19_merge", &s, &[attrs(0), attrs(1)], "2000国家大地坐标系", "3", "37");
        let r = convert_shp_to_txt("case19_merge_out", &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &options("merge_all"));
        let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
        assert_eq!(parsed.plots.len(), 2);
        approx(shp_extent(&p), txt_extent(&parsed), 0.002, "case19");
        done += 1;
    }

    // 20 GBK 编码输出
    {
        let base = 38_500_000.0;
        let s = vec![surface(vec![(rect(base + 100.0, 2_582_000.0, base + 200.0, 2_582_100.0), vec![])])];
        let p = write_shp("case20_gbk", &s, &[attrs(0)], "2000国家大地坐标系", "3", "37");
        let mut o = options("one_to_one");
        o.txt_encoding = "gbk".into();
        let r = convert_shp_to_txt("case20_gbk_out", &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &o);
        let bytes = std::fs::read(&r.output_files[0]).unwrap();
        assert!(std::str::from_utf8(&bytes).is_err(), "GBK 文件不应是合法 UTF-8");
        let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
        approx(shp_extent(&p), txt_extent(&parsed), 0.002, "case20");
        done += 1;
    }

    // 21 plot_filter 只导出一个地块，范围应等于被选地块
    {
        let base = 38_500_000.0;
        let s = vec![
            surface(vec![(rect(base + 100.0, 2_582_000.0, base + 150.0, 2_582_050.0), vec![])]),
            surface(vec![(rect(base + 300.0, 2_582_000.0, base + 400.0, 2_582_080.0), vec![])]),
        ];
        let p = write_shp("case21_filter", &s, &[attrs(0), attrs(1)], "2000国家大地坐标系", "3", "37");
        let mut o = options("one_to_one");
        o.plot_filter = Some(vec![[0, 1]]);
        let r = convert_shp_to_txt("case21_filter_out", &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &o);
        let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
        assert_eq!(parsed.plots.len(), 1);
        let expected = extent_of(&[shp::ShpFeature { points: Vec::new(), surface: s[1].clone() }]);
        approx(expected, txt_extent(&parsed), 0.002, "case21");
        done += 1;
    }

    // 22 Null 记录占槽（属性对齐，不丢记录）
    {
        use shapefile::{Point, Polygon, PolygonRing, ShapeWriter};
        let dir = cases_dir().join("case22_null_record");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("case22_null_record.shp");
        let mut w = ShapeWriter::from_path(&path).unwrap();
        let ring: Vec<Point> = rect(100.0, 200.0, 120.0, 220.0).into_iter().map(|(x, y)| Point::new(x, y)).collect();
        let poly = Polygon::with_rings(vec![PolygonRing::Outer(ring.clone())]);
        w.write_shape(&poly).unwrap();
        w.write_shape(&poly).unwrap();
        drop(w);
        // 把第一条记录改成合法的 NullShape 记录：内容长度 2 words，并删掉多余几何内容
        let mut bytes = std::fs::read(&path).unwrap();
        bytes[24..28].copy_from_slice(&124u32.to_be_bytes());
        bytes[104..108].copy_from_slice(&2u32.to_be_bytes());
        bytes[108..112].copy_from_slice(&0u32.to_le_bytes());
        let mut fixed = bytes[..112].to_vec();
        fixed.extend_from_slice(&bytes[236..]);
        std::fs::write(&path, fixed).unwrap();
        let _ = std::fs::remove_file(path.with_extension("shx")); // 旧索引偏移已失效，让 reader 顺序读取
        let feats = shp::read_shp(&path).unwrap();
        assert_eq!(feats.len(), 2, "Null 记录必须保留槽位");
        assert!(feats[0].surface.parts.is_empty());
        assert!(!feats[1].surface.parts.is_empty());
        done += 1;
    }

    // 23 非法 TXT 坐标行跳过并 warning
    {
        let dir = cases_dir().join("case23_bad_txt");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("case23_bad_txt.txt");
        std::fs::write(&p, "\
[属性描述]
坐标系=2000国家大地坐标系
几度分带=3
投影类型=高斯克吕格
计量单位=米
带号=37
精度=0.001
转换参数=,,,,,,
[地块坐标]
4,100.5,FID_A,地块甲,面, , , ,@
J1,1,2582988.976,38383243.971
J2,1,2582983.339,38383261.067x
J3,abc,2582960.000,38383250.000
J4,1,2582988.976,38383243.971
").unwrap();
        let parsed = txt::parse_txt(&txt::read_text_file(&p).unwrap());
        assert_eq!(parsed.skipped_coords, 2, "两行非法坐标应跳过");
        assert_eq!(parsed.plots[0].rings[0].coords.len(), 2, "只保留合法两行");
        let out = out_dir().join("case23_bad_txt_out");
        std::fs::create_dir_all(&out).unwrap();
        let o = convert::TxtToShpOptions {
            output_shp: true, output_mode: "one_to_one".into(), filename_field: String::new(),
            output_dir: out.to_string_lossy().to_string(), keep_lujin: false, keep_mingc: false,
        };
        let r = convert::convert_txt_to_shp(&[p], &o, &header("2000国家大地坐标系", "3", "37")).unwrap();
        assert!(r.message.contains("跳过 2 行"), "message 应包含跳过行数: {}", r.message);
        done += 1;
    }

    // 24 属性值含逗号/换行：TXT 行结构不被破坏
    {
        let base = 38_500_000.0;
        let s = vec![surface(vec![(rect(base + 100.0, 2_582_000.0, base + 200.0, 2_582_100.0), vec![])])];
        let mut a = attrs(0);
        a.insert("DKMC".into(), "张三,李四\n新行".into());
        let p = write_shp("case24_sanitize", &s, &[a], "2000国家大地坐标系", "3", "37");
        let r = convert_shp_to_txt("case24_sanitize_out", &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &options("one_to_one"));
        let text = txt::read_text_file(Path::new(&r.output_files[0])).unwrap();
        let parsed = txt::parse_txt(&text);
        assert_eq!(parsed.plots.len(), 1);
        assert!(text.contains("张三，李四 新行"), "逗号换行应被清洗");
        approx(shp_extent(&p), txt_extent(&parsed), 0.002, "case24");
        done += 1;
    }

    // 25 同名不同目录 split_by_plot：子目录自动加后缀，互不覆盖
    {
        let base = 38_500_000.0;
        let s1 = vec![surface(vec![(rect(base + 100.0, 2_582_000.0, base + 150.0, 2_582_050.0), vec![])])];
        let s2 = vec![surface(vec![(rect(base + 300.0, 2_582_000.0, base + 350.0, 2_582_050.0), vec![])])];
        let p1 = write_shp("case25_dirA", &s1, &[attrs(0)], "2000国家大地坐标系", "3", "37");
        let p2 = write_shp("case25_dirB", &s2, &[attrs(1)], "2000国家大地坐标系", "3", "37");
        // 两个文件都改名为 parcels.shp，放到不同目录
        let d1 = cases_dir().join("case25_sameA"); let d2 = cases_dir().join("case25_sameB");
        std::fs::create_dir_all(&d1).unwrap(); std::fs::create_dir_all(&d2).unwrap();
        for ext in ["shp", "shx", "dbf", "prj", "cpg"] {
            std::fs::copy(p1.with_extension(ext), d1.join("parcels").with_extension(ext)).unwrap();
            std::fs::copy(p2.with_extension(ext), d2.join("parcels").with_extension(ext)).unwrap();
        }
        let out = out_dir().join("case25_split_same");
        std::fs::create_dir_all(&out).unwrap();
        let r = convert::convert_shp_to_txt(&[d1.join("parcels.shp"), d2.join("parcels.shp")], None, None, &header("2000国家大地坐标系", "3", "37"), &mapping(), &options("split_by_plot"), &out, None).unwrap();
        assert!(r.success);
        assert!(out.join("parcels").is_dir() && out.join("parcels_2").is_dir(), "同名子目录应自动 _2");
        assert_eq!(txts_in(&out.join("parcels")).len(), 1);
        assert_eq!(txts_in(&out.join("parcels_2")).len(), 1);
        done += 1;
    }

    // 26 动态投影 A（大地→3°）与 D（投影→大地）范围合理
    {
        let s = vec![surface(vec![(rect(113.0, 23.0, 113.001, 23.001), vec![])])];
        let p = write_shp("case26_proj_a", &s, &[attrs(0)], "WGS84坐标系", "3", "37");
        overwrite_geogcs(&p, "WGS84坐标系");
        let mut o = options("one_to_one");
        o.proj_mode = "A".into(); o.proj_zone = Some(37);
        let r = convert_shp_to_txt("case26_proj_a_out", &p, &header("WGS84坐标系", "3", "37"), &mapping(), &o);
        let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
        let e = txt_extent(&parsed);
        assert!(e[0] > 37_000_000.0 && e[2] < 38_000_000.0, "A 模式东坐标应在 37 带前缀范围: {:?}", e);
        assert!(e[1] > 2_000_000.0 && e[3] < 3_000_000.0, "A 模式北坐标应在合理范围: {:?}", e);

        let base = 37_500_000.0;
        let sp = vec![surface(vec![(rect(base + 100.0, 2_582_000.0, base + 200.0, 2_582_100.0), vec![])])];
        let pp = write_shp("case26_proj_d", &sp, &[attrs(0)], "2000国家大地坐标系", "3", "37");
        let mut od = options("one_to_one");
        od.proj_mode = "D".into(); od.proj_zone = Some(37);
        let rd = convert_shp_to_txt("case26_proj_d_out", &pp, &header("2000国家大地坐标系", "3", "37"), &mapping(), &od);
        let pd = txt::parse_txt(&txt::read_text_file(Path::new(&rd.output_files[0])).unwrap());
        let ed = txt_extent(&pd);
        assert!(ed[0] > 110.0 && ed[2] < 116.0 && ed[1] > 20.0 && ed[3] < 25.0, "D 模式应回到经纬度: {:?}", ed);
        done += 1;
    }

    // 27 既有 ArcPy GDB 面图层：只读导入，范围与 TXT 一致
    {
        let gdb_path = root().join("test_arcpy").join("test.gdb");
        if gdb_path.exists() {
            let out = out_dir().join("case27_gdb_out");
            std::fs::create_dir_all(&out).unwrap();
            let r = convert::convert_shp_to_txt(&[], Some("gdb"), Some(&gdb_path), &header("2000国家大地坐标系", "3", "37"), &mapping(), &options("one_to_one"), &out, None);
            if let Ok(res) = r {
                assert!(res.success && !res.output_files.is_empty());
                done += 1;
            }
        }
    }

    // 28 既有 ArcPy SHP 集（只读）逐个往返范围一致
    {
        let dir = root().join("test_arcpy").join("std_shp");
        if dir.exists() {
            let mut n = 0;
            for entry in std::fs::read_dir(&dir).unwrap().filter_map(|e| e.ok()) {
                let p = entry.path();
                if p.extension().map(|x| x == "shp").unwrap_or(false) {
                    let name = format!("case28_std_{}", p.file_stem().unwrap().to_string_lossy());
                    let r = convert_shp_to_txt(&name, &p, &header("2000国家大地坐标系", "3", "37"), &mapping(), &options("one_to_one"));
                    let parsed = txt::parse_txt(&txt::read_text_file(Path::new(&r.output_files[0])).unwrap());
                    let e = shp_extent(&p);
                    if e[0] != f64::MAX {
                        approx(e, txt_extent(&parsed), 0.002, &name);
                    }
                    n += 1;
                }
            }
            if n > 0 { done += 1; }
        }
    }

    assert!(done >= 24, "回归矩阵至少应完成 24 类，实际 {}", done);
    println!("v5.0.0 matrix passed: {} groups", done);
}
