//! 一张图 + 一段视频配成苹果的实况照片（小红书 / 抖音实况图）：两个文件写进同一个编号，拖进 macOS/iOS「照片」App 即可自动识别为 Live Photo。
//!
//! - JPEG：EXIF 里写入 Apple MakerNote 17 号（0x0011，MediaGroupUUID）编号，同时保留原有 EXIF 方向（0x0112）。
//! - MOV：先由 ffmpeg 无损转封装为 MOV（不加 faststart，保持 moov 在末尾），再往 moov 末尾拼接 QuickTime `meta`（hdlr=mdta + `com.apple.quicktime.content.identifier`），mdat 与 stco 完全不动。

use crate::tools::{run_ok, Tool, Toolbox};
use anyhow::{bail, Context, Result};
use std::path::Path;

/// 新的配对编号（大写 UUID v4，与 iPhone 实况照片一致）
pub fn new_id() -> String {
    let mut b: [u8; 16] = rand::random();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02X}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

fn be16(v: u16) -> [u8; 2] {
    v.to_be_bytes()
}
fn be32(v: u32) -> [u8; 4] {
    v.to_be_bytes()
}

fn entry(tag: u16, typ: u16, count: u32, val: u32) -> Vec<u8> {
    [&be16(tag)[..], &be16(typ), &be32(count), &be32(val)].concat()
}

fn exif_app1(id: &str, orientation: Option<u16>) -> Vec<u8> {
    let s: Vec<u8> = [id.as_bytes(), b"\0"].concat();
    let mut mn = b"Apple iOS\0\0\x01MM".to_vec();
    let str_off = 14 + 2 + 12 + 4;
    mn.extend(be16(1));
    mn.extend(entry(0x0011, 2, s.len() as u32, str_off));
    mn.extend(be32(0));
    mn.extend(&s);
    let n0: u32 = if orientation.is_some() { 2 } else { 1 };
    let ifd0 = 8u32;
    let exif_ifd = ifd0 + 2 + 12 * n0 + 4;
    let mn_off = exif_ifd + 2 + 12 + 4;
    let mut t = b"MM\0\x2a".to_vec();
    t.extend(be32(ifd0));
    t.extend(be16(n0 as u16));
    if let Some(o) = orientation {
        t.extend(entry(0x0112, 3, 1, (o as u32) << 16));
    }
    t.extend(entry(0x8769, 4, 1, exif_ifd));
    t.extend(be32(0));
    t.extend(be16(1));
    t.extend(entry(0x927C, 7, mn.len() as u32, mn_off));
    t.extend(be32(0));
    t.extend(mn);
    let body = [&b"Exif\0\0"[..], &t].concat();
    [&[0xFF, 0xE1][..], &be16(body.len() as u16 + 2), &body].concat()
}

fn orientation_of(tiff: &[u8]) -> Option<u16> {
    let le = match tiff.get(0..2)? {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let u16_at = |o: usize| tiff.get(o..o + 2).map(|b| if le { u16::from_le_bytes([b[0], b[1]]) } else { u16::from_be_bytes([b[0], b[1]]) });
    let u32_at = |o: usize| tiff.get(o..o + 4).map(|b| if le { u32::from_le_bytes([b[0], b[1], b[2], b[3]]) } else { u32::from_be_bytes([b[0], b[1], b[2], b[3]]) });
    let ifd = u32_at(4)? as usize;
    let n = u16_at(ifd)? as usize;
    (0..n.min(256)).find_map(|k| {
        let e = ifd + 2 + 12 * k;
        (u16_at(e)? == 0x0112).then(|| u16_at(e + 8)).flatten()
    })
}

/// JPEG 写入 Apple Live Photo 配对编号（保留原有方向标签，其余段原样保留）
pub fn jpeg_with_id(jpg: &[u8], id: &str) -> Result<Vec<u8>> {
    if jpg.get(0..2) != Some(&[0xFF, 0xD8]) {
        bail!("不是 JPEG");
    }
    let mut i = 2;
    let mut keep: Vec<&[u8]> = vec![];
    let mut orientation = None;
    while i + 4 <= jpg.len() && jpg[i] == 0xFF && (0xE0..=0xEF).contains(&jpg[i + 1]) {
        let n = u16::from_be_bytes([jpg[i + 2], jpg[i + 3]]) as usize;
        let seg = jpg.get(i..i + 2 + n).context("JPEG 的段长度不对")?;
        if jpg[i + 1] == 0xE1 && seg.get(4..10) == Some(b"Exif\0\0") {
            orientation = orientation_of(&seg[10..]);
        } else {
            keep.push(seg);
        }
        i += 2 + n;
    }
    let app1 = exif_app1(id, orientation);
    let mut out = vec![0xFF, 0xD8];
    let jfif = keep.first().is_some_and(|s| s[1] == 0xE0);
    for (k, s) in keep.iter().enumerate() {
        if k == 0 && !jfif {
            out.extend(&app1);
        }
        out.extend(*s);
        if k == 0 && jfif {
            out.extend(&app1);
        }
    }
    if keep.is_empty() {
        out.extend(&app1);
    }
    out.extend(&jpg[i..]);
    Ok(out)
}

fn qbox(t: &[u8; 4], body: &[u8]) -> Vec<u8> {
    [&be32(8 + body.len() as u32)[..], t, body].concat()
}

/// MOV 写入 Apple QuickTime `content.identifier`（要求 `moov` 位于文件末尾）
pub fn mov_with_id(mov: &[u8], id: &str) -> Result<Vec<u8>> {
    let mut off = 0usize;
    let mut last = None;
    while off + 8 <= mov.len() {
        let size = u32::from_be_bytes(mov[off..off + 4].try_into().unwrap()) as usize;
        let typ: [u8; 4] = mov[off + 4..off + 8].try_into().unwrap();
        let size = match size {
            0 => mov.len() - off,
            1 => bail!("盒子是 64 位长度，不处理"),
            s => s,
        };
        if size < 8 {
            bail!("MOV 的盒子长度不对");
        }
        last = Some((off, size, typ));
        off += size;
    }
    let Some((o, size, typ)) = last else { bail!("不是 MOV") };
    if &typ != b"moov" || o + size != mov.len() {
        bail!("moov 不在文件最后");
    }
    let key = b"com.apple.quicktime.content.identifier";
    let hdlr = qbox(b"hdlr", &[&[0u8; 8][..], b"mdta", &[0u8; 13]].concat());
    let keys = qbox(b"keys", &[&[0u8; 4][..], &be32(1), &be32(8 + key.len() as u32), b"mdta", key].concat());
    let data = qbox(b"data", &[&be32(1)[..], &be32(0), id.as_bytes()].concat());
    let item = [&be32(8 + data.len() as u32)[..], &be32(1), &data].concat();
    let meta = qbox(b"meta", &[hdlr, keys, qbox(b"ilst", &item)].concat());
    let new_size = u32::try_from(size + meta.len()).context("moov 太大")?;
    Ok([&mov[..o], &be32(new_size), &mov[o + 4..], &meta].concat())
}

/// 将 JPEG 与短视频配对为 Apple 实况照片（原地写入 JPEG EXIF，并输出同编号 `.mov`），返回配对 UUID
pub async fn pair(tools: &Toolbox, jpg: &Path, video: &Path, mov_out: &Path) -> Result<String> {
    let id = new_id();
    let tmp = mov_out.with_extension("pairing.mov");
    let _tmp = crate::tasks::Partial::new(&tmp);
    let mut c = tools.command(Tool::Ffmpeg)?;
    c.args(["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i"])
        .arg(video)
        .args(["-map", "0:v:0", "-map", "0:a?", "-c", "copy", "-f", "mov"])
        .arg(&tmp);
    run_ok(c).await.context("视频无损转封装为 MOV 失败")?;
    let mov = mov_with_id(&tokio::fs::read(&tmp).await?, &id)?;
    let img = jpeg_with_id(&tokio::fs::read(jpg).await?, &id)?;
    let mov_part = mov_out.with_extension(format!("{}.part", mov_out.extension().and_then(|e| e.to_str()).unwrap_or("mov")));
    let img_part = jpg.with_extension(format!("{}.part", jpg.extension().and_then(|e| e.to_str()).unwrap_or("jpg")));
    let mov_guard = crate::tasks::Partial::new(&mov_part);
    let img_guard = crate::tasks::Partial::new(&img_part);
    tokio::fs::write(&mov_part, mov).await?;
    tokio::fs::write(&img_part, img).await?;
    tokio::fs::rename(&mov_part, mov_out).await?;
    mov_guard.keep();
    tokio::fs::rename(&img_part, jpg).await?;
    img_guard.keep();
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_look_like_apple() {
        let a = new_id();
        assert_eq!(a.len(), 36);
        assert_eq!(a, a.to_uppercase());
        assert_eq!(a.as_bytes()[14], b'4');
        assert_ne!(a, new_id());
    }

    #[test]
    fn jpeg_gets_maker_note() {
        let app0 = [&[0xFF, 0xE0][..], &be16(16), b"JFIF\0\x01\x01\0\0\x01\0\x01\0\0"].concat();
        let tiff = [&b"II\x2a\0"[..], &8u32.to_le_bytes(), &1u16.to_le_bytes(), &0x0112u16.to_le_bytes(), &3u16.to_le_bytes(), &1u32.to_le_bytes(), &6u32.to_le_bytes(), &0u32.to_le_bytes()].concat();
        let old = [&[0xFF, 0xE1][..], &be16(8 + tiff.len() as u16), b"Exif\0\0", &tiff].concat();
        let rest = [0xFF, 0xDA, 0, 2, 1, 2, 3, 0xFF, 0xD9];
        let jpg = [&[0xFF, 0xD8][..], &app0, &old, &rest].concat();
        let out = jpeg_with_id(&jpg, "ABC").unwrap();
        assert_eq!(&out[..2 + app0.len()], &[&[0xFF, 0xD8][..], &app0].concat()[..]);
        let exif = &out[2 + app0.len()..];
        assert_eq!(&exif[..2], &[0xFF, 0xE1]);
        let n = u16::from_be_bytes([exif[2], exif[3]]) as usize;
        let tiff2 = &exif[10..2 + n];
        assert_eq!(orientation_of(tiff2), Some(6));
        let mn = tiff2.windows(10).position(|w| w == b"Apple iOS\0").unwrap();
        assert!(tiff2[mn..].windows(4).any(|w| w == b"ABC\0"));
        assert_eq!(&out[2 + app0.len() + 2 + n..], &rest);
        assert!(jpeg_with_id(b"\x89PNG", "A").is_err());
    }

    #[test]
    fn mov_gets_meta() {
        let ftyp = qbox(b"ftyp", b"qt  \0\0\0\0qt  ");
        let mdat = qbox(b"mdat", &[1, 2, 3, 4]);
        let moov = qbox(b"moov", &qbox(b"mvhd", &[0u8; 100]));
        let mov = [ftyp.clone(), mdat.clone(), moov.clone()].concat();
        let out = mov_with_id(&mov, "ID-1").unwrap();
        let o = ftyp.len() + mdat.len();
        assert_eq!(&out[..o], &mov[..o]);
        let new_size = u32::from_be_bytes(out[o..o + 4].try_into().unwrap()) as usize;
        assert_eq!(new_size, out.len() - o);
        let tail = &out[o + moov.len()..];
        assert_eq!(&tail[4..8], b"meta");
        assert_eq!(&tail[12..16], b"hdlr");
        assert!(tail.windows(38).any(|w| w == b"com.apple.quicktime.content.identifier"));
        assert!(tail.ends_with(b"ID-1"));
        assert!(mov_with_id(&[ftyp, moov, mdat].concat(), "x").is_err());
    }

    #[tokio::test]
    async fn pair_for_real() {
        if std::process::Command::new("ffmpeg").arg("-version").output().is_err() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let v = dir.path().join("live.mp4");
        let j = dir.path().join("01.jpg");
        let ok = |args: &[&str], out: &Path| std::process::Command::new("ffmpeg").args(["-hide_banner", "-loglevel", "error", "-y"]).args(args).arg(out).status().unwrap().success();
        assert!(ok(&["-f", "lavfi", "-i", "testsrc2=size=360x480:rate=30:duration=1", "-pix_fmt", "yuv420p"], &v));
        assert!(ok(&["-f", "lavfi", "-i", "color=c=blue:s=360x480", "-frames:v", "1"], &j));
        let mov = dir.path().join("01.mov");
        let id = pair(&Toolbox::default(), &j, &v, &mov).await.unwrap();
        let m = std::fs::read(&mov).unwrap();
        let i = std::fs::read(&j).unwrap();
        assert!(m.windows(36).any(|w| w == id.as_bytes()));
        assert!(i.windows(36).any(|w| w == id.as_bytes()));
        assert!(!dir.path().join("01.pairing.mov").exists());
    }
}
