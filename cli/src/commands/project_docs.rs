//! The PRD and design files `project create` imports (#4416): collected from the given files and
//! directories, checked against the server's own rules (src/project-docs.ts → `safeDocPath()`,
//! `parseProjectDocs()`) before anything is sent. The server stays authoritative.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::Io;
use crate::error::{CliError, Exit, Result};

/// `PROJECT_DOCS_MAX_FILES` / `PROJECT_DOCS_MAX_BYTES`, across both areas.
pub const MAX_FILES: usize = 500;
pub const MAX_BYTES: u64 = 50 * 1024 * 1024;

/// One file to send: its form field (`prd` / `design`), its path under `docs/<area>/`, and where
/// it is read from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Doc {
    pub area: &'static str,
    pub rel: String,
    pub source: PathBuf,
    pub size: u64,
}

fn usage(message: String) -> CliError {
    CliError::new(Exit::Usage, message)
}

/// The server's `safeDocPath()`, plus no `"` (a multipart filename cannot carry it unambiguously).
fn check_rel(rel: &str) -> std::result::Result<(), &'static str> {
    if rel.is_empty() || rel.len() > 1024 || rel.starts_with('/') {
        return Err("empty, too long or absolute");
    }
    if rel.chars().any(|c| c == '\\' || c == '"' || c.is_control()) {
        return Err("contains a backslash, a quote or a control character");
    }
    let segs: Vec<&str> = rel.split('/').collect();
    if segs.len() > 16 {
        return Err("more than 16 path segments");
    }
    for s in segs {
        if s.is_empty() || s == "." || s == ".." || s.eq_ignore_ascii_case(".git") || s.len() > 255
        {
            return Err("an empty, `.`, `..` or `.git` segment, or one over 255 bytes");
        }
    }
    Ok(())
}

fn name_of(path: &Path) -> Result<String> {
    path.to_str()
        .map(str::to_string)
        .ok_or_else(|| usage(format!("{}: not valid UTF-8", path.display())))
}

/// Every regular file under `dir`, relative to it, without following symlinks (skipped with a
/// warning). Sorted, so the upload order is stable.
fn walk(
    io: &mut Io,
    dir: &Path,
    prefix: &str,
    out: &mut Vec<(String, PathBuf, u64)>,
) -> Result<()> {
    let read = |e: std::io::Error| usage(format!("{}: {e}", dir.display()));
    let mut entries: Vec<_> = fs::read_dir(dir)
        .map_err(read)?
        .collect::<std::io::Result<_>>()
        .map_err(read)?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let path = entry.path();
        let name = name_of(Path::new(&entry.file_name()))?;
        let rel = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        let meta = fs::symlink_metadata(&path).map_err(read)?;
        if meta.file_type().is_symlink() {
            io.warn(&format!(
                "warning: skipping symlink {} (links are not followed)",
                path.display()
            ));
        } else if meta.is_dir() {
            walk(io, &path, &rel, out)?;
        } else if meta.is_file() {
            out.push((rel, path, meta.len()));
        }
    }
    Ok(())
}

/// Files for one area: a file argument is sent under its basename, a directory argument as its
/// contents with their paths relative to it.
fn collect_area(
    io: &mut Io,
    area: &'static str,
    args: &[PathBuf],
    docs: &mut Vec<Doc>,
) -> Result<()> {
    let mut seen = HashSet::new();
    for arg in args {
        let meta =
            fs::metadata(arg).map_err(|e| usage(format!("--{area} {}: {e}", arg.display())))?;
        let mut files = Vec::new();
        if meta.is_dir() {
            walk(io, arg, "", &mut files)?;
        } else {
            let base = arg
                .file_name()
                .ok_or_else(|| usage(format!("--{area} {}: no file name", arg.display())))?;
            files.push((name_of(Path::new(base))?, arg.clone(), meta.len()));
        }
        for (rel, source, size) in files {
            if let Err(why) = check_rel(&rel) {
                return Err(usage(format!(
                    "--{area}: `{rel}` cannot be imported: {why}"
                )));
            }
            if !seen.insert(rel.clone()) {
                return Err(usage(format!(
                    "--{area}: two files would land at docs/{area}/{rel}"
                )));
            }
            docs.push(Doc {
                area,
                rel,
                source,
                size,
            });
        }
    }
    Ok(())
}

/// The PRD files, then the design files, within the server's limits.
pub fn collect(io: &mut Io, prd: &[PathBuf], design: &[PathBuf]) -> Result<Vec<Doc>> {
    let mut docs = Vec::new();
    collect_area(io, "prd", prd, &mut docs)?;
    collect_area(io, "design", design, &mut docs)?;
    if docs.len() > MAX_FILES {
        return Err(usage(format!(
            "{} documents; the server takes at most {MAX_FILES}",
            docs.len()
        )));
    }
    let total: u64 = docs.iter().map(|d| d.size).sum();
    if total > MAX_BYTES {
        return Err(usage(format!(
            "{total} bytes of documents; the server takes at most 50 MiB"
        )));
    }
    Ok(docs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct Buf(Arc<Mutex<Vec<u8>>>);

    impl Buf {
        fn text(&self) -> String {
            String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
        }
    }

    impl std::io::Write for Buf {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// An `Io` whose stderr is captured.
    fn io() -> (Io, Buf) {
        let err = Buf::default();
        let io = Io {
            stdout: Box::new(Buf::default()),
            stderr: Box::new(err.clone()),
            stdin: Box::new(std::io::empty()),
            stdout_is_tty: false,
            env: Default::default(),
            cwd: PathBuf::from("/"),
            foreign_listener: Arc::new(|_| false),
        };
        (io, err)
    }

    fn write(root: &Path, rel: &str, body: &str) {
        let p = root.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, body).unwrap();
    }

    fn rels(docs: &[Doc]) -> Vec<(&str, &str)> {
        docs.iter().map(|d| (d.area, d.rel.as_str())).collect()
    }

    #[test]
    fn file_is_its_basename_and_dir_keeps_relative_paths_sorted() {
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path(), "one/prd.md", "p");
        write(tmp.path(), "d/z.json", "z");
        write(tmp.path(), "d/sub/a.md", "a");
        let (mut io, _) = io();
        let docs = collect(
            &mut io,
            &[tmp.path().join("one/prd.md")],
            &[tmp.path().join("d")],
        )
        .unwrap();
        assert_eq!(
            rels(&docs),
            [
                ("prd", "prd.md"),
                ("design", "sub/a.md"),
                ("design", "z.json")
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_inside_a_directory_are_skipped_with_a_warning() {
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path(), "secret", "s");
        write(tmp.path(), "d/a.md", "a");
        std::os::unix::fs::symlink(tmp.path().join("secret"), tmp.path().join("d/link")).unwrap();
        let (mut io, err) = io();
        let docs = collect(&mut io, &[tmp.path().join("d")], &[]).unwrap();
        assert_eq!(rels(&docs), [("prd", "a.md")]);
        assert!(err.text().contains("skipping symlink"));
    }

    #[test]
    fn duplicate_targets_and_bad_names_are_usage_errors() {
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path(), "a/x.md", "1");
        write(tmp.path(), "b/x.md", "2");
        write(tmp.path(), "q/say\"hi\".md", "3");
        write(tmp.path(), "g/.git/config", "4");
        let (mut io, _) = io();
        let dup = collect(
            &mut io,
            &[tmp.path().join("a/x.md"), tmp.path().join("b/x.md")],
            &[],
        );
        assert_eq!(dup.unwrap_err().exit, Exit::Usage);
        // Same name in different areas is fine.
        assert!(
            collect(
                &mut io,
                &[tmp.path().join("a/x.md")],
                &[tmp.path().join("b/x.md")]
            )
            .is_ok()
        );
        for bad in ["q", "g"] {
            let e = collect(&mut io, &[tmp.path().join(bad)], &[]).unwrap_err();
            assert_eq!(e.exit, Exit::Usage, "{bad}");
        }
        let missing = collect(&mut io, &[tmp.path().join("nope")], &[]).unwrap_err();
        assert_eq!(missing.exit, Exit::Usage);
    }

    #[test]
    fn limits_count_both_areas() {
        let tmp = tempfile::tempdir().unwrap();
        for i in 0..=MAX_FILES / 2 {
            write(tmp.path(), &format!("p/{i}"), "");
            write(tmp.path(), &format!("d/{i}"), "");
        }
        let (mut io, _) = io();
        let e = collect(&mut io, &[tmp.path().join("p")], &[tmp.path().join("d")]).unwrap_err();
        assert_eq!(e.exit, Exit::Usage);
        assert!(e.message.contains("at most 500"));
        assert!(collect(&mut io, &[tmp.path().join("p")], &[]).is_ok());
    }

    #[test]
    fn rel_rules_mirror_safe_doc_path() {
        for ok in ["a.md", "a/b/c.md", ".github/x", "a b.md"] {
            assert!(check_rel(ok).is_ok(), "{ok}");
        }
        let deep = vec!["a"; 17].join("/");
        let long = "x".repeat(256);
        for bad in [
            "", "/a", "a\\b", "a/../b", "./a", "a//b", ".GIT/x", "a\nb", &deep, &long,
        ] {
            assert!(check_rel(bad).is_err(), "{bad:?}");
        }
    }
}
