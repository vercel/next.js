use std::{io::Write, path::Path};

use anyhow::{Context, Result};
use async_trait::async_trait;
use bincode::{Decode, Encode};
use serde_json::{Value as JsonValue, json};
use swc_sourcemap::DecodedMap;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{FxIndexMap, PrettyPrintError, ResolvedVc, TryFlatJoinIterExt, Vc, turbofmt};
use turbo_tasks_fs::{
    DiskFileSystem, File, FileContent, FileSystemPath,
    rope::{Rope, RopeBuilder},
};

use crate::{
    SOURCE_URL_PROTOCOL_STR,
    asset::{Asset, AssetContent},
    issue::{Issue, IssueExt, IssueSeverity, IssueStage, StyledString},
    output::{OutputAsset, OutputAssets, OutputAssetsReference, OutputAssetsWithReferenced},
    source::Source,
    source_map::{GenerateSourceMap, SourceMapAsset, SourceMapType},
};

/// A file written as a side effect of transforming a source, such as a webpack loader's
/// `this.emitFile()`.
#[turbo_tasks::value(shared)]
#[derive(Clone, Debug)]
pub struct EmittedFile {
    /// Relative to the [`EmittedFilesLocation`] of the transform that emitted it.
    pub name: RcStr,
    /// The resource whose transform emitted the file, for diagnostics.
    pub origin: FileSystemPath,
    pub content: ResolvedVc<FileContent>,
    /// Unprocessed source map JSON value or original source filename, resolved once the
    /// destination's source map setting is known.
    pub source_map: Option<ResolvedVc<FileContent>>,
    /// Whether the loader marked the asset as already minimized (`assetInfo.minimized`).
    pub minimized: bool,
}

#[turbo_tasks::task_input]
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Encode, Decode)]
pub enum EmittedFileKind {
    JavaScript,
    Css,
}

#[turbo_tasks::value(shared)]
pub enum MinifiedEmittedContent {
    Minified {
        content: ResolvedVc<FileContent>,
        source_map: Option<ResolvedVc<FileContent>>,
    },
    Error(RcStr),
}

#[turbo_tasks::value_trait]
pub trait EmittedFileMinifier {
    #[turbo_tasks::function]
    fn minify(
        self: Vc<Self>,
        content: ResolvedVc<FileContent>,
        source_map: Option<ResolvedVc<FileContent>>,
        kind: EmittedFileKind,
    ) -> Vc<MinifiedEmittedContent>;
}

/// Redirects emitted files matching `from` to `to` with destination-specific settings (for example,
/// a server compiler emitting public files into the client output).
#[turbo_tasks::value(shared)]
#[derive(Clone, Debug)]
pub struct EmittedFilesRebase {
    pub from: FileSystemPath,
    pub to: FileSystemPath,
    pub source_maps: Option<SourceMapType>,
    pub minifier: Option<ResolvedVc<Box<dyn EmittedFileMinifier>>>,
}

/// Where a transform writes the files it emits, like webpack's `output.path`.
#[turbo_tasks::value(shared)]
#[derive(Clone, Debug)]
pub struct EmittedFilesLocation {
    /// File names are relative to this directory.
    pub root: FileSystemPath,
    /// Files outside of this directory are rejected.
    pub boundary: FileSystemPath,
    /// Base path for resolving relative source paths in emitted source maps.
    pub source_root: FileSystemPath,
    /// Source map setting for files written under `root`.
    pub source_maps: Option<SourceMapType>,
    /// Minifier for JavaScript and CSS files written under `root`.
    pub minifier: Option<ResolvedVc<Box<dyn EmittedFileMinifier>>>,
    /// Files inside `from` are written to the same relative path in `to` with its settings.
    pub rebase: Option<EmittedFilesRebase>,
}

/// Source map configuration attached to an [`EmittedOutputAsset`].
#[turbo_tasks::task_input]
#[derive(Clone, Debug, PartialEq, Eq, Hash, Encode, Decode)]
pub struct EmittedSourceMapOptions {
    pub source_root: FileSystemPath,
    pub ty: SourceMapType,
}

fn emitted_file_kind(path: &FileSystemPath) -> Option<EmittedFileKind> {
    match path.extension() {
        Some("js" | "mjs" | "cjs") => Some(EmittedFileKind::JavaScript),
        Some("css") => Some(EmittedFileKind::Css),
        _ => None,
    }
}

/// References `source` as an [`OutputAssetsReference`] if it implements the trait, letting
/// `expand_output_assets` expand its emitted files lazily without eagerly evaluating them here.
#[turbo_tasks::function]
pub fn source_output_assets(source: ResolvedVc<Box<dyn Source>>) -> Vc<OutputAssetsWithReferenced> {
    let Some(reference) = ResolvedVc::try_sidecast::<Box<dyn OutputAssetsReference>>(source) else {
        return OutputAssetsWithReferenced::empty();
    };
    OutputAssetsWithReferenced {
        assets: OutputAssets::empty_resolved(),
        referenced_assets: OutputAssets::empty_resolved(),
        references: ResolvedVc::cell(vec![reference]),
    }
    .cell()
}

/// The output assets for files emitted by a transform of `inner`, together with the ones `inner`
/// references. The transform's files win on the same path, like later webpack loaders overwriting
/// compilation assets.
pub async fn emitted_files_output_assets(
    inner: ResolvedVc<Box<dyn Source>>,
    files: &[ResolvedVc<EmittedFile>],
    location: Option<ResolvedVc<EmittedFilesLocation>>,
) -> Result<Vc<OutputAssetsWithReferenced>> {
    let inner = source_output_assets(*inner);
    let (Some(location), false) = (location, files.is_empty()) else {
        return Ok(inner);
    };
    let location = location.await?;
    let own = files
        .iter()
        .copied()
        .map(async |vc| {
            let file = vc.await?;
            let relative = file.name.as_str();
            if relative.is_empty()
                || relative.ends_with('/')
                || matches!(relative.rsplit('/').next(), Some("." | ".."))
            {
                emitted_file_issue(
                    file.origin.clone(),
                    file.name.clone(),
                    IssueSeverity::Error,
                    rcstr!("names a directory rather than a file"),
                )
                .await?;
                return Ok(None);
            }
            let Some(path) = location
                .root
                .join(relative)
                .ok()
                .filter(|path| path.is_inside_ref(&location.boundary))
            else {
                emitted_file_issue(
                    file.origin.clone(),
                    file.name.clone(),
                    IssueSeverity::Error,
                    rcstr!("is outside of the output directory"),
                )
                .await?;
                return Ok(None);
            };
            let (path, source_maps, minifier) = if let Some(rebase) = &location.rebase
                && let Some(relative) = rebase.from.get_path_to(&path)
            {
                (
                    rebase.to.join(relative)?,
                    rebase.source_maps,
                    rebase.minifier,
                )
            } else {
                (path, location.source_maps, location.minifier)
            };
            let kind = emitted_file_kind(&path);
            let source_map =
                source_maps
                    .filter(|_| kind.is_some())
                    .map(|ty| EmittedSourceMapOptions {
                        source_root: location.source_root.clone(),
                        ty,
                    });
            let minifier = minifier.filter(|_| kind.is_some());
            Ok(Some((
                path.clone(),
                ResolvedVc::upcast::<Box<dyn OutputAsset>>(
                    EmittedOutputAsset::new(path, *vc, source_map, minifier.map(|m| *m))
                        .to_resolved()
                        .await?,
                ),
            )))
        })
        .try_flat_join()
        .await?;
    let own_by_path: FxIndexMap<_, _> = own.into_iter().collect();
    let mut assets = Vec::new();
    for asset in inner.all_assets().await?.iter() {
        if !own_by_path.contains_key(&*asset.path().await?) {
            assets.push(*asset);
        }
    }
    assets.extend(own_by_path.into_values());
    Ok(OutputAssetsWithReferenced::from_assets(Vc::cell(assets)))
}

#[turbo_tasks::value]
struct ProcessedEmittedOutput {
    content: ResolvedVc<FileContent>,
    source_map: Option<ResolvedVc<FileContent>>,
}

#[turbo_tasks::value]
pub struct EmittedOutputAsset {
    path: FileSystemPath,
    file: ResolvedVc<EmittedFile>,
    source_map: Option<EmittedSourceMapOptions>,
    minifier: Option<ResolvedVc<Box<dyn EmittedFileMinifier>>>,
}

#[turbo_tasks::value_impl]
impl EmittedOutputAsset {
    #[turbo_tasks::function]
    pub fn new(
        path: FileSystemPath,
        file: ResolvedVc<EmittedFile>,
        source_map: Option<EmittedSourceMapOptions>,
        minifier: Option<ResolvedVc<Box<dyn EmittedFileMinifier>>>,
    ) -> Vc<Self> {
        Self {
            path,
            file,
            source_map,
            minifier,
        }
        .cell()
    }

    /// The emitted file content without the appended `sourceMappingURL` comment.
    #[turbo_tasks::function]
    pub async fn emitted_content(self: Vc<Self>) -> Result<Vc<FileContent>> {
        let this = self.await?;
        if this.source_map.is_none() && this.minifier.is_none() {
            return Ok(*this.file.await?.content);
        }
        Ok(*self.processed().await?.content)
    }

    /// Whether this asset emits a companion `.map` file.
    #[turbo_tasks::function]
    pub async fn has_source_map(self: Vc<Self>) -> Result<Vc<bool>> {
        let this = self.await?;
        if this.source_map.is_none() {
            return Ok(Vc::cell(false));
        }
        Ok(Vc::cell(self.processed().await?.source_map.is_some()))
    }

    #[turbo_tasks::function]
    async fn processed(&self) -> Result<Vc<ProcessedEmittedOutput>> {
        let file = self.file.await?;
        let mut content = file.content;
        let mut source_map = None;
        if let Some(options) = &self.source_map
            && let Some(raw) = file.source_map
        {
            match &*prepare_emitted_source_map(
                *file.content,
                *raw,
                options.source_root.clone(),
                options.ty,
            )
            .await?
            {
                PreparedSourceMap::Map(map) => source_map = Some(*map),
                PreparedSourceMap::None => {}
                PreparedSourceMap::Invalid(error) => {
                    emitted_file_issue(
                        file.origin.clone(),
                        file.name.clone(),
                        IssueSeverity::Warning,
                        format!("has an invalid source map, which was omitted: {error}").into(),
                    )
                    .await?;
                }
            }
        }
        if let Some(minifier) = self.minifier
            && let Some(kind) = emitted_file_kind(&self.path)
            && (kind == EmittedFileKind::Css || !file.minimized)
        {
            match &*minifier
                .minify(*content, source_map.map(|map| *map), kind)
                .await?
            {
                MinifiedEmittedContent::Minified {
                    content: minified_content,
                    source_map: minified_map,
                } => {
                    content = *minified_content;
                    source_map = *minified_map;
                }
                MinifiedEmittedContent::Error(error) => {
                    emitted_file_issue(
                        file.origin.clone(),
                        file.name.clone(),
                        IssueSeverity::Error,
                        format!("could not be minified: {error}").into(),
                    )
                    .await?;
                }
            }
        }
        Ok(ProcessedEmittedOutput {
            content,
            source_map,
        }
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl OutputAsset for EmittedOutputAsset {
    #[turbo_tasks::function]
    fn path(&self) -> Vc<FileSystemPath> {
        self.path.clone().cell()
    }
}

#[turbo_tasks::value_impl]
impl GenerateSourceMap for EmittedOutputAsset {
    #[turbo_tasks::function]
    async fn generate_source_map(self: Vc<Self>, _ty: SourceMapType) -> Result<Vc<FileContent>> {
        let this = self.await?;
        let Some(map) = self.processed().await?.source_map else {
            return Ok(not_found_file_content());
        };
        let FileContent::Content(file) = &*map.await? else {
            return Ok(not_found_file_content());
        };
        let mut map: JsonValue = serde_json::from_slice(&file.content().to_bytes())?;
        map.as_object_mut()
            .context("emitted source map must be an object")?
            .insert(
                "file".into(),
                JsonValue::String(this.path.file_name().to_string()),
            );
        Ok(FileContent::Content(File::from(serde_json::to_vec(&map)?)).cell())
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for EmittedOutputAsset {
    #[turbo_tasks::function]
    async fn references(self: Vc<Self>) -> Result<Vc<OutputAssetsWithReferenced>> {
        if !*self.has_source_map().await? {
            return Ok(OutputAssetsWithReferenced::empty());
        }
        let this = self.await?;
        let map =
            SourceMapAsset::new_fixed(this.path.clone(), SourceMapType::Full, Vc::upcast(self))
                .to_resolved()
                .await?;
        Ok(OutputAssetsWithReferenced::from_assets(Vc::cell(vec![
            ResolvedVc::upcast(map),
        ])))
    }
}

#[turbo_tasks::value_impl]
impl Asset for EmittedOutputAsset {
    #[turbo_tasks::function]
    async fn content(self: Vc<Self>) -> Result<Vc<AssetContent>> {
        let this = self.await?;
        let content = self.emitted_content();
        if !*self.has_source_map().await? {
            return Ok(AssetContent::file(content));
        }
        let FileContent::Content(file) = &*content.await? else {
            return Ok(AssetContent::file(content));
        };
        let mut bytes = RopeBuilder::default();
        bytes += file.content();
        let name = format!("{}.map", this.path.file_name());
        let url = urlencoding::encode(&name);
        if this.path.extension() == Some("css") {
            write!(bytes, "\n/*# sourceMappingURL={url} */")?;
        } else {
            write!(bytes, "\n//# sourceMappingURL={url}")?;
        }
        Ok(AssetContent::file(
            FileContent::Content(File::from(bytes.build())).cell(),
        ))
    }
}

#[turbo_tasks::function]
fn not_found_file_content() -> Vc<FileContent> {
    FileContent::NotFound.cell()
}

#[turbo_tasks::value]
enum PreparedSourceMap {
    Map(ResolvedVc<FileContent>),
    None,
    Invalid(RcStr),
}

#[turbo_tasks::function]
fn prepared_source_map_none() -> Vc<PreparedSourceMap> {
    PreparedSourceMap::None.cell()
}

#[turbo_tasks::function]
async fn prepare_emitted_source_map(
    content: ResolvedVc<FileContent>,
    map: ResolvedVc<FileContent>,
    source_root: FileSystemPath,
    ty: SourceMapType,
) -> Result<Vc<PreparedSourceMap>> {
    let (FileContent::Content(content), FileContent::Content(map)) =
        (&*content.await?, &*map.await?)
    else {
        return Ok(prepared_source_map_none());
    };
    let map = match serde_json::from_slice(&map.content().to_bytes()) {
        Ok(map) => map,
        Err(error) => return Ok(PreparedSourceMap::Invalid(error.to_string().into()).cell()),
    };
    Ok(
        match prepare_source_map(map, content, &source_root, ty).await {
            Ok(Some(map)) => {
                PreparedSourceMap::Map(FileContent::Content(File::from(map)).resolved_cell()).cell()
            }
            Ok(None) => prepared_source_map_none(),
            Err(error) => {
                PreparedSourceMap::Invalid(format!("{}", PrettyPrintError(&error)).into()).cell()
            }
        },
    )
}

/// A string map names the original source of unchanged content, as in webpack.
/// A [`SourceMapType::Shallow`] map ignores loader-supplied object maps, like webpack's
/// `cheap-source-map`.
/// Never read source contents from disk: the map may be public.
pub async fn prepare_source_map(
    map: JsonValue,
    content: &File,
    source_path: &FileSystemPath,
    ty: SourceMapType,
) -> Result<Option<Rope>> {
    let mut map = match map {
        JsonValue::Object(map) if matches!(ty, SourceMapType::Full) => JsonValue::Object(map),
        JsonValue::String(source) if !source.is_empty() => {
            let Ok(text) = content.content().to_str() else {
                return Ok(None);
            };
            let mappings = std::iter::once("AAAA")
                .chain(std::iter::repeat("AACA"))
                .take(text.split('\n').count())
                .collect::<Vec<_>>()
                .join(";");
            json!({
                "version": 3,
                "sources": [source],
                "sourcesContent": [text],
                "names": [],
                "mappings": mappings,
            })
        }
        _ => return Ok(None),
    };
    let fs = source_path.fs().to_resolved().await?;
    let prefix = format!(
        "{SOURCE_URL_PROTOCOL_STR}///{}/",
        turbofmt!("[{fs}]").await?
    );
    let disk_fs = match ResolvedVc::try_downcast_type::<DiskFileSystem>(fs) {
        Some(disk_fs) => Some((disk_fs, disk_fs.await?)),
        None => None,
    };
    let resolve = |source: &str| -> Option<String> {
        let path = if Path::new(source).is_absolute() {
            let (disk_fs, disk) = disk_fs.as_ref()?;
            disk.try_from_sys_path(*disk_fs, Path::new(source), None)
        } else if let Ok(url) = url::Url::parse(source) {
            let sys_path = url.to_file_path().ok()?;
            let (disk_fs, disk) = disk_fs.as_ref()?;
            disk.try_from_sys_path(*disk_fs, &sys_path, None)
        } else {
            source_path.try_join(&urlencoding::decode(source).ok()?)
        }?;
        Some(format!("{prefix}{}", path.path))
    };
    resolve_sources(&mut map, &resolve)?;
    let map = serde_json::to_vec(&map)?;
    // Index maps are flattened, since consumers such as the minifier expect regular maps.
    Ok(Some(match DecodedMap::from_reader(&*map)? {
        DecodedMap::Index(index) => {
            let mut flattened = Vec::new();
            index.flatten()?.to_writer(&mut flattened)?;
            flattened.into()
        }
        _ => map.into(),
    }))
}

fn resolve_sources(map: &mut JsonValue, resolve: &impl Fn(&str) -> Option<String>) -> Result<()> {
    let map = map
        .as_object_mut()
        .context("source map must be an object")?;
    if let Some(sections) = map.get_mut("sections").and_then(JsonValue::as_array_mut) {
        for section in sections {
            if let Some(map) = section.get_mut("map") {
                resolve_sources(map, resolve)?;
            }
        }
    }
    let source_root = match map.remove("sourceRoot") {
        Some(JsonValue::String(root)) => root,
        _ => String::new(),
    };
    for source in map
        .get_mut("sources")
        .and_then(JsonValue::as_array_mut)
        .into_iter()
        .flatten()
    {
        let Some(name) = source.as_str() else {
            continue;
        };
        let name = if source_root.is_empty() || source_root.ends_with('/') || name.starts_with('/')
        {
            format!("{source_root}{name}")
        } else {
            format!("{source_root}/{name}")
        };
        *source = JsonValue::String(resolve(&name).unwrap_or(name));
    }
    Ok(())
}

#[turbo_tasks::function]
fn emitted_file_issue(
    origin: FileSystemPath,
    name: RcStr,
    severity: IssueSeverity,
    problem: RcStr,
) {
    EmittedFileIssue {
        path: origin,
        severity,
        description: format!(
            "The file {:?} emitted by a webpack loader or PostCSS plugin {problem}.",
            name
        )
        .into(),
    }
    .resolved_cell()
    .emit();
}

#[turbo_tasks::value(shared)]
struct EmittedFileIssue {
    path: FileSystemPath,
    severity: IssueSeverity,
    description: RcStr,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for EmittedFileIssue {
    fn stage(&self) -> IssueStage {
        IssueStage::Emit
    }

    fn severity(&self) -> IssueSeverity {
        self.severity
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.path.clone())
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!("Invalid emitted file")))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Text(self.description.clone())))
    }
}

#[cfg(test)]
mod tests {
    use anyhow::Result;
    use serde_json::json;
    use turbo_rcstr::rcstr;
    use turbo_tasks::{Completion, Vc};
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
    use turbo_tasks_fs::{File, FileContent, FileSystem, VirtualFileSystem};

    use crate::{
        asset::Asset,
        emitted_output::{
            EmittedFile, EmittedOutputAsset, EmittedSourceMapOptions, prepare_source_map,
        },
        output::OutputAssetsReference,
        source_map::{GenerateSourceMap, SourceMapType},
    };

    #[turbo_tasks::function(operation, root)]
    async fn emitted_source_map_operation() -> Result<Vc<Completion>> {
        let root = VirtualFileSystem::new_with_name(rcstr!("emitted-source-map-test"))
            .root()
            .owned()
            .await?;
        let path = root.join("nested/emitted.js")?;
        let map = json!({
            "version": 3,
            "sources": ["original.js"],
            "sourcesContent": ["original"],
            "names": [],
            "mappings": "AAAA",
        });
        let file = EmittedFile {
            name: rcstr!("nested/emitted.js"),
            origin: root.join("input.js")?,
            content: FileContent::Content(File::from("console.log('mapped');")).resolved_cell(),
            source_map: Some(
                FileContent::Content(File::from(serde_json::to_vec(&map)?)).resolved_cell(),
            ),
            minimized: false,
        }
        .cell();
        let asset = EmittedOutputAsset::new(
            path,
            file,
            Some(EmittedSourceMapOptions {
                source_root: root,
                ty: SourceMapType::Full,
            }),
            None,
        );
        let content = asset.content().file_content().await?;
        assert!(
            content
                .as_content()
                .unwrap()
                .content()
                .to_str()?
                .ends_with("//# sourceMappingURL=emitted.js.map")
        );
        let map = asset.generate_source_map(SourceMapType::Full).await?;
        let map: serde_json::Value =
            serde_json::from_slice(&map.as_content().unwrap().content().to_bytes())?;
        assert_eq!(map["file"], "emitted.js");
        assert_eq!(map["sourcesContent"][0], "original");
        let references = asset.references().all_assets().await?;
        assert_eq!(references.len(), 1);
        Ok(Completion::new())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn emitted_source_maps_survive_output_graph() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async {
            emitted_source_map_operation()
                .read_strongly_consistent()
                .await?;
            Ok(())
        })
        .await
        .unwrap();
    }

    #[turbo_tasks::function(operation, root)]
    async fn prepared_source_map_operation() -> Result<Vc<Completion>> {
        let root = VirtualFileSystem::new_with_name(rcstr!("project"))
            .root()
            .owned()
            .await?;
        let content = File::from("first();\nsecond();");
        let prepare = async |map| -> Result<Option<serde_json::Value>> {
            let map = prepare_source_map(map, &content, &root, SourceMapType::Full).await?;
            Ok(map.map(|map| serde_json::from_slice(&map.to_bytes()).unwrap()))
        };
        for (source_root, source, expected) in [
            ("", "original.js", "turbopack:///[project]/original.js"),
            (
                "sources",
                "/original.js",
                "turbopack:///[project]/sources/original.js",
            ),
            (
                "sources",
                "original.js",
                "turbopack:///[project]/sources/original.js",
            ),
            (
                "https://example.com/src",
                "/original.js",
                "https://example.com/src/original.js",
            ),
        ] {
            let map = prepare(json!({
                "version": 3, "sources": [source], "sourceRoot": source_root,
                "names": [], "mappings": "AAAA", "sourcesContent": ["original"],
            }))
            .await?
            .unwrap();
            assert_eq!(map["sources"][0], expected, "root={source_root}");
            assert!(map.get("sourceRoot").is_none());
            assert_eq!(map["sourcesContent"][0], "original");
        }
        let map = prepare(json!("original.js")).await?.unwrap();
        assert_eq!(map["sources"][0], "turbopack:///[project]/original.js");
        assert_eq!(map["sourcesContent"][0], "first();\nsecond();");
        assert_eq!(map["mappings"], "AAAA;AACA");
        for source in [
            "/outside/original.js",
            "../outside.js",
            "webpack://app/a.js",
        ] {
            let map = prepare(json!({
                "version": 3, "sources": [source], "names": [], "mappings": "AAAA",
            }))
            .await?
            .unwrap();
            assert_eq!(map["sources"][0], source);
            assert!(map.get("sourcesContent").is_none());
        }
        let map = prepare(json!({
            "version": 3,
            "sections": [{"offset": {"line": 0, "column": 0}, "map": {
                "version": 3, "sourceRoot": "sources", "sources": ["a.js"],
                "names": [], "mappings": "AAAA",
            }}],
        }))
        .await?
        .unwrap();
        assert!(map.get("sections").is_none());
        assert_eq!(map["sources"][0], "turbopack:///[project]/sources/a.js");
        assert!(prepare(json!(true)).await?.is_none());
        let shallow =
            async |map| prepare_source_map(map, &content, &root, SourceMapType::Shallow).await;
        assert!(
            shallow(json!({ "version": 3, "sources": ["a.js"], "names": [], "mappings": "AAAA" }))
                .await?
                .is_none()
        );
        assert!(shallow(json!("original.js")).await?.is_some());
        assert!(prepare(json!({ "mappings": 5 })).await.is_err());
        Ok(Completion::new())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn emitted_source_maps_are_prepared() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async {
            prepared_source_map_operation()
                .read_strongly_consistent()
                .await?;
            Ok(())
        })
        .await
        .unwrap();
    }
}
