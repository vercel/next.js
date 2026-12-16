use std::{fs, process::ExitCode};

use clap::Parser;
use next_code_frame::{
    CodeFrameColorMode, CodeFrameLocation, CodeFrameOptions, Language, Location, render_code_frame,
};

/// Render a code frame for the given file and position.
///
/// Lines and columns are 1-indexed.
#[derive(Parser)]
#[command(name = "code_frame")]
struct Args {
    /// Source file to render
    file: String,
    /// Start position (line:column, 1-indexed)
    start: String,
    /// End position (line:column, 1-indexed)
    end: Option<String>,
    /// Message to display with the error
    #[arg(short, long)]
    message: Option<String>,
    /// Maximum output width in columns
    #[arg(short = 'w', long, default_value_t = 100)]
    max_width: usize,
    /// Emit ANSI colors and syntax highlighting. The language is picked from
    /// the file extension (`.go`, `.css`, ..., otherwise JavaScript).
    #[arg(short = 'c', long)]
    color: bool,
}

fn options_for(args: &Args) -> CodeFrameOptions {
    CodeFrameOptions {
        message: args.message.clone(),
        max_width: args.max_width,
        color: if args.color {
            CodeFrameColorMode::Error
        } else {
            CodeFrameColorMode::None
        },
        highlight_code: args.color,
        language: Language::from_path(&args.file),
        ..Default::default()
    }
}

fn parse_position(s: &str) -> Option<Location> {
    let (line, col) = s.split_once(':')?;
    Some(Location {
        line: line.parse().ok()?,
        column: Some(col.parse().ok()?),
    })
}

fn main() -> ExitCode {
    let args = Args::parse();

    let source = match fs::read_to_string(&args.file) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("Error reading {}: {e}", args.file);
            return ExitCode::FAILURE;
        }
    };

    let start = match parse_position(&args.start) {
        Some(loc) => loc,
        None => {
            eprintln!("Invalid start position: {}", args.start);
            return ExitCode::FAILURE;
        }
    };

    let end = match args.end.as_deref().map(parse_position) {
        Some(Some(loc)) => Some(loc),
        Some(None) => {
            eprintln!("Invalid end position: {}", args.end.unwrap());
            return ExitCode::FAILURE;
        }
        None => None,
    };

    let location = CodeFrameLocation { start, end };
    let options = options_for(&args);

    match render_code_frame(&source, &location, &options) {
        Ok(Some(frame)) => {
            println!("{frame}");
            ExitCode::SUCCESS
        }
        Ok(None) => {
            // Location is out of range (e.g., empty file or line past EOF)
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("Error rendering code frame: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(file: &str) -> Args {
        Args::parse_from(["code_frame", "--color", file, "1:1"])
    }

    fn render(file: &str, source: &str) -> String {
        let location = CodeFrameLocation {
            start: Location {
                line: 1,
                column: Some(1),
            },
            end: None,
        };
        render_code_frame(source, &location, &options_for(&args(file)))
            .unwrap()
            .unwrap()
    }

    #[test]
    fn language_from_file_extension() {
        assert_eq!(options_for(&args("proxy.go")).language, Language::Go);
        assert_eq!(options_for(&args("a/b.css")).language, Language::Css);
        assert_eq!(
            options_for(&args("app/page.tsx")).language,
            Language::JavaScript
        );
        let plain = options_for(&Args::parse_from(["code_frame", "a.go", "1:1"]));
        assert_eq!(plain.language, Language::Go);
        assert!(!plain.highlight_code);
        assert_eq!(plain.color, CodeFrameColorMode::None);
    }

    #[test]
    fn renders_with_file_language() {
        const CYAN: &str = "\x1b[36m";
        const GREEN: &str = "\x1b[32m";
        const MAGENTA: &str = "\x1b[35m";
        // `func` is a keyword in Go but not in JS; `function` the reverse.
        let go = "func f() { x := 1, /2/ 3 }";
        assert!(render("proxy.go", go).contains(&format!("{CYAN}func")));
        assert!(!render("page.js", go).contains(&format!("{CYAN}func")));
        // Go has no regex literals; JS reads `/2/` after `,` as one.
        assert!(!render("proxy.go", go).contains(&format!("{MAGENTA}/2/")));
        assert!(render("page.js", go).contains(&format!("{MAGENTA}/2/")));
        // Go: the backtick string is raw (one green span, `${` not interpolated).
        let go_raw = "s := `a ${b} c`";
        assert!(render("proxy.go", go_raw).contains(&format!("{GREEN}`a ${{b}} c`")));
        assert!(!render("page.js", go_raw).contains(&format!("{GREEN}`a ${{b}} c`")));
        // CSS: at-rules are keywords, JS keywords are not.
        let css = "@media (x) { const: 1px }";
        let out = render("styles.css", css);
        assert!(out.contains(&format!("{CYAN}@media")), "{out:?}");
        assert!(!out.contains(&format!("{CYAN}const")), "{out:?}");
        let js = render("page.js", "const x = /re/");
        assert!(js.contains(&format!("{CYAN}const")), "{js:?}");
    }
}
