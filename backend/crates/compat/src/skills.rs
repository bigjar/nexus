//! Standalone SKILL.md YAML frontmatter parser (zero codex-skills dependency).
use anyhow::{Result, ensure};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SkillFrontmatter {
    pub name: String,
    pub description: String,
    pub short_description: Option<String>,
}

/// Parses `---` delimited YAML frontmatter at the top of a `SKILL.md` file.
pub fn parse_skill_frontmatter_metadata(
    content: &str,
    fallback_name: impl FnOnce() -> String,
) -> Result<SkillFrontmatter> {
    let mut lines = content.lines();
    let first = lines.next().unwrap_or("").trim();
    if first != "---" {
        return Ok(SkillFrontmatter {
            name: fallback_name(),
            description: content
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("")
                .trim()
                .to_owned(),
            short_description: None,
        });
    }

    let mut fm_lines = Vec::new();
    let mut closed = false;
    for line in lines {
        if line.trim() == "---" || line.trim() == "..." {
            closed = true;
            break;
        }
        fm_lines.push(line);
    }
    ensure!(closed, "SKILL.md frontmatter 缺少结束分隔符 ---");

    let mut name: Option<String> = None;
    let mut description: Option<String> = None;
    let mut short_description: Option<String> = None;

    let mut idx = 0usize;
    while idx < fm_lines.len() {
        let raw = fm_lines[idx];
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            idx += 1;
            continue;
        }
        // Only handle top-level `key: value` pairs (no leading indentation).
        if !raw.starts_with(' ') && !raw.starts_with('\t')
            && let Some((key, rest)) = raw.split_once(':')
        {
            let key = key.trim();
            let val_raw = rest.trim();
            let value = if matches!(val_raw, "|" | ">" | "|-" | ">-" | "|+" | ">+") {
                let mut block = Vec::new();
                idx += 1;
                while idx < fm_lines.len() {
                    let next = fm_lines[idx];
                    if next.starts_with(' ') || next.starts_with('\t') || next.trim().is_empty() {
                        block.push(next.trim());
                        idx += 1;
                    } else {
                        break;
                    }
                }
                let joined = if val_raw.starts_with('>') {
                    block.join(" ")
                } else {
                    block.join("\n")
                };
                joined.trim().to_owned()
            } else {
                idx += 1;
                unquote_yaml_scalar(val_raw)
            };
            match key {
                "name" if !value.is_empty() => name = Some(value),
                "description" => description = Some(value),
                "short_description" | "short-description" if !value.is_empty() => {
                    short_description = Some(value);
                }
                _ => {}
            }
            continue;
        }
        idx += 1;
    }

    let final_name = name.unwrap_or_else(fallback_name);
    let final_description = description.unwrap_or_default();
    Ok(SkillFrontmatter {
        name: final_name,
        description: final_description,
        short_description,
    })
}

fn unquote_yaml_scalar(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        let inner = &trimmed[1..trimmed.len() - 1];
        if trimmed.starts_with('"') {
            inner
                .replace("\\\"", "\"")
                .replace("\\n", "\n")
                .replace("\\\\", "\\")
        } else {
            inner.replace("''", "'")
        }
    } else {
        trimmed.to_owned()
    }
}
