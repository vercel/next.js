use anyhow::Result;
use tracing::Instrument;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, ValueToString, Vc};
use turbo_tasks_fs::FileSystemPath;
use turbopack_core::{
    chunk::{ChunkingType, TracedMode},
    file_source::FileSource,
    issue::IssueSource,
    raw_module::RawModule,
    reference::{DynamicTraceReference, ModuleReference},
    resolve::{
        ModuleResolveResult, RequestKey, ResolveResult,
        pattern::{Pattern, PatternMatch, read_matches},
        resolve_raw,
    },
};

use crate::references::{root_relative_path, util::check_and_emit_too_many_matches_warning};

/// Look for statically named files in the project root without expanding directories. The
/// package-local reference is resolved separately with its entire original pattern.
pub async fn resolve_static_files(
    context_dir: &Option<FileSystemPath>,
    path: ResolvedVc<Pattern>,
    collect_affecting_sources: bool,
) -> Result<Option<Vc<ResolveResult>>> {
    let Some(context_dir) = context_dir else {
        return Ok(None);
    };
    let Some(static_pattern) = path.await?.filter_static() else {
        return Ok(None);
    };
    Ok(Some(resolve_raw(
        context_dir.clone(),
        Pattern::new(static_pattern),
        collect_affecting_sources,
        /* force_in_lookup_dir */ true,
    )))
}

#[turbo_tasks::value]
#[derive(Hash, Debug, ValueToString)]
#[value_to_string("raw asset {path}")]
pub struct FileSourceReference {
    static_files_only_context_dir: Option<FileSystemPath>,
    fallback_context_dir: FileSystemPath,
    path: ResolvedVc<Pattern>,
    collect_affecting_sources: bool,
    issue_source: IssueSource,
    /// The dynamic function whose access triggered this reference (e.g.
    /// `fs.readFileSync`), used to name the call in diagnostics.
    origin_fn_name: RcStr,
}

#[turbo_tasks::value_impl]
impl FileSourceReference {
    #[turbo_tasks::function]
    pub fn new(
        static_files_only_context_dir: Option<FileSystemPath>,
        fallback_context_dir: FileSystemPath,
        path: ResolvedVc<Pattern>,
        collect_affecting_sources: bool,
        issue_source: IssueSource,
        origin_fn_name: RcStr,
    ) -> Vc<Self> {
        Self::cell(FileSourceReference {
            static_files_only_context_dir,
            fallback_context_dir,
            path,
            collect_affecting_sources,
            issue_source,
            origin_fn_name,
        })
    }
}

#[turbo_tasks::value_impl]
impl ModuleReference for FileSourceReference {
    #[turbo_tasks::plain_function]
    async fn resolve_reference(&self) -> Result<Vc<ModuleResolveResult>> {
        let span = tracing::info_span!(
            "trace file",
            pattern = display(self.path.to_string().await?)
        );
        async {
            let fallback = resolve_raw(
                self.fallback_context_dir.clone(),
                *self.path,
                self.collect_affecting_sources,
                /* force_in_lookup_dir */ false,
            )
            .as_raw_module_result();
            let result = if let Some(static_files) = resolve_static_files(
                &self.static_files_only_context_dir,
                self.path,
                self.collect_affecting_sources,
            )
            .await?
            {
                ModuleResolveResult::concat(vec![static_files.as_raw_module_result(), fallback])
            } else {
                fallback
            };
            check_and_emit_too_many_matches_warning(
                result,
                self.issue_source,
                self.fallback_context_dir.clone(),
                self.path,
            )
            .await?;

            Ok(result)
        }
        .instrument(span)
        .await
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::Traced {
            mode: TracedMode::Entry,
        })
    }

    fn source(&self) -> Option<IssueSource> {
        Some(self.issue_source)
    }
}

#[turbo_tasks::value_impl]
impl DynamicTraceReference for FileSourceReference {
    fn origin_fn_name(&self) -> RcStr {
        self.origin_fn_name.clone()
    }
}

#[turbo_tasks::value]
#[derive(Hash, Debug, ValueToString)]
#[value_to_string("directory assets {path}")]
pub struct DirAssetReference {
    static_files_only_context_dir: Option<FileSystemPath>,
    fallback_context_dir: FileSystemPath,
    path: ResolvedVc<Pattern>,
    issue_source: IssueSource,
    /// The dynamic function whose access triggered this reference (e.g.
    /// `fs.readdir`), used to name the call in diagnostics.
    origin_fn_name: RcStr,
}

#[turbo_tasks::value_impl]
impl DirAssetReference {
    #[turbo_tasks::function]
    pub fn new(
        static_files_only_context_dir: Option<FileSystemPath>,
        fallback_context_dir: FileSystemPath,
        path: ResolvedVc<Pattern>,
        issue_source: IssueSource,
        origin_fn_name: RcStr,
    ) -> Vc<Self> {
        Self::cell(DirAssetReference {
            static_files_only_context_dir,
            fallback_context_dir,
            path,
            issue_source,
            origin_fn_name,
        })
    }
}

/// The root directory is `/ROOT` (see [`as_abs_path`][crate::references::as_abs_path]), but
/// absolute patterns are matched below the `/ROOT/` prefix. Replaces the root directory (the whole
/// pattern, or one of its alternatives) with `/ROOT/`, so that it is listed like any other
/// directory. Returns `None` when the pattern doesn't contain the root directory.
fn with_root_dir_prefix(pattern: &Pattern) -> Option<Pattern> {
    fn is_root_dir(pattern: &Pattern) -> bool {
        matches!(pattern, Pattern::Constant(c) if root_relative_path(c) == Some(""))
    }
    match pattern {
        _ if is_root_dir(pattern) => Some(Pattern::Constant(rcstr!("/ROOT/"))),
        Pattern::Alternatives(list) if list.iter().any(is_root_dir) => Some(Pattern::Alternatives(
            list.iter()
                .map(|alt| {
                    if is_root_dir(alt) {
                        Pattern::Constant(rcstr!("/ROOT/"))
                    } else {
                        alt.clone()
                    }
                })
                .collect(),
        )),
        _ => None,
    }
}

async fn resolve_reference_from_dir(
    context_dir: FileSystemPath,
    path: Vc<Pattern>,
) -> Result<Vc<ModuleResolveResult>> {
    let path_ref = path.await?;
    let with_root_dir = with_root_dir_prefix(&path_ref);
    let (abs_path, rel_path) = with_root_dir
        .as_ref()
        .unwrap_or(&path_ref)
        .split_could_match("/ROOT/");
    if abs_path.is_none() && rel_path.is_none() {
        return Ok(*ModuleResolveResult::unresolvable());
    }

    let abs_matches = if let Some(abs_path) = &abs_path {
        Some(
            read_matches(
                context_dir.root().owned().await?,
                rcstr!("/ROOT/"),
                true,
                Pattern::new(abs_path.or_any_nested_file()),
            )
            .await?,
        )
    } else {
        None
    };
    let rel_matches = if let Some(rel_path) = &rel_path {
        Some(
            read_matches(
                context_dir,
                rcstr!(""),
                true,
                Pattern::new(rel_path.or_any_nested_file()),
            )
            .await?,
        )
    } else {
        None
    };

    let matches = abs_matches
        .iter()
        .flatten()
        .chain(rel_matches.iter().flatten());

    let mut affecting_sources = Vec::new();
    let mut results = Vec::new();
    for pat_match in matches {
        match pat_match {
            PatternMatch::File(matched_path, file) => {
                let realpath = file.realpath_with_links().await?;
                let path: FileSystemPath = match &realpath.path_result {
                    Ok(path) => path.clone(),
                    // A match whose symlinks can't be resolved (e.g. a dangling symlink) can't be
                    // read at runtime either. Skip it like a missing file instead of failing.
                    Err(_) => continue,
                };
                for symlink in &realpath.symlinks {
                    affecting_sources.push(ResolvedVc::upcast(
                        FileSource::new(symlink.clone()).to_resolved().await?,
                    ));
                }
                results.push((
                    RequestKey::new(matched_path.clone()),
                    ResolvedVc::upcast(
                        RawModule::new(Vc::upcast(FileSource::new(path.clone())))
                            .to_resolved()
                            .await?,
                    ),
                ));
            }
            PatternMatch::Directory(..) => {}
        }
    }
    Ok(*ModuleResolveResult::modules_with_affecting_sources(
        results,
        affecting_sources,
    ))
}

#[turbo_tasks::value_impl]
impl ModuleReference for DirAssetReference {
    #[turbo_tasks::plain_function]
    async fn resolve_reference(&self) -> Result<Vc<ModuleResolveResult>> {
        let span = tracing::info_span!(
            "trace directory",
            pattern = display(self.path.to_string().await?)
        );
        async {
            let fallback =
                resolve_reference_from_dir(self.fallback_context_dir.clone(), *self.path).await?;
            let result = if let Some(static_files) =
                resolve_static_files(&self.static_files_only_context_dir, self.path, true).await?
            {
                ModuleResolveResult::concat(vec![static_files.as_raw_module_result(), fallback])
            } else {
                fallback
            };
            check_and_emit_too_many_matches_warning(
                result,
                self.issue_source,
                self.fallback_context_dir.clone(),
                self.path,
            )
            .await?;
            Ok(result)
        }
        .instrument(span)
        .await
    }

    fn chunking_type(&self) -> Option<ChunkingType> {
        Some(ChunkingType::Traced {
            mode: TracedMode::Entry,
        })
    }

    fn source(&self) -> Option<IssueSource> {
        Some(self.issue_source)
    }
}

#[turbo_tasks::value_impl]
impl DynamicTraceReference for DirAssetReference {
    fn origin_fn_name(&self) -> RcStr {
        self.origin_fn_name.clone()
    }
}

#[cfg(test)]
mod tests {
    use turbo_rcstr::rcstr;
    use turbopack_core::resolve::pattern::Pattern;

    use super::with_root_dir_prefix;

    #[test]
    fn lists_the_root_directory_below_the_root_prefix() {
        assert_eq!(
            with_root_dir_prefix(&Pattern::Constant(rcstr!("/ROOT"))),
            Some(Pattern::Constant(rcstr!("/ROOT/")))
        );

        let alternatives = with_root_dir_prefix(&Pattern::Alternatives(vec![
            Pattern::Constant(rcstr!("/ROOT")),
            Pattern::Constant(rcstr!("/ROOT/sub")),
            Pattern::Constant(rcstr!("./relative")),
        ]))
        .unwrap();
        let (abs, rel) = alternatives.split_could_match("/ROOT/");
        assert_eq!(
            abs,
            Some(Pattern::Alternatives(vec![
                Pattern::Constant(rcstr!("/ROOT/")),
                Pattern::Constant(rcstr!("/ROOT/sub")),
            ]))
        );
        assert_eq!(rel, Some(Pattern::Constant(rcstr!("./relative"))));
    }

    #[test]
    fn keeps_other_patterns() {
        for pattern in [
            Pattern::Constant(rcstr!("/ROOT/sub")),
            Pattern::Constant(rcstr!("/ROOTx")),
            Pattern::Constant(rcstr!("./ROOT")),
            Pattern::Concatenation(vec![Pattern::Dynamic, Pattern::Constant(rcstr!("/ROOT"))]),
            Pattern::Alternatives(vec![
                Pattern::Constant(rcstr!("/ROOT/sub")),
                Pattern::Dynamic,
            ]),
        ] {
            assert_eq!(with_root_dir_prefix(&pattern), None, "{pattern:?}");
        }
    }
}
