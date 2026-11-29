//! Cached Go syntax queries. Frameworks interpret declarations and generate their own entrypoints.
use std::{collections::BTreeMap, fmt, io::Read, path::Path, sync::atomic::Ordering};

use anyhow::{Context, Result, ensure};
use bincode::{Decode, Encode};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    Completion, NonLocalValue, ResolvedVc, Vc,
    resolve_strongly_consistent_and_take_and_apply_effects,
};
use turbo_tasks_fs::{
    DiskFileSystem, File, FileContent, FileSystem, FileSystemPath, Permissions, to_sys_path,
};

use crate::{GO_ACTIONS, GoBuildSession, GoSourceSet, process};

#[turbo_tasks::value(shared)]
#[derive(Clone, Debug, Deserialize)]
pub struct GoDeclarations {
    /// All package-level functions of the analyzed files, including unexported names such as
    /// `main`. Methods are excluded.
    pub functions: Vec<RcStr>,
    /// Package clauses recovered from parsed files, sorted and deduplicated, including files
    /// with syntax errors. The compiler reports any disagreement between package clauses.
    #[serde(default)]
    pub packages: Vec<RcStr>,
    /// `functions` restricted to files that Go's package file selection includes for the
    /// session's GOOS, GOARCH and build tags, with cgo disabled. File name suffixes such as
    /// `_windows.go` and `//go:build` constraints apply, as for an imported package.
    #[serde(default)]
    pub selected_functions: Vec<RcStr>,
    /// `packages` restricted to the same selected files.
    #[serde(default)]
    pub selected_packages: Vec<RcStr>,
    /// Exported package-level `var` and `const` declarations of the analyzed files, keyed by
    /// name. Initializers describe syntax only; nothing is evaluated.
    pub values: BTreeMap<RcStr, GoDeclaration>,
    /// Parsing errors are retained without preventing the compiler from emitting its normal
    /// diagnostics. Callers can still generate an entrypoint from valid declarations.
    pub syntax_errors: Vec<RcStr>,
    /// `Browser` declarations from the asset SDK, when one was requested.
    pub browser_entries: Vec<GoBrowserEntry>,
    pub asset_errors: Vec<RcStr>,
}

/// A syntactically declared browser entry. The consumer resolves and compiles it.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, NonLocalValue, Encode, Decode)]
pub struct GoBrowserEntry {
    pub path: RcStr,
    pub file: RcStr,
    pub line: u32,
    pub column: u32,
}

/// A source position reported by Go's parser.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, NonLocalValue, Encode, Decode)]
pub struct GoSourcePosition {
    pub file: RcStr,
    /// Zero-based byte offset in the source file.
    pub offset: u32,
    /// One-based line and byte column, matching Go's diagnostics.
    pub line: u32,
    pub column: u32,
}

impl fmt::Display for GoSourcePosition {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}:{}", self.file, self.line, self.column)
    }
}

/// An exported package-level value and the imports in the file declaring it.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, NonLocalValue, Encode, Decode)]
pub struct GoDeclaration {
    pub pos: GoSourcePosition,
    pub constant: bool,
    /// The declared type as written, or `None` for an untyped declaration.
    #[serde(default, rename = "type")]
    pub type_name: Option<RcStr>,
    pub imports: Vec<GoImport>,
    pub value: GoValue,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, NonLocalValue, Encode, Decode)]
pub struct GoImport {
    pub name: RcStr,
    pub path: RcStr,
}

/// A supported initializer expression. All other Go expressions remain unsupported.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, NonLocalValue, Encode, Decode)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum GoValue {
    String {
        pos: GoSourcePosition,
        value: RcStr,
    },
    Int {
        pos: GoSourcePosition,
        value: i64,
    },
    Bool {
        pos: GoSourcePosition,
        value: bool,
    },
    Composite {
        pos: GoSourcePosition,
        #[serde(rename = "type")]
        type_name: Option<RcStr>,
        elements: Vec<GoValueElement>,
    },
    Unsupported {
        pos: GoSourcePosition,
    },
}

impl GoValue {
    pub fn pos(&self) -> &GoSourcePosition {
        match self {
            Self::String { pos, .. }
            | Self::Int { pos, .. }
            | Self::Bool { pos, .. }
            | Self::Composite { pos, .. }
            | Self::Unsupported { pos } => pos,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, NonLocalValue, Encode, Decode)]
pub struct GoValueElement {
    pub key: Option<RcStr>,
    pub value: GoValue,
}

#[turbo_tasks::function]
pub fn go_declarations(
    sources: ResolvedVc<GoSourceSet>,
    // Source names (as in `GoSourceSet::files`) to parse, typically just the entrypoint.
    // The rest of the package is compiled but never parsed here.
    files: Vec<RcStr>,
    host_session: ResolvedVc<GoBuildSession>,
) -> Vc<GoDeclarations> {
    go_declarations_with_assets(*sources, files, *host_session, rcstr!(""), rcstr!(""))
}

/// Like `go_declarations`, and also discovers browser entries declared with `Browser` from
/// the supplied SDK import in the parsed files. It never loads dependencies.
#[turbo_tasks::function]
pub async fn go_declarations_with_assets(
    sources: ResolvedVc<GoSourceSet>,
    files: Vec<RcStr>,
    host_session: ResolvedVc<GoBuildSession>,
    asset_package: RcStr,
    asset_package_name: RcStr,
) -> Result<Vc<GoDeclarations>> {
    let session_failure = Completion::session_dependent().to_resolved().await?;
    let executable = create_parser_operation(host_session)
        .read_strongly_consistent()
        .await?;
    let path = to_sys_path((*executable).clone())
        .await?
        .context("Go parser requires a disk filesystem")?;
    let go_context = &host_session.await?.go_context;
    let source_set = sources.await?;
    let selected = files
        .iter()
        .map(|name| {
            let source = source_set
                .files
                .get(name)
                .with_context(|| format!("Go source is not in the source set: {name}"))?;
            Ok((name, source))
        })
        .collect::<Result<BTreeMap<_, _>>>()?;
    let input = serde_json::to_vec(&serde_json::json!({
        "sources": selected,
        "asset_package": asset_package,
        "asset_package_name": asset_package_name,
    }))?;
    let arguments = [
        format!("-goos={}", go_context.goos),
        format!("-goarch={}", go_context.goarch),
        format!("-tags={}", go_context.tags),
    ];
    let arguments: Vec<&Path> = arguments.iter().map(Path::new).collect();
    let report = match go_context
        .run_executable_with_input(&path, &arguments, Some(&input))
        .await
    {
        Ok(report) => report,
        Err(error) => {
            session_failure.await?;
            return Err(error);
        }
    };
    if !report.status.success() {
        session_failure.await?;
        anyhow::bail!("{}", String::from_utf8_lossy(&report.stderr));
    }
    Ok(serde_json::from_slice::<GoDeclarations>(&report.stdout)?.cell())
}

// Write the cached executable through filesystem effects, then apply them before a query
// runs it. Content addressing lets every source set reuse the same host parser on disk.
#[turbo_tasks::function(operation, root)]
async fn emit_parser_operation(
    host_session: ResolvedVc<GoBuildSession>,
) -> Result<Vc<FileSystemPath>> {
    let executable = parser(*host_session).await?;
    let go_context = &host_session.await?.go_context;
    let mut bytes = Vec::new();
    executable.read().read_to_end(&mut bytes)?;
    let digest = Sha256::digest(&bytes);
    let fs = DiskFileSystem::new(
        rcstr!("Go analysis output"),
        Vc::cell(go_context.cache.clone()),
    );
    let path = fs.root().owned().await?.join(&format!(
        "turbopack-go/parser-{digest:x}{}",
        go_context.exe_suffix
    ))?;
    path.write(FileContent::Content((*executable).clone()).cell())
        .as_side_effect()
        .await?;
    Ok(path.cell())
}

#[turbo_tasks::function(operation, root, session_dependent)]
async fn create_parser_operation(
    host_session: ResolvedVc<GoBuildSession>,
) -> Result<Vc<FileSystemPath>> {
    let path =
        resolve_strongly_consistent_and_take_and_apply_effects(emit_parser_operation(host_session))
            .await?;
    Ok(*path)
}

// Only immutable SDK files and this crate's generated source are compiler inputs. This tool
// does not import application packages or execute application code. One tool serves every
// source set for this host session, independently of its project/module configuration.
#[turbo_tasks::function]
async fn parser(host_session: ResolvedVc<GoBuildSession>) -> Result<Vc<File>> {
    let session_failure = Completion::session_dependent().to_resolved().await?;
    let go_context = &host_session.await?.go_context;
    let _permit = tokio::select! {
        permit = GO_ACTIONS.acquire() => permit?,
        _ = go_context.cancelled() => {
            session_failure.await?;
            anyhow::bail!("Go analysis cancelled");
        },
    };
    let temp = tempfile::Builder::new()
        .prefix("turbopack-go-parser-")
        .tempdir()?;
    let source = temp.path().join("main.go");
    let executable = temp.path().join(format!("parser{}", go_context.exe_suffix));
    std::fs::write(&source, include_str!("declarations.go"))?;
    let mut command = go_context.command(temp.path());
    command
        .env("GO111MODULE", "off")
        .args(["build", "-trimpath", "-o"])
        .arg(&executable)
        .arg(&source);
    go_context
        .cancellation
        .builds
        .fetch_add(1, Ordering::Relaxed);
    let report = match process::output(command, &go_context.cancellation.token).await {
        Ok(report) => report,
        Err(error) => {
            session_failure.await?;
            return Err(error);
        }
    };
    if !report.status.success() {
        session_failure.await?;
    }
    ensure!(
        report.status.success(),
        "{}",
        String::from_utf8_lossy(&report.stderr)
    );
    Ok(
        File::from(std::fs::read(executable).context("reading Go analysis tool")?)
            .with_permissions(Permissions::Executable)
            .cell(),
    )
}
