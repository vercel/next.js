use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    iter,
    sync::{LazyLock, OnceLock},
};

use anyhow::{Context, Result};
use const_format::concatcp;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use turbo_rcstr::RcStr;
use turbo_tasks::{ReadRef, ResolvedVc, turbofmt};
use turbo_tasks_fs::{DiskFileSystem, FileContent, FileSystemPath, rope::Rope};
use url::Url;

use crate::{SOURCE_URL_PROTOCOL_STR, source_map::structured::StructuredSourceMap};

pub fn add_default_ignore_list(map: &mut swc_sourcemap::SourceMap) {
    let mut ignored_ids = HashSet::new();

    for (source_id, source) in map.sources().enumerate() {
        if source.starts_with(concatcp!(SOURCE_URL_PROTOCOL_STR, "///[next]"))
            || source.starts_with(concatcp!(SOURCE_URL_PROTOCOL_STR, "///[turbopack]"))
            || source.contains("/node_modules/")
            // The proxy module's ident carries a nested-asset suffix (e.g.
            // ` { server => "..." }`), so it does not end with the extension.
            // Match the base name instead.
            || source.contains("__nextjs-internal-proxy.")
        {
            ignored_ids.insert(source_id);
        }
    }

    for ignored_id in ignored_ids {
        map.add_to_ignore_list(ignored_id as _);
    }
}

#[derive(Serialize, Deserialize)]
struct SourceMapSectionOffsetJson {
    line: u32,
    offset: u32,
}

#[derive(Serialize, Deserialize)]
struct SourceMapSectionItemJson {
    offset: SourceMapSectionOffsetJson,
    map: SourceMapJson,
}

// Some of these values use `Box<RawValue>`: If we don't read these fields (or rarely read these
// fields) there's no point in decoding/encoding the data. Ideally they would be a `&RawValue`
// reference, but we deserialize using `from_reader`, which does not support that.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceMapJson {
    version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_root: Option<String>,
    // Technically a required field, but we don't want to error here.
    #[serde(skip_serializing_if = "Option::is_none")]
    sources: Option<Vec<Option<String>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sources_content: Option<Vec<Option<Box<RawValue>>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    names: Option<Box<RawValue>>,
    // We just need to hold onto `mappings` for serialization/deserialization, so there's no point
    // in decoding/encoding the string. Store it as a `RawValue`. Ideally this would be a reference
    // to the RawValue, but we deserialize using `from_reader`, which does not support that.
    mappings: Box<RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ignore_list: Option<Box<RawValue>>,

    // A somewhat widespread non-standard extension
    #[serde(skip_serializing_if = "Option::is_none")]
    debug_id: Option<Box<RawValue>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    sections: Option<Vec<SourceMapSectionItemJson>>,
}

/// Replace the origin prefix in the `file` and `sources` with `turbopack:///` and read the
/// `sourceContent`s from disk.
///
/// The filesystem is only read when needed, and as narrowly as possible: its name only when a
/// source is rewritten, and its absolute root only when a `file://` source has to be mapped into
/// it. This avoids invalidating the caller when the
/// filesystem root changes but the map does not depend on it.
pub async fn resolve_source_map_sources(
    map: Option<&Rope>,
    origin: &FileSystemPath,
) -> Result<Option<Rope>> {
    let fs_vc = origin.fs;
    let fs_str = OnceLock::<RcStr>::new();
    let fs_str = async || {
        get_or_try_init(&fs_str, async || turbofmt!("[{fs_vc}]").await)
            .await
            .map(|fs_str| &**fs_str)
    };

    let disk_fs_vc = ResolvedVc::try_downcast_type::<DiskFileSystem>(fs_vc);
    let disk_fs = OnceLock::<ReadRef<DiskFileSystem>>::new();

    let resolve_source =
        async |source_url: &mut String, source_content: Option<&mut Option<Box<RawValue>>>| {
            // An earlier transform may already have resolved this source into a
            // filesystem-qualified URL. Resolving it again against `origin` would
            // corrupt the source identity.
            if source_url.starts_with(concatcp!(SOURCE_URL_PROTOCOL_STR, "///[")) {
                return Ok(());
            }
            // Other sources should be URLs (possibly `file://` URLs). If a source is a relative
            // URL, it should be relative to `origin` (the generated file that's being mapped).
            // https://developer.mozilla.org/en-US/docs/Learn_web_development/Howto/Web_mechanics/What_is_a_URL#absolute_urls_vs._relative_urls
            let maybe_file_url = if source_url.starts_with("//") {
                // looks like a "scheme-relative" URL
                // Rewrite '//scheme/relative' -> 'file:///scheme/relative' (three slashes)
                Cow::Owned(format!("file:/{source_url}"))
            } else if source_url.starts_with('/') {
                // looks like a "domain-relative" (aka "server-relative") URL
                // Rewrite '/domain/relative' -> 'file:///domain/relative' (three slashes)
                Cow::Owned(format!("file://{source_url}"))
            } else {
                Cow::Borrowed(source_url)
            };

            let fs_path = if let Ok(original_source_url_obj) = Url::parse(&maybe_file_url) {
                // We have an absolute URL, try to parse it as a `file://` URL
                if let Ok(sys_path) = original_source_url_obj.to_file_path() {
                    if let Some(disk_fs_vc) = disk_fs_vc {
                        let disk_fs =
                            get_or_try_init(&disk_fs, async || Ok(disk_fs_vc.await?)).await?;
                        disk_fs
                            .try_from_sys_path(disk_fs_vc, &sys_path, Some(origin))
                            .await?
                    } else {
                        None
                    }
                } else {
                    // this is an absolute URL with a non-`file://` scheme, just assume it's valid
                    // and don't modify anything
                    return Ok(());
                }
            } else {
                // assume it's a relative URL, and just remove any percent encoding from path
                // segments. Our internal path format is POSIX-like, without percent encoding.
                origin
                    .parent()
                    .try_join(&urlencoding::decode(source_url).unwrap_or(Cow::Borrowed(source_url)))
            };

            let fs_str = fs_str().await?;
            if let Some(fs_path) = fs_path {
                // TODO: Encode `fs_str` and `fs_path_str` using `urlencoding`, so that these are
                // valid URLs. However, `project_trace_source_operation` (and `uri_from_file`) need
                // to handle percent encoding correctly first.
                let fs_path_str = &fs_path.path;
                *source_url = format!("{SOURCE_URL_PROTOCOL_STR}///{fs_str}/{fs_path_str}");

                if let Some(source_content) = source_content
                    && source_content.is_none()
                {
                    if let FileContent::Content(file) = &*fs_path.read().await? {
                        let text = file.content().to_str()?;
                        *source_content = Some(unencoded_str_to_raw_value(&text));
                    } else {
                        *source_content = Some(unencoded_str_to_raw_value(&format!(
                            "unable to read source {fs_str}/{fs_path_str}"
                        )));
                    }
                }
            } else {
                // The URL was broken somehow, create a dummy `turbopack://` URL and content
                let origin_str = &origin.path;
                if let Some(source_content) = source_content
                    && source_content.is_none()
                {
                    *source_content = Some(unencoded_str_to_raw_value(&format!(
                        "unable to access {source_url} in {fs_str}/{origin_str} (it's leaving the \
                         filesystem root)"
                    )));
                }
                static INVALID_REGEX: LazyLock<Regex> =
                    LazyLock::new(|| Regex::new(r#"(?:^|/)(?:\.\.?(?:/|$))+"#).unwrap());
                let source = INVALID_REGEX
                    .replace_all(source_url, |s: &regex::Captures<'_>| s[0].replace('.', "_"));
                *source_url = format!("{SOURCE_URL_PROTOCOL_STR}///{fs_str}/{origin_str}/{source}");
            }
            anyhow::Ok(())
        };

    let resolve_map = async |map: &mut SourceMapJson| {
        if let Some(sources) = &mut map.sources {
            let mut contents = if let Some(mut contents) = map.sources_content.take() {
                contents.resize(sources.len(), None);
                contents
            } else {
                iter::repeat_n(None, sources.len()).collect()
            };

            for (source, content) in sources.iter_mut().zip(contents.iter_mut()) {
                if let Some(source) = source {
                    if let Some(source_root) = &map.source_root {
                        *source = format!("{source_root}{source}");
                    }
                    resolve_source(source, Some(content)).await?;
                }
            }

            map.source_root = None;
            map.sources_content = Some(contents);
        }
        anyhow::Ok(())
    };

    let Some(map) = map else {
        return Ok(None);
    };

    let Ok(mut map): serde_json::Result<SourceMapJson> = serde_json::from_reader(map.read()) else {
        // Silently ignore invalid sourcemaps
        return Ok(None);
    };

    if let Some(file) = &mut map.file {
        resolve_source(file, None).await?;
    }

    resolve_map(&mut map).await?;
    for section in map.sections.iter_mut().flatten() {
        resolve_map(&mut section.map).await?;
    }

    let map = Rope::from(serde_json::to_vec(&map)?);
    Ok(Some(map))
}

/// Returns the value of `cell`, initializing it with `init` first if it is empty. Used to only
/// read task outputs when they are actually needed.
async fn get_or_try_init<T>(
    cell: &OnceLock<T>,
    init: impl AsyncFnOnce() -> Result<T>,
) -> Result<&T> {
    if let Some(value) = cell.get() {
        return Ok(value);
    }
    let value = init().await?;
    Ok(cell.get_or_init(|| value))
}

fn unencoded_str_to_raw_value(unencoded: &str) -> Box<RawValue> {
    serde_json::value::to_raw_value(unencoded)
        .expect("serialization of a utf-8 string should always succeed")
}

fn uri_encode_path(path: &str) -> String {
    path.split('/')
        .map(|s| urlencoding::encode(s))
        .collect::<Vec<_>>()
        .join("/")
}

/// Returns the `turbopack:///[fs]/` source-URL prefix of `context_path`'s filesystem, or `None` if
/// no source in `map` starts with it, in which case there is nothing to transform.
///
/// Only the filesystem's name is read, and only if a source could reference any filesystem.
/// Reading the whole filesystem would make the caller depend on everything stored in it (e.g. the
/// absolute root path).
async fn relative_files_prefix(
    map: &StructuredSourceMap,
    context_path: &FileSystemPath,
) -> Result<Option<String>> {
    const ANY_FS_PREFIX: &str = concatcp!(SOURCE_URL_PROTOCOL_STR, "///[");
    if !map.any_source(|src| src.starts_with(ANY_FS_PREFIX)) {
        return Ok(None);
    }
    let fs = context_path.fs;
    let fs_str = turbofmt!("[{fs}]").await?;
    let prefix = format!("{SOURCE_URL_PROTOCOL_STR}///{fs_str}/");
    Ok(map
        .any_source(|src| src.starts_with(&prefix))
        .then_some(prefix))
}

/// Applies the standard `turbopack:///[fs]/` source-URL transform to a structured map,
/// sharing every other field (notably `sourcesContent`) with the input. `transform` is given
/// the source string as found in the map (i.e. a URI) with `prefix` (see
/// [`relative_files_prefix`]) stripped.
fn transform_relative_files(
    map: &StructuredSourceMap,
    prefix: &str,
    mut transform: impl FnMut(&str) -> Result<String>,
) -> Result<StructuredSourceMap> {
    map.rewrite_sources(|src| {
        if let Some(src_rest) = src.strip_prefix(prefix) {
            Ok(Some(transform(src_rest)?))
        } else {
            Ok(None)
        }
    })
}

/// Turns `turbopack:///[project]` references in the map's sources into absolute `file://` uris.
/// This is useful for debugging environments.
pub async fn absolute_fileify_source_map(
    map: &StructuredSourceMap,
    context_path: FileSystemPath,
) -> Result<StructuredSourceMap> {
    let Some(prefix) = relative_files_prefix(map, &context_path).await? else {
        return Ok(map.clone());
    };
    // The absolute root of the filesystem is needed here, which can only be read asynchronously,
    // so convert the sources first and then rewrite them.
    let context_fs = &*ResolvedVc::try_downcast_type::<DiskFileSystem>(context_path.fs)
        .context("Expected the chunking context to have a DiskFileSystem")?
        .await?;
    let mut sources_rest = Vec::new();
    map.any_source(|src| {
        if let Some(src_rest) = src.strip_prefix(&prefix) {
            sources_rest.push(src_rest.to_string());
        }
        false
    });
    let mut urls = HashMap::with_capacity(sources_rest.len());
    for src_rest in sources_rest {
        if urls.contains_key(&src_rest) {
            continue;
        }
        let path = context_path.join(&src_rest)?;

        // `to_sys_path` returns a win32 path on Windows. `Url::from_file_path` can also handle
        // verbatim (`\\?\`-prefixed) disk and UNC paths, in case that conversion failed.
        let sys_path = context_fs.to_sys_path(&path).await?;
        let url: String = Url::from_file_path(&sys_path)
            .map_err(|()| {
                anyhow::anyhow!("path {sys_path:?} cannot be converted to a file:// URI")
            })?
            .into();
        urls.insert(src_rest, url);
    }
    transform_relative_files(map, &prefix, |src_rest| {
        urls.get(src_rest)
            .cloned()
            .with_context(|| format!("source {src_rest:?} was not converted"))
    })
}

/// Turns `turbopack:///[project]` references in the map's sources into `./`-relative uris.
/// This is useful in server environments and especially build environments.
pub async fn relative_fileify_source_map(
    map: &StructuredSourceMap,
    context_path: FileSystemPath,
    relative_path_to_output_root: RcStr,
) -> Result<StructuredSourceMap> {
    let relative_path_to_output_root = relative_path_to_output_root
        .split('/')
        .map(|s| urlencoding::encode(s))
        .collect::<Vec<_>>()
        .join("/");
    let Some(prefix) = relative_files_prefix(map, &context_path).await? else {
        return Ok(map.clone());
    };
    transform_relative_files(map, &prefix, |src_rest| {
        // NOTE: we just include the relative path prefix here instead of using `sourceRoot`
        // since the spec on sourceRoot is broken.

        // TODO(bgw): this shouldn't be necessary to uri encode since the strings we get out of the
        // source map should already be uri encoded, however in the case of the turbopack scheme in
        // particular we are inconsistent so be defensive here.
        let src_rest = uri_encode_path(src_rest);
        if relative_path_to_output_root.is_empty() {
            Ok(src_rest.to_string())
        } else {
            Ok(format!("{relative_path_to_output_root}/{src_rest}"))
        }
    })
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use turbo_rcstr::{RcStr, rcstr};
    use turbo_tasks::Vc;
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
    use turbo_tasks_fs::{FileSystem, NullFileSystem};

    use super::*;

    fn source_map_rope<'a>(
        source_root: Option<&str>,
        sources: impl IntoIterator<Item = &'a str>,
    ) -> Rope {
        Rope::from(
            serde_json::to_string_pretty(
                &serde_json::from_value::<SourceMapJson>(serde_json::json!({
                    "version": 3,
                    "mappings": "",
                    "sourceRoot": source_root,
                    "sources": sources.into_iter().map(Some).collect::<Vec<_>>(),
                }))
                .unwrap(),
            )
            .unwrap(),
        )
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_resolve_source_map_sources() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            #[turbo_tasks::value]
            struct SourceMapSourcesOutput {
                resolved_sources: Vec<Option<String>>,
                rooted_sources: Vec<Option<String>>,
            }

            #[turbo_tasks::function(operation, root)]
            async fn resolve_source_map_sources_operation()
            -> anyhow::Result<Vc<SourceMapSourcesOutput>> {
                let sys_root = if cfg!(windows) {
                    Path::new(r"C:\fake\root")
                } else {
                    Path::new(r"/fake/root")
                };
                let url_root = Url::from_directory_path(sys_root).unwrap();

                let fs_root_path = DiskFileSystem::new(
                    rcstr!("mock"),
                    Vc::cell(RcStr::from(sys_root.to_str().unwrap())),
                )
                .root()
                .await?;

                let resolved_source_map: SourceMapJson = serde_json::from_str(
                    &resolve_source_map_sources(
                        Some(&source_map_rope(
                            /* source_root */ None,
                            [
                                "page.js",
                                "./current-dir-page.js",
                                "../other%20route/page.js",
                                // contains the file:// protocol/scheme
                                url_root.join("absolute%20file%20url.js")?.as_str(),
                                // A server-relative path starting with `/`, potentially includes a
                                // windows disk
                                &format!("{}/server%20relative%20path.js", url_root.path()),
                                // A scheme-relative path
                                url_root
                                    .join("scheme%20relative%20path.js")?
                                    .as_str()
                                    .strip_prefix("file:")
                                    .unwrap(),
                                // non-file URLs are preserved
                                "https://example.com/page%20path.js",
                                // Already-resolved sources must not be interpreted as disk paths.
                                "turbopack:///[mock]/original source.less",
                                "turbopack:///[other]/imported.less",
                            ],
                        )),
                        // NOTE: the percent encoding here should NOT be decoded, as this is not
                        // part of a `file://` URL
                        &fs_root_path.join("app/source%20mapped/page.js").unwrap(),
                    )
                    .await?
                    .unwrap()
                    .to_str()?,
                )?;

                let rooted_source_map: SourceMapJson = serde_json::from_str(
                    &resolve_source_map_sources(
                        Some(&source_map_rope(
                            // NOTE: these should get literally concated, a slash should NOT get
                            // added.
                            Some("../source%20root%20"),
                            ["page.js"],
                        )),
                        &fs_root_path.join("app/page.js").unwrap(),
                    )
                    .await?
                    .unwrap()
                    .to_str()?,
                )?;

                Ok(SourceMapSourcesOutput {
                    resolved_sources: resolved_source_map.sources.unwrap_or_default(),
                    rooted_sources: rooted_source_map.sources.unwrap_or_default(),
                }
                .cell())
            }

            let resolved_source_maps = resolve_source_map_sources_operation()
                .read_strongly_consistent()
                .await?;

            let prefix = format!("{SOURCE_URL_PROTOCOL_STR}///[mock]");
            assert_eq!(
                resolved_source_maps.resolved_sources,
                vec![
                    Some(format!("{prefix}/app/source%20mapped/page.js")),
                    Some(format!("{prefix}/app/source%20mapped/current-dir-page.js")),
                    Some(format!("{prefix}/app/other route/page.js")),
                    Some(format!("{prefix}/absolute file url.js")),
                    Some(format!("{prefix}/server relative path.js")),
                    Some(format!("{prefix}/scheme relative path.js")),
                    Some("https://example.com/page%20path.js".to_owned()),
                    Some("turbopack:///[mock]/original source.less".to_owned()),
                    Some("turbopack:///[other]/imported.less".to_owned()),
                ]
            );

            assert_eq!(
                resolved_source_maps.rooted_sources,
                vec![Some(format!("{prefix}/source root page.js"))]
            );

            anyhow::Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_absolute_fileify_source_map() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            let sys_root = if cfg!(windows) {
                Path::new(r"C:\fake\root")
            } else {
                Path::new(r"/fake/root")
            };

            #[turbo_tasks::function(operation, root)]
            async fn fileify_operation(root: RcStr) -> anyhow::Result<Vc<RcStr>> {
                let context_path = DiskFileSystem::new(rcstr!("mock"), Vc::cell(root))
                    .root()
                    .owned()
                    .await?;
                let map = StructuredSourceMap::from_json(&Rope::from(
                    serde_json::json!({
                        "version": 3,
                        "mappings": "AAAA",
                        "names": ["x"],
                        "sources": [
                            format!("{SOURCE_URL_PROTOCOL_STR}///[mock]/a.js"),
                            format!("{SOURCE_URL_PROTOCOL_STR}///[mock]/dir/b.js"),
                            // duplicates are converted the same way
                            format!("{SOURCE_URL_PROTOCOL_STR}///[mock]/a.js"),
                            // null sources, sources on other filesystems and non-file URLs
                            // are preserved
                            null,
                            format!("{SOURCE_URL_PROTOCOL_STR}///[other]/c.js"),
                            "https://example.com/d.js",
                        ],
                        "sourcesContent": ["a", "b", "a", null, "c", "d"],
                    })
                    .to_string(),
                ))?;
                let absolute = absolute_fileify_source_map(&map, context_path.clone()).await?;
                // converting an already-rewritten map again leaves it unchanged
                let absolute = absolute_fileify_source_map(&absolute, context_path).await?;
                Ok(Vc::cell(absolute.to_rope().to_str()?.into()))
            }

            let output = fileify_operation(RcStr::from(sys_root.to_str().unwrap()))
                .read_strongly_consistent()
                .await?;
            let output: serde_json::Value = serde_json::from_str(&output)?;
            let file_url =
                |path: &Path| String::from(Url::from_file_path(sys_root.join(path)).unwrap());
            assert_eq!(
                output,
                serde_json::json!({
                    "version": 3,
                    "mappings": "AAAA",
                    "names": ["x"],
                    "sources": [
                        file_url(Path::new("a.js")),
                        file_url(&Path::new("dir").join("b.js")),
                        file_url(Path::new("a.js")),
                        null,
                        format!("{SOURCE_URL_PROTOCOL_STR}///[other]/c.js"),
                        "https://example.com/d.js",
                    ],
                    "sourcesContent": ["a", "b", "a", null, "c", "d"],
                })
            );

            anyhow::Ok(())
        })
        .await
        .unwrap();
    }

    /// Maps without sources referencing the context filesystem must be left unchanged without
    /// reading that filesystem, so it does not even need to be a [`DiskFileSystem`].
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_fileify_source_map_without_matching_sources() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            #[turbo_tasks::function(operation, root)]
            async fn fileify_operation() -> anyhow::Result<Vc<Vec<RcStr>>> {
                let context_path = NullFileSystem.resolved_cell().root().owned().await?;
                let map = StructuredSourceMap::from_json(&source_map_rope(
                    /* source_root */ None,
                    [
                        &*format!("{SOURCE_URL_PROTOCOL_STR}///[other]/a.js"),
                        "https://example.com/b.js",
                    ],
                ))?;
                let absolute = absolute_fileify_source_map(&map, context_path.clone()).await?;
                let relative =
                    relative_fileify_source_map(&map, context_path, rcstr!("../..")).await?;
                Ok(Vc::cell(vec![
                    absolute.to_rope().to_str()?.into(),
                    relative.to_rope().to_str()?.into(),
                ]))
            }

            let results = fileify_operation().read_strongly_consistent().await?;
            let original = StructuredSourceMap::from_json(&source_map_rope(
                None,
                [
                    &*format!("{SOURCE_URL_PROTOCOL_STR}///[other]/a.js"),
                    "https://example.com/b.js",
                ],
            ))?
            .to_rope();
            let original = original.to_str()?;
            assert_eq!(results[0], *original);
            assert_eq!(results[1], *original);

            anyhow::Ok(())
        })
        .await
        .unwrap();
    }
}
