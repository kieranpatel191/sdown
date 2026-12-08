use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// 秒数 → "9:56" / "1:02:03"，和设计稿缩略图角标一致。
pub fn clock(secs: f64) -> String {
    if !secs.is_finite() || secs <= 0.0 {
        return String::new();
    }
    let s = secs.round() as u64;
    let (h, m, s) = (s / 3600, (s % 3600) / 60, s % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}

/// 毫秒时间戳 → "今天 10:12" / "昨天 22:15" / "3 天前"（跟着界面语言）。
pub fn when(ts_ms: i64) -> String {
    use crate::tr;
    let now = now_ms();
    let off = time::UtcOffset::current_local_offset().unwrap_or(time::UtcOffset::UTC);
    let to_local = |ms: i64| {
        time::OffsetDateTime::from_unix_timestamp(ms / 1000)
            .unwrap_or(time::OffsetDateTime::UNIX_EPOCH)
            .to_offset(off)
    };
    let (t, n) = (to_local(ts_ms), to_local(now));
    let days = (n.date() - t.date()).whole_days();
    let hm = format!("{:02}:{:02}", t.hour(), t.minute());
    match days {
        d if d <= 0 => {
            if now - ts_ms < 60_000 {
                tr!("刚刚")
            } else {
                tr!("今天 {time}", time = hm)
            }
        }
        1 => tr!("昨天 {time}", time = hm),
        d => tr!("{n} 天前", n = d),
    }
}

pub fn mb(bytes: f64) -> f64 {
    bytes / 1_000_000.0
}

/// 用户主目录（unix 的 HOME；Windows 先看 USERPROFILE：Git Bash 之类会设一个 HOME），都没有时是空路径
pub fn home_dir() -> std::path::PathBuf {
    let (a, b) = if cfg!(windows) { ("USERPROFILE", "HOME") } else { ("HOME", "USERPROFILE") };
    std::path::PathBuf::from(std::env::var_os(a).filter(|v| !v.is_empty()).or_else(|| std::env::var_os(b)).unwrap_or_default())
}

/// 是否为不应落盘的 emoji、控制符、零宽字符或修饰符。
fn is_filename_junk(c: char) -> bool {
    let cp = c as u32;
    if c.is_control() {
        return true;
    }
    // 零宽连接符、变体选择符、键帽组合符、Bidi 隔离符、Tag 旗帜区与 BOM
    if matches!(
        cp,
        0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060
            | 0x2066..=0x2069
            | 0x20E3
            | 0xFE00..=0xFE0F
            | 0xFEFF
            | 0xE0020..=0xE007F
    ) {
        return true;
    }
    // 常见 Emoji 与象形符号区段（保留中文、日韩、拉丁、标点与数字）
    matches!(
        cp,
        0x2300..=0x23FF
            | 0x2600..=0x27BF
            | 0x2B00..=0x2BFF
            | 0x1F000..=0x1FAFF
    )
}

/// 按 UTF-8 字节上限在合法字符边界安全截断。
fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = 0usize;
    for (idx, ch) in s.char_indices() {
        let next = idx + ch.len_utf8();
        if next > max_bytes {
            break;
        }
        end = next;
    }
    &s[..end]
}

/// 文件名里不能出现的字符替换掉，清洗 emoji / `@` / 全角空格并按 UTF-8 字节安全截断（<= 120 字节，给后缀与扩展名留足余量，保证最终产物 <= 200 字节）。
/// 三个平台都按 Windows 的规矩来（文件可能被拷到别的电脑、同步盘上）：
/// 不许 `<>:"/\|?*`、`@`、emoji 和控制字符，开头结尾不留点和空格（Windows 会悄悄去掉结尾的点和空格，文件名就对不上了），
/// 不用 CON、PRN、AUX、NUL、COM1～9、LPT1～9 这些保留名（带扩展名也不行，比如 `con.mp4`），前面加 `_`
pub fn safe_name(s: &str) -> String {
    let mut cleaned = String::with_capacity(s.len());
    let mut prev_space = false;
    for c in s.chars() {
        if c.is_whitespace() || c == '\u{3000}' {
            if !prev_space {
                cleaned.push(' ');
                prev_space = true;
            }
            continue;
        }
        if is_filename_junk(c) {
            if c.is_control() {
                cleaned.push('_');
                prev_space = false;
            }
            continue;
        }
        match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => {
                cleaned.push('_');
                prev_space = false;
            }
            '@' => {
                cleaned.push('-');
                prev_space = false;
            }
            c => {
                cleaned.push(c);
                prev_space = false;
            }
        }
    }
    let edge = |c: char| c == '.' || c.is_whitespace();
    let trimmed = cleaned.trim_matches(edge);
    // 截断时保留合法 ASCII 扩展名（例如 aria2 传入的 40+ 中文字.mp4），避免扩展名被腰斩
    let t = if trimmed.len() <= 120 {
        trimmed.to_string()
    } else if let Some((stem, ext)) = trimmed.rsplit_once('.') {
        let valid_ext = !stem.is_empty()
            && !ext.is_empty()
            && ext.len() <= 8
            && ext.chars().all(|c| c.is_ascii_alphanumeric());
        if valid_ext && ext.len() + 2 < 120 {
            let max_stem = 120 - ext.len() - 1;
            let stem_cut = truncate_utf8_bytes(stem, max_stem).trim_matches(edge);
            if stem_cut.is_empty() {
                truncate_utf8_bytes(trimmed, 120).trim_matches(edge).to_string()
            } else {
                format!("{stem_cut}.{ext}")
            }
        } else {
            truncate_utf8_bytes(trimmed, 120).trim_matches(edge).to_string()
        }
    } else {
        truncate_utf8_bytes(trimmed, 120).trim_matches(edge).to_string()
    };
    if t.is_empty() {
        return "captae".into();
    }
    if reserved_name(&t) {
        return format!("_{t}");
    }
    t
}

/// Windows 的保留设备名（不分大小写；`CON.mp4`、`com1.tar.gz` 也算：看第一个点前面那段）
pub fn reserved_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || (stem.chars().count() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem[3..].chars().all(|c| matches!(c, '1'..='9' | '¹' | '²' | '³')))
}

/// 同名文件已存在时加 " (2)"、" (3)"。
pub fn unique_path(p: std::path::PathBuf) -> std::path::PathBuf {
    if !p.exists() {
        return p;
    }
    let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let ext = p.extension().map(|s| format!(".{}", s.to_string_lossy())).unwrap_or_default();
    let dir = p.parent().map(|d| d.to_path_buf()).unwrap_or_default();
    for n in 2.. {
        let c = dir.join(format!("{stem} ({n}){ext}"));
        if !c.exists() {
            return c;
        }
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clock_formats() {
        assert_eq!(clock(596.0), "9:56");
        assert_eq!(clock(3723.0), "1:02:03");
        assert_eq!(clock(0.0), "");
    }
    #[test]
    fn names() {
        assert_eq!(safe_name("a/b:c?"), "a_b_c_");
        assert_eq!(safe_name("  "), "captae");
        // Windows 不许的：结尾的点和空格、保留名
        assert_eq!(safe_name("abc . "), "abc");
        assert_eq!(safe_name("..hidden"), "hidden");
        assert_eq!(safe_name("CON"), "_CON");
        assert_eq!(safe_name("con.mp4"), "_con.mp4");
        assert_eq!(safe_name("Lpt3"), "_Lpt3");
        assert_eq!(safe_name("COM10"), "COM10");
        assert_eq!(safe_name("Console"), "Console");
        // 截到 120 字节以后结尾又是空格
        let long = format!("{} x", "a".repeat(119));
        assert_eq!(safe_name(&long), "a".repeat(119));
        // 真实视频号/抖音样本：清洗 emoji、@、全角空格并按字节截断
        let s1 = safe_name("06_2026-11-11_🎬视频画面没情绪，3种运镜，给视频不同的情绪🎬_xWT111");
        assert!(!s1.contains('🎬') && s1.len() <= 120);
        let s2 = safe_name("47_2022-02-19_马爹利@马爹利PARTY不止于此\u{3000}@马爹利入味生活_");
        assert!(!s2.contains('@') && !s2.contains('\u{3000}') && s2.contains('-') && s2.len() <= 120);
        let s3 = safe_name(&"这是一段超级长的视频号标题用来测试中文按字节截断不会产生非法路径".repeat(4));
        assert!(s3.len() <= 120 && !s3.is_empty());
        // P1-2 回归防护：多行空白折叠为空格，超长带扩展名保留 .mp4
        assert_eq!(safe_name("第一行\r\n第二行\t结尾"), "第一行 第二行 结尾");
        assert_eq!(safe_name(" \n \t "), "captae");
        let s4 = safe_name(&format!("{}.mp4", "中文字幕剪辑测试长文件名".repeat(5)));
        assert!(s4.len() <= 120 && s4.ends_with(".mp4"), "{s4}");
    }
    /// 相对时间跟着界面语言（docs/I18N.md 2.5）
    #[test]
    fn when_follows_language() {
        let now = now_ms();
        assert_eq!((when(now), when(now - 3 * 86_400_000)), ("刚刚".to_string(), "3 天前".to_string()));
        crate::i18n::with_lang(crate::i18n::Lang::En, || {
            assert_eq!((when(now), when(now - 3 * 86_400_000)), ("Just now".to_string(), "3 days ago".to_string()));
        });
    }
}

/// 按链接算一个稳定的短名字，用来命名临时目录。
/// 任务编号每次启动都从 1 开始，用编号命名会把别的任务留下的分片当成自己的。
pub fn url_key(s: &str) -> String {
    // FNV-1a 64
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}
