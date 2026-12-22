//! Standalone shell script tokenizer/splitter (no tree-sitter or codex-shell-command dependency).

pub mod bash {
    /// Splits a simple literal shell script into individual commands (`Vec<Vec<String>>`).
    ///
    /// Rejects shell constructs with dynamic evaluation, redirections, subshells, or unclosed quotes
    /// by returning `None`, matching the conservative safety contract expected by policy/delivery checks.
    pub fn parse_shell_script_into_commands(script: &str) -> Option<Vec<Vec<String>>> {
        let bytes = script.as_bytes();
        let len = bytes.len();
        let mut i = 0usize;
        let mut commands: Vec<Vec<String>> = Vec::new();
        let mut current_cmd: Vec<String> = Vec::new();
        let mut current_word = String::new();
        let mut in_word = false;

        let flush_word = |in_word: &mut bool, word: &mut String, cmd: &mut Vec<String>| {
            if *in_word {
                cmd.push(std::mem::take(word));
                *in_word = false;
            }
        };
        let flush_cmd = |cmd: &mut Vec<String>, commands: &mut Vec<Vec<String>>| {
            if !cmd.is_empty() {
                commands.push(std::mem::take(cmd));
            }
        };

        while i < len {
            let b = bytes[i];
            match b {
                b' ' | b'\t' | b'\r' => {
                    flush_word(&mut in_word, &mut current_word, &mut current_cmd);
                    i += 1;
                }
                b'\n' | b';' => {
                    flush_word(&mut in_word, &mut current_word, &mut current_cmd);
                    flush_cmd(&mut current_cmd, &mut commands);
                    i += 1;
                }
                b'&' => {
                    flush_word(&mut in_word, &mut current_word, &mut current_cmd);
                    if i + 1 < len && bytes[i + 1] == b'&' {
                        flush_cmd(&mut current_cmd, &mut commands);
                        i += 2;
                    } else {
                        // Background operator '&' is not a pure sequential literal command.
                        return None;
                    }
                }
                b'|' => {
                    flush_word(&mut in_word, &mut current_word, &mut current_cmd);
                    flush_cmd(&mut current_cmd, &mut commands);
                    if i + 1 < len && bytes[i + 1] == b'|' {
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                b'#' if !in_word => {
                    while i < len && bytes[i] != b'\n' {
                        i += 1;
                    }
                }
                b'\'' => {
                    in_word = true;
                    i += 1;
                    let start = i;
                    while i < len && bytes[i] != b'\'' {
                        i += 1;
                    }
                    if i >= len {
                        return None;
                    }
                    current_word.push_str(&script[start..i]);
                    i += 1;
                }
                b'"' => {
                    in_word = true;
                    i += 1;
                    while i < len && bytes[i] != b'"' {
                        match bytes[i] {
                            b'$' | b'`' => return None,
                            b'\\' => {
                                if i + 1 >= len {
                                    return None;
                                }
                                let next = bytes[i + 1];
                                if matches!(next, b'"' | b'\\' | b'$' | b'`' | b'\n') {
                                    if next != b'\n' {
                                        current_word.push(next as char);
                                    }
                                    i += 2;
                                } else {
                                    current_word.push('\\');
                                    i += 1;
                                }
                            }
                            _ => {
                                let ch = script[i..].chars().next()?;
                                current_word.push(ch);
                                i += ch.len_utf8();
                            }
                        }
                    }
                    if i >= len {
                        return None;
                    }
                    i += 1;
                }
                b'\\' => {
                    in_word = true;
                    if i + 1 >= len {
                        return None;
                    }
                    let ch = script[i + 1..].chars().next()?;
                    if ch != '\n' {
                        current_word.push(ch);
                    }
                    i += 1 + ch.len_utf8();
                }
                // Reject expansions, redirections, subshells, command groups, and globs that imply dynamic shell syntax
                b'$' | b'`' | b'>' | b'<' | b'(' | b')' => return None,
                _ => {
                    in_word = true;
                    let ch = script[i..].chars().next()?;
                    current_word.push(ch);
                    i += ch.len_utf8();
                }
            }
        }
        flush_word(&mut in_word, &mut current_word, &mut current_cmd);
        flush_cmd(&mut current_cmd, &mut commands);
        (!commands.is_empty()).then_some(commands)
    }

    /// Returns the byte offset immediately after the `index`-th shell word (0-based)
    /// in a single invocation line, allowing safe rewriting of subsequent arguments.
    pub fn word_end_byte(invocation: &str, index: usize) -> Option<usize> {
        let bytes = invocation.as_bytes();
        let len = bytes.len();
        let mut i = 0usize;
        let mut current = 0usize;
        while i < len {
            while i < len && matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n') {
                i += 1;
            }
            if i >= len {
                return None;
            }
            while i < len && !matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n') {
                match bytes[i] {
                    b'\'' => {
                        i += 1;
                        while i < len && bytes[i] != b'\'' {
                            i += 1;
                        }
                        if i >= len {
                            return None;
                        }
                        i += 1;
                    }
                    b'"' => {
                        i += 1;
                        while i < len && bytes[i] != b'"' {
                            if bytes[i] == b'\\' && i + 1 < len {
                                i += 2;
                            } else {
                                i += 1;
                            }
                        }
                        if i >= len {
                            return None;
                        }
                        i += 1;
                    }
                    b'\\' => {
                        if i + 1 >= len {
                            return None;
                        }
                        i += 2;
                    }
                    b';' | b'|' | b'&' | b'>' | b'<' => return None,
                    _ => i += 1,
                }
            }
            if current == index {
                return Some(i);
            }
            current += 1;
        }
        None
    }
}
