use std::collections::BTreeMap;

use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use bincode::{Decode, Encode};
use indexmap::map::{Entry, OccupiedEntry};
use rustc_hash::FxHashMap;
use tracing::Instrument;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    FxIndexMap, FxIndexSet, NonLocalValue, OrderedAutoMap, OrderedAutoSet, ResolvedVc,
    TryJoinIterExt, ValueDefault, ValueToStringRef, Vc, debug::ValueDebugFormat, turbobail,
};
use turbo_tasks_fs::{DirectoryContent, DirectoryEntry, FileSystemEntryType, FileSystemPath};
use turbopack_core::issue::{Issue, IssueSeverity, IssueStage, Issues, StyledString};

use crate::{
    mode::NextMode,
    next_app::{
        AppPage, AppPageError, AppPath, PageSegment, PageType,
        metadata::{
            GlobalMetadataFileMatch, MetadataFileMatch, match_global_metadata_file,
            match_local_metadata_file, normalize_metadata_route,
        },
    },
    next_import_map::get_next_package,
};

// Next.js ignores underscores for routes but you can use %5f to still serve an underscored
// route.
fn normalize_underscore(string: &str) -> String {
    string.replace("%5F", "_")
}

/// A final route in the app directory.
#[turbo_tasks::value]
#[derive(Default, Debug, Clone)]
pub struct AppDirModules {
    pub page: Option<FileSystemPath>,
    pub layout: Option<FileSystemPath>,
    pub error: Option<FileSystemPath>,
    pub global_error: Option<FileSystemPath>,
    pub global_not_found: Option<FileSystemPath>,
    pub loading: Option<FileSystemPath>,
    pub template: Option<FileSystemPath>,
    pub forbidden: Option<FileSystemPath>,
    pub unauthorized: Option<FileSystemPath>,
    pub not_found: Option<FileSystemPath>,
    pub default: Option<FileSystemPath>,
    pub route: Option<FileSystemPath>,
    pub metadata: Metadata,
}

impl AppDirModules {
    fn without_leaves(&self) -> Self {
        Self {
            page: None,
            layout: self.layout.clone(),
            error: self.error.clone(),
            global_error: self.global_error.clone(),
            global_not_found: self.global_not_found.clone(),
            loading: self.loading.clone(),
            template: self.template.clone(),
            not_found: self.not_found.clone(),
            forbidden: self.forbidden.clone(),
            unauthorized: self.unauthorized.clone(),
            default: None,
            route: None,
            metadata: self.metadata.clone(),
        }
    }
}

/// A single metadata file plus an optional "alt" text file.
#[derive(Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
pub enum MetadataWithAltItem {
    Static {
        path: FileSystemPath,
        alt_path: Option<FileSystemPath>,
    },
    Dynamic {
        path: FileSystemPath,
    },
}

/// A single metadata file.
#[turbo_tasks::task_input]
#[derive(Clone, Debug, Hash, PartialEq, Eq, Encode, Decode)]
pub enum MetadataItem {
    Static { path: FileSystemPath },
    Dynamic { path: FileSystemPath },
}

#[turbo_tasks::function]
pub async fn get_metadata_route_name(meta: MetadataItem) -> Result<Vc<RcStr>> {
    Ok(match meta {
        MetadataItem::Static { path } => Vc::cell(path.file_name().into()),
        MetadataItem::Dynamic { path } => {
            let Some(stem) = path.file_stem() else {
                turbobail!("unable to resolve file stem for metadata item at {path}");
            };

            match stem {
                "manifest" => Vc::cell(rcstr!("manifest.webmanifest")),
                _ => Vc::cell(RcStr::from(stem)),
            }
        }
    })
}

impl MetadataItem {
    pub fn into_path(self) -> FileSystemPath {
        match self {
            MetadataItem::Static { path } => path,
            MetadataItem::Dynamic { path } => path,
        }
    }
}

impl From<MetadataWithAltItem> for MetadataItem {
    fn from(value: MetadataWithAltItem) -> Self {
        match value {
            MetadataWithAltItem::Static { path, .. } => MetadataItem::Static { path },
            MetadataWithAltItem::Dynamic { path } => MetadataItem::Dynamic { path },
        }
    }
}

/// Metadata file that can be placed in any segment of the app directory.
#[derive(Default, Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
pub struct Metadata {
    pub icon: Vec<MetadataWithAltItem>,
    pub apple: Vec<MetadataWithAltItem>,
    pub twitter: Vec<MetadataWithAltItem>,
    pub open_graph_image: Vec<MetadataWithAltItem>,
    /// Static `opengraph-video.<ext>` file. Only a single file per segment is supported.
    pub open_graph_video: Option<MetadataItem>,
    pub sitemap: Option<MetadataItem>,
    // The page indicates where the metadata is defined and captured.
    // The steps for capturing metadata (get_directory_tree) and constructing
    // LoaderTree (directory_tree_to_entrypoints) is separated,
    // and child loader tree can trickle down metadata when clone / merge components calculates
    // the actual path incorrectly with fillMetadataSegment.
    //
    // This is only being used for the static metadata files.
    pub base_page: Option<AppPage>,
}

impl Metadata {
    pub fn is_empty(&self) -> bool {
        let Metadata {
            icon,
            apple,
            twitter,
            open_graph_image,
            open_graph_video,
            sitemap,
            base_page: _,
        } = self;
        icon.is_empty()
            && apple.is_empty()
            && twitter.is_empty()
            && open_graph_image.is_empty()
            && open_graph_video.is_none()
            && sitemap.is_none()
    }
}

/// Metadata files that can be placed in the root of the app directory.
#[turbo_tasks::value]
#[derive(Default, Clone, Debug)]
pub struct GlobalMetadata {
    pub favicon: Option<MetadataItem>,
    pub robots: Option<MetadataItem>,
    pub manifest: Option<MetadataItem>,
}

impl GlobalMetadata {
    pub fn is_empty(&self) -> bool {
        let GlobalMetadata {
            favicon,
            robots,
            manifest,
        } = self;
        favicon.is_none() && robots.is_none() && manifest.is_none()
    }
}

/// The issues found while computing the app structure, i.e. the [`DirectoryTree`] and the
/// [`Entrypoints`].
///
/// The tasks that compute them return their issues with their result instead of emitting them.
/// The entrypoints are read by every route's operation, so emitted issues would be reported for
/// every route, and kept by the routes that aren't compiled again after the issue is fixed.
/// [`emit_entrypoints_issues`] emits them.
type AppStructureIssues = Vec<ResolvedVc<Box<dyn Issue>>>;

#[turbo_tasks::value]
#[derive(Debug)]
pub struct DirectoryTree {
    /// key is e.g. "dashboard", "(dashboard)", "@slot"
    pub subdirectories: BTreeMap<RcStr, ResolvedVc<DirectoryTree>>,
    pub modules: AppDirModules,
    /// The matched convention extension for `not-found.*` in this directory (e.g. `"tsx"` or
    /// `"page.js"`), preserved even when `modules.not_found` resolves through a symlink.
    pub not_found_extension: Option<RcStr>,
    /// The issues of this directory (not of its subdirectories), see [`AppStructureIssues`].
    issues: AppStructureIssues,
}

#[turbo_tasks::value]
#[derive(Clone, Debug)]
struct PlainDirectoryTree {
    /// key is e.g. "dashboard", "(dashboard)", "@slot"
    pub subdirectories: BTreeMap<RcStr, PlainDirectoryTree>,
    pub modules: AppDirModules,
    /// Whether this subtree contains a page or default, including inside parallel routes.
    pub contains_page_or_default: bool,
    /// Flattened URL tree with route groups and parallel routes transparent.
    pub url_tree: UrlSegmentTree,
}

/// A tree representing the URL segment structure, with route groups and parallel
/// routes flattened out. This provides a unified view of all segments at each URL
/// level, regardless of which route group they're defined in.
///
/// For example, given this directory structure:
///
/// ```text
/// app/
/// ├── (group1)/
/// │   └── products/
/// │       └── sale/
/// └── (group2)/
///     └── products/
///         └── [id]/
/// ```
///
/// The UrlSegmentTree would be:
///
/// ```text
/// (root)
/// └── products/
///     ├── sale/
///     └── [id]/
/// ```
///
/// This makes it easy to find all siblings at a given URL level.
#[derive(Clone, Debug, Default, PartialEq, Eq, NonLocalValue, Encode, Decode)]
struct UrlSegmentTree {
    pub children: BTreeMap<RcStr, UrlSegmentTree>,
}

impl UrlSegmentTree {
    fn static_children(&self) -> Vec<RcStr> {
        self.children
            .keys()
            .filter(|name| !is_dynamic_segment(name))
            .cloned()
            .collect()
    }

    fn get_child(&self, segment: &str) -> Option<&UrlSegmentTree> {
        self.children.get(segment)
    }
}

fn build_url_segment_tree_from_subdirs(
    subdirs: &BTreeMap<RcStr, PlainDirectoryTree>,
) -> UrlSegmentTree {
    let mut result = UrlSegmentTree::default();
    build_url_segment_tree_recursive(subdirs, &mut result);
    result
}

/// Recursively builds the URL segment tree by accumulating children at each
/// URL level. Segments from different route groups that share the same URL path
/// are merged together.
///
/// Example: `(group1)/products/sale/` and `(group2)/products/[id]/` both
/// contribute to a single `products/` node containing both `sale/` and `[id]/`.
fn build_url_segment_tree_recursive(
    subdirs: &BTreeMap<RcStr, PlainDirectoryTree>,
    result: &mut UrlSegmentTree,
) {
    for (name, subtree) in subdirs {
        if is_url_transparent_segment(name) {
            // Transparent segments (route groups, parallel routes) don't create
            // a new URL level. Recurse with the same `result` so their children
            // are accumulated at the current level.
            build_url_segment_tree_recursive(&subtree.subdirectories, result);
        } else {
            // Non-transparent segments create a new URL level. Get or create a
            // child node for this segment, then recurse to accumulate its children.
            // Using `or_default()` ensures that if this segment was already added
            // from a different route group, we merge into it rather than replace.
            let child = result.children.entry(name.clone()).or_default();
            build_url_segment_tree_recursive(&subtree.subdirectories, child);
        }
    }
}

#[turbo_tasks::value_impl]
impl DirectoryTree {
    #[turbo_tasks::function]
    pub async fn into_plain(&self) -> Result<Vc<PlainDirectoryTree>> {
        let mut subdirectories = BTreeMap::new();

        for (name, subdirectory) in &self.subdirectories {
            subdirectories.insert(name.clone(), subdirectory.into_plain().owned().await?);
        }

        let contains_page_or_default = self.modules.page.is_some()
            || self.modules.default.is_some()
            || subdirectories
                .values()
                .any(|subdirectory| subdirectory.contains_page_or_default);
        let url_tree = build_url_segment_tree_from_subdirs(&subdirectories);

        Ok(PlainDirectoryTree {
            subdirectories,
            modules: self.modules.clone(),
            contains_page_or_default,
            url_tree,
        }
        .cell())
    }
}

#[turbo_tasks::value(transparent)]
pub struct OptionAppDir(Option<FileSystemPath>);

/// Finds and returns the [DirectoryTree] of the app directory if existing.
#[turbo_tasks::function]
pub async fn find_app_dir(project_path: FileSystemPath) -> Result<Vc<OptionAppDir>> {
    let app = project_path.join("app")?;
    let src_app = project_path.join("src/app")?;
    let app_dir = if *app.get_type().await? == FileSystemEntryType::Directory {
        app
    } else if *src_app.get_type().await? == FileSystemEntryType::Directory {
        src_app
    } else {
        return Ok(Vc::cell(None));
    };

    Ok(Vc::cell(Some(app_dir)))
}

#[turbo_tasks::function]
async fn get_directory_tree(
    dir: FileSystemPath,
    page_extensions: Vc<Vec<RcStr>>,
) -> Result<Vc<DirectoryTree>> {
    let span = tracing::info_span!(
        "read app directory tree",
        name = display(dir.to_string_ref().await?)
    );
    get_directory_tree_internal(dir, page_extensions)
        .instrument(span)
        .await
}

async fn get_directory_tree_internal(
    dir: FileSystemPath,
    page_extensions: Vc<Vec<RcStr>>,
) -> Result<Vc<DirectoryTree>> {
    // DETERMINISM: Entries are sorted by full name below before selecting modules and metadata.
    let DirectoryContent::Entries(entries) = &*dir.read_dir().await? else {
        // the file watcher might invalidate things in the wrong order,
        // and we have to account for the eventual consistency of turbo-tasks
        // so we just return an empty tree here.
        return Ok(DirectoryTree {
            subdirectories: Default::default(),
            modules: AppDirModules::default(),
            not_found_extension: None,
            issues: Vec::new(),
        }
        .cell());
    };
    let page_extensions_value = page_extensions.await?;

    let mut subdirectories = BTreeMap::new();
    let mut modules = AppDirModules::default();
    let mut not_found_extension = None;
    let mut module_extension_priorities = BTreeMap::new();
    let mut issues = AppStructureIssues::new();

    let mut metadata_icon = Vec::new();
    let mut metadata_apple = Vec::new();
    let mut metadata_open_graph_image = Vec::new();
    let mut metadata_twitter = Vec::new();

    // `read_dir` returns entries in the filesystem's order, which differs between filesystems.
    // Iterate them sorted by name, so the result doesn't depend on the filesystem, e.g. which of
    // `route.go` and `route.ts` handles the route when both exist.
    let mut entries = entries.iter().collect::<Vec<_>>();
    entries.sort_unstable_by_key(|(name, _)| *name);

    for (basename, entry) in entries {
        let entry = entry.clone().resolve_symlink().await?;
        match entry {
            DirectoryEntry::File(file) => {
                // Do not process .d.ts files as routes
                if basename.ends_with(".d.ts") {
                    continue;
                }
                if let Some((stem, ext)) = basename.split_once('.')
                    && let Some(priority) = page_extensions_value
                        .iter()
                        .position(|e| e == ext)
                        .or_else(|| (basename == "route.go").then_some(usize::MAX))
                {
                    // Diagnose mixed native and JavaScript handlers even when extension priority
                    // would otherwise discard one of them.
                    if stem == "route"
                        && let Some(existing) = &modules.route
                        && (ext == "go" || existing.path.ends_with(".go"))
                    {
                        issues.push(ResolvedVc::upcast(DirectoryTreeIssue {
                            app_dir: dir.clone(),
                            severity: IssueSeverity::Error,
                            message: StyledString::Text(format!("Conflicting App Router handlers: {} and {}", existing.path, file.path).into()).resolved_cell(),
                        }.resolved_cell()));
                    }
                    // Directory iteration order must not decide which extension wins.
                    // Match webpack's first configured page extension for each special file.
                    // This is the configured order, not the longest-suffix order.
                    if module_extension_priorities
                        .get(stem)
                        .is_none_or(|previous| priority < *previous)
                    {
                        match stem {
                            "page" => modules.page = Some(file.clone()),
                            "layout" => modules.layout = Some(file.clone()),
                            "error" => modules.error = Some(file.clone()),
                            "global-error" => modules.global_error = Some(file.clone()),
                            "global-not-found" => modules.global_not_found = Some(file.clone()),
                            "loading" => modules.loading = Some(file.clone()),
                            "template" => modules.template = Some(file.clone()),
                            "forbidden" => modules.forbidden = Some(file.clone()),
                            "unauthorized" => modules.unauthorized = Some(file.clone()),
                            "not-found" => {
                                modules.not_found = Some(file.clone());
                                not_found_extension = Some(ext.into());
                            }
                            "default" => modules.default = Some(file.clone()),
                            "route" => modules.route = Some(file.clone()),
                            _ => {}
                        }
                        module_extension_priorities.insert(stem, priority);
                    }
                }

                let Some(MetadataFileMatch {
                    metadata_type,
                    number,
                    dynamic,
                }) = match_local_metadata_file(basename.as_str(), &page_extensions_value)
                else {
                    continue;
                };

                let entry = match metadata_type {
                    "icon" => &mut metadata_icon,
                    "apple-icon" => &mut metadata_apple,
                    "twitter-image" => &mut metadata_twitter,
                    "opengraph-image" => &mut metadata_open_graph_image,
                    "opengraph-video" => {
                        // Only a single video file is supported, prefer `.mp4` when both `.mp4`
                        // and `.webm` exist to match the webpack behavior.
                        if modules.metadata.open_graph_video.is_none()
                            || basename.ends_with(".mp4")
                        {
                            modules.metadata.open_graph_video =
                                Some(MetadataItem::Static { path: file });
                        }
                        continue;
                    }
                    "sitemap" => {
                        if dynamic {
                            modules.metadata.sitemap = Some(MetadataItem::Dynamic { path: file });
                        } else {
                            modules.metadata.sitemap = Some(MetadataItem::Static { path: file });
                        }
                        continue;
                    }
                    _ => continue,
                };

                if dynamic {
                    entry.push((number, MetadataWithAltItem::Dynamic { path: file }));
                    continue;
                }

                let file_name = file.file_name();
                let basename = file_name
                    .rsplit_once('.')
                    .map_or(file_name, |(basename, _)| basename);
                let alt_path = file.parent().join(&format!("{basename}.alt.txt"))?;
                let alt_path = matches!(&*alt_path.get_type().await?, FileSystemEntryType::File)
                    .then_some(alt_path);

                entry.push((
                    number,
                    MetadataWithAltItem::Static {
                        path: file,
                        alt_path,
                    },
                ));
            }
            DirectoryEntry::Directory(dir)
                // appDir ignores paths starting with an underscore
                if !basename.starts_with('_') => {
                    let result = get_directory_tree(dir.clone(), page_extensions)
                        .to_resolved()
                        .await?;
                    subdirectories.insert(basename.clone(), result);
                }
            // TODO(WEB-952) handle symlinks in app dir
            _ => {}
        }
    }

    fn sort<T>(mut list: Vec<(Option<u32>, T)>) -> Vec<T> {
        list.sort_by_key(|(num, _)| *num);
        list.into_iter().map(|(_, item)| item).collect()
    }

    modules.metadata.icon = sort(metadata_icon);
    modules.metadata.apple = sort(metadata_apple);
    modules.metadata.twitter = sort(metadata_twitter);
    modules.metadata.open_graph_image = sort(metadata_open_graph_image);

    Ok(DirectoryTree {
        subdirectories,
        modules,
        not_found_extension,
        issues,
    }
    .cell())
}

/// The issues of `directory_tree` and all its subdirectories.
///
/// Only needed for the subdirectories that [`directory_tree_to_entrypoints_internal`] skips,
/// which adds the issues of the directories it visits itself.
#[turbo_tasks::function]
async fn directory_tree_issues(directory_tree: Vc<DirectoryTree>) -> Result<Vc<Issues>> {
    let directory_tree = directory_tree.await?;
    let mut issues = directory_tree.issues.clone();
    for subdirectory in directory_tree.subdirectories.values() {
        issues.extend(directory_tree_issues(**subdirectory).await?.iter().copied());
    }
    Ok(Vc::cell(issues))
}

#[turbo_tasks::value]
#[derive(Debug, Clone)]
pub struct AppPageLoaderTree {
    pub page: AppPage,
    pub segment: RcStr,
    /// Boxed because a list storage keeps its entries inline, which a recursive type can't do.
    pub parallel_routes: OrderedAutoMap<RcStr, Box<AppPageLoaderTree>>,
    pub modules: AppDirModules,
    pub global_metadata: ResolvedVc<GlobalMetadata>,
    /// For dynamic segments, contains the list of static sibling segments that
    /// exist at the same URL path level. Used by the client router to determine
    /// if a prefetch can be reused.
    pub static_siblings: Vec<RcStr>,
}

impl AppPageLoaderTree {
    fn collect_page_files(&self, pages: &mut FxIndexSet<FileSystemPath>) {
        if let Some(page) = &self.modules.page {
            pages.insert(page.clone());
        }

        for tree in self.parallel_routes.values() {
            tree.collect_page_files(pages);
        }
    }

    /// Returns true if there's a page match in this loader tree.
    pub fn has_page(&self) -> bool {
        if &*self.segment == "__PAGE__" {
            return true;
        }

        for (_, tree) in &self.parallel_routes {
            if tree.has_page() {
                return true;
            }
        }

        false
    }

    /// Returns whether the only match in this tree is for a catch-all
    /// route.
    pub fn has_only_catchall(&self) -> bool {
        if &*self.segment == "__PAGE__" && !self.page.is_catchall() {
            return false;
        }

        for (_, tree) in &self.parallel_routes {
            if !tree.has_only_catchall() {
                return false;
            }
        }

        true
    }

    fn contains_catchall_page(&self) -> bool {
        (&*self.segment == "__PAGE__" && self.page.is_catchall())
            || self
                .parallel_routes
                .values()
                .any(|tree| tree.contains_catchall_page())
    }

    fn is_builtin_not_found_default(&self, builtin_default: &FileSystemPath) -> bool {
        &*self.segment == "__DEFAULT__"
            && self.modules.default.as_ref().is_some_and(|default| {
                default.fs == builtin_default.fs && default.path == builtin_default.path
            })
    }

    /// Returns true when a slot declared by its owning layout can only use Next.js' built-in
    /// not-found default. Structural router-state branches can contain the same default without
    /// being renderable slots, so they do not make the matcher incomplete.
    fn contains_declared_builtin_not_found_default(
        &self,
        builtin_default: &FileSystemPath,
        declared_slots: &FxIndexMap<FileSystemPath, FxIndexSet<RcStr>>,
        parent_layout: Option<&FileSystemPath>,
    ) -> bool {
        let owner_layout = self.modules.layout.as_ref().or(parent_layout);

        self.parallel_routes.iter().any(|(slot, tree)| {
            let is_declared_default = tree.is_builtin_not_found_default(builtin_default)
                && owner_layout.is_some_and(|layout| {
                    declared_slots
                        .get(layout)
                        .is_some_and(|slots| slots.contains(slot))
                });

            is_declared_default
                || tree.contains_declared_builtin_not_found_default(
                    builtin_default,
                    declared_slots,
                    owner_layout,
                )
        })
    }

    fn collect_builtin_not_found_defaults(
        &self,
        builtin_default: &FileSystemPath,
        declared_slots: &FxIndexMap<FileSystemPath, FxIndexSet<RcStr>>,
        parent_layout: Option<&FileSystemPath>,
        missing_slots: &mut FxIndexMap<FileSystemPath, FxIndexSet<RcStr>>,
    ) {
        let owner_layout = self.modules.layout.as_ref().or(parent_layout);

        for (slot, tree) in &self.parallel_routes {
            if tree.is_builtin_not_found_default(builtin_default) {
                if let Some(owner_layout) = owner_layout
                    && declared_slots
                        .get(owner_layout)
                        .is_some_and(|slots| slots.contains(slot))
                {
                    missing_slots
                        .entry(owner_layout.clone())
                        .or_default()
                        .insert(slot.clone());
                }
            } else {
                tree.collect_builtin_not_found_defaults(
                    builtin_default,
                    declared_slots,
                    owner_layout,
                    missing_slots,
                );
            }
        }
    }

    /// Returns true when one slot matches through a catch-all while a different slot at the same
    /// level can only render Next.js' built-in not-found default.
    fn has_unmatched_parallel_route(
        &self,
        builtin_default: &FileSystemPath,
        declared_slots: &FxIndexMap<FileSystemPath, FxIndexSet<RcStr>>,
        parent_layout: Option<&FileSystemPath>,
    ) -> bool {
        let owner_layout = self.modules.layout.as_ref().or(parent_layout);
        let slots_at_level = owner_layout.and_then(|layout| declared_slots.get(layout));

        self.parallel_routes.iter().any(|(catchall_key, tree)| {
            slots_at_level.is_some_and(|slots| slots.contains(catchall_key))
                && tree.contains_catchall_page()
                && self.parallel_routes.iter().any(|(default_key, tree)| {
                    default_key != catchall_key
                        && slots_at_level.is_some_and(|slots| slots.contains(default_key))
                        && tree.is_builtin_not_found_default(builtin_default)
                })
        }) || self.parallel_routes.values().any(|tree| {
            tree.has_unmatched_parallel_route(builtin_default, declared_slots, owner_layout)
        })
    }

    /// Returns true if this loader tree contains an intercepting route match.
    pub fn is_intercepting(&self) -> bool {
        if self.page.is_intercepting() && self.has_page() {
            return true;
        }

        for (_, tree) in &self.parallel_routes {
            if tree.is_intercepting() {
                return true;
            }
        }

        false
    }

    /// Returns the specificity of the page (i.e. the number of segments
    /// affecting the path)
    pub fn get_specificity(&self) -> usize {
        if &*self.segment == "__PAGE__" {
            return AppPath::from(self.page.clone()).len();
        }

        let mut specificity = 0;

        for (_, tree) in &self.parallel_routes {
            specificity = specificity.max(tree.get_specificity());
        }

        specificity
    }
}

#[turbo_tasks::value(transparent)]
#[derive(Default)]
pub struct RootParamVecOption(Option<Vec<RcStr>>);

#[turbo_tasks::value_impl]
impl ValueDefault for RootParamVecOption {
    #[turbo_tasks::function]
    fn value_default() -> Vc<Self> {
        Vc::cell(Default::default())
    }
}

#[turbo_tasks::value(transparent)]
pub struct FileSystemPathVec(Vec<FileSystemPath>);

#[turbo_tasks::value_impl]
impl ValueDefault for FileSystemPathVec {
    #[turbo_tasks::function]
    fn value_default() -> Vc<Self> {
        Vc::cell(Vec::new())
    }
}

#[turbo_tasks::task_input]
#[derive(Clone, PartialEq, Eq, Hash, ValueDebugFormat, Debug, Encode, Decode)]
pub enum Entrypoint {
    AppPage {
        pages: Vec<AppPage>,
        loader_tree: ResolvedVc<AppPageLoaderTree>,
        participating_page_files: Vec<FileSystemPath>,
        root_params: ResolvedVc<RootParamVecOption>,
    },
    AppRoute {
        page: AppPage,
        path: FileSystemPath,
        root_params: ResolvedVc<RootParamVecOption>,
    },
    AppGoRoute {
        page: AppPage,
        path: FileSystemPath,
        root_params: ResolvedVc<RootParamVecOption>,
    },
    AppMetadata {
        page: AppPage,
        metadata: MetadataItem,
        root_params: ResolvedVc<RootParamVecOption>,
    },
}

impl Entrypoint {
    pub fn page(&self) -> &AppPage {
        match self {
            Entrypoint::AppPage { pages, .. } => pages.first().unwrap(),
            Entrypoint::AppRoute { page, .. } | Entrypoint::AppGoRoute { page, .. } => page,
            Entrypoint::AppMetadata { page, .. } => page,
        }
    }
    pub fn root_params(&self) -> ResolvedVc<RootParamVecOption> {
        match self {
            Entrypoint::AppPage { root_params, .. } => *root_params,
            Entrypoint::AppRoute { root_params, .. }
            | Entrypoint::AppGoRoute { root_params, .. } => *root_params,
            Entrypoint::AppMetadata { root_params, .. } => *root_params,
        }
    }
}

#[turbo_tasks::value(transparent)]
pub struct Entrypoints(OrderedAutoMap<AppPath, Entrypoint>);

fn is_parallel_route(name: &str) -> bool {
    name.starts_with('@')
}

fn is_group_route(name: &str) -> bool {
    name.starts_with('(') && name.ends_with(')')
}

/// Returns true if this segment is "transparent" from a URL perspective.
/// Route groups like `(marketing)` and parallel routes like `@modal` exist in
/// the file system but don't contribute to the URL path.
fn is_url_transparent_segment(name: &str) -> bool {
    is_group_route(name) || is_parallel_route(name)
}

fn is_dynamic_segment(name: &str) -> bool {
    name.starts_with('[') && name.ends_with(']')
}

fn match_parallel_route(name: &str) -> Option<&str> {
    name.strip_prefix('@')
}

fn conflict_issue(
    app_dir: FileSystemPath,
    e: &'_ OccupiedEntry<'_, AppPath, Entrypoint>,
    a: &str,
    b: &str,
    value_a: &AppPage,
    value_b: &AppPage,
) -> ResolvedVc<Box<dyn Issue>> {
    let item_names = if a == b {
        format!("{a}s")
    } else {
        format!("{a} and {b}")
    };

    ResolvedVc::upcast(
        DirectoryTreeIssue {
            app_dir,
            message: StyledString::Text(
                format!(
                    "Conflicting {} at {}: {a} at {value_a} and {b} at {value_b}",
                    item_names,
                    e.key(),
                )
                .into(),
            )
            .resolved_cell(),
            severity: IssueSeverity::Error,
        }
        .resolved_cell(),
    )
}

fn add_app_page(
    app_dir: FileSystemPath,
    result: &mut FxIndexMap<AppPath, Entrypoint>,
    issues: &mut AppStructureIssues,
    page: AppPage,
    loader_tree: ResolvedVc<AppPageLoaderTree>,
    participating_page_files: Vec<FileSystemPath>,
    root_params: ResolvedVc<RootParamVecOption>,
) {
    let mut e = match result.entry(page.clone().into()) {
        Entry::Occupied(e) => e,
        Entry::Vacant(e) => {
            e.insert(Entrypoint::AppPage {
                pages: vec![page],
                loader_tree,
                participating_page_files,
                root_params,
            });
            return;
        }
    };

    let mut conflict = |existing_name: &str, existing_page: &AppPage| {
        issues.push(conflict_issue(
            app_dir.clone(),
            &e,
            "page",
            existing_name,
            &page,
            existing_page,
        ));
    };

    let value = e.get();
    match value {
        Entrypoint::AppPage {
            pages: existing_pages,
            loader_tree: existing_loader_tree,
            ..
        } => {
            // loader trees should always match for the same path as they are generated by a
            // turbo tasks function
            if *existing_loader_tree != loader_tree {
                conflict("page", existing_pages.first().unwrap());
            }

            let Entrypoint::AppPage {
                pages: stored_pages,
                participating_page_files: stored_page_files,
                ..
            } = e.get_mut()
            else {
                unreachable!("Entrypoint::AppPage was already matched");
            };

            stored_pages.push(page);
            stored_pages.sort();
            for page_file in participating_page_files {
                if !stored_page_files.contains(&page_file) {
                    stored_page_files.push(page_file);
                }
            }
        }
        Entrypoint::AppRoute {
            page: existing_page,
            ..
        }
        | Entrypoint::AppGoRoute {
            page: existing_page,
            ..
        } => {
            conflict("route", existing_page);
        }
        Entrypoint::AppMetadata {
            page: existing_page,
            ..
        } => {
            conflict("metadata", existing_page);
        }
    }
}

fn add_app_route(
    app_dir: FileSystemPath,
    result: &mut FxIndexMap<AppPath, Entrypoint>,
    issues: &mut AppStructureIssues,
    entrypoint: Entrypoint,
) {
    let page = entrypoint.page().clone();
    let e = match result.entry(page.clone().into()) {
        Entry::Occupied(e) => e,
        Entry::Vacant(e) => {
            e.insert(entrypoint);
            return;
        }
    };

    let mut conflict = |existing_name: &str, existing_page: &AppPage| {
        issues.push(conflict_issue(
            app_dir.clone(),
            &e,
            "route",
            existing_name,
            &page,
            existing_page,
        ));
    };

    let value = e.get();
    match value {
        Entrypoint::AppPage { pages, .. } => {
            conflict("page", pages.first().unwrap());
        }
        Entrypoint::AppRoute {
            page: existing_page,
            ..
        }
        | Entrypoint::AppGoRoute {
            page: existing_page,
            ..
        } => {
            conflict("route", existing_page);
        }
        Entrypoint::AppMetadata {
            page: existing_page,
            ..
        } => {
            conflict("metadata", existing_page);
        }
    }
}

fn add_app_metadata_route(
    app_dir: FileSystemPath,
    result: &mut FxIndexMap<AppPath, Entrypoint>,
    issues: &mut AppStructureIssues,
    page: AppPage,
    metadata: MetadataItem,
    root_params: ResolvedVc<RootParamVecOption>,
) {
    let e = match result.entry(page.clone().into()) {
        Entry::Occupied(e) => e,
        Entry::Vacant(e) => {
            e.insert(Entrypoint::AppMetadata {
                page,
                metadata,
                root_params,
            });
            return;
        }
    };

    let mut conflict = |existing_name: &str, existing_page: &AppPage| {
        issues.push(conflict_issue(
            app_dir.clone(),
            &e,
            "metadata",
            existing_name,
            &page,
            existing_page,
        ));
    };

    let value = e.get();
    match value {
        Entrypoint::AppPage { pages, .. } => {
            conflict("page", pages.first().unwrap());
        }
        Entrypoint::AppRoute {
            page: existing_page,
            ..
        }
        | Entrypoint::AppGoRoute {
            page: existing_page,
            ..
        } => {
            conflict("route", existing_page);
        }
        Entrypoint::AppMetadata {
            page: existing_page,
            ..
        } => {
            conflict("metadata", existing_page);
        }
    }
}

/// The [`Entrypoints`] of an app directory, with the issues found while computing them, see
/// [`AppStructureIssues`].
#[turbo_tasks::value]
struct EntrypointsWithIssues {
    entrypoints: ResolvedVc<Entrypoints>,
    issues: AppStructureIssues,
}

fn entrypoints_with_issues(
    app_dir: FileSystemPath,
    page_extensions: Vc<Vec<RcStr>>,
    is_global_not_found_enabled: Vc<bool>,
    explicit_parallel_route_children: Vc<bool>,
    strict_route_matching: Vc<bool>,
    next_mode: Vc<NextMode>,
) -> Vc<EntrypointsWithIssues> {
    directory_tree_to_entrypoints(
        app_dir.clone(),
        get_directory_tree(app_dir.clone(), page_extensions),
        get_global_metadata(app_dir, page_extensions),
        is_global_not_found_enabled,
        explicit_parallel_route_children,
        strict_route_matching,
        next_mode,
        Default::default(),
        Default::default(),
    )
}

/// The entrypoints of an app directory.
///
/// This doesn't emit the issues found while computing them, see [`emit_entrypoints_issues`].
#[turbo_tasks::function]
pub async fn get_entrypoints(
    app_dir: FileSystemPath,
    page_extensions: Vc<Vec<RcStr>>,
    is_global_not_found_enabled: Vc<bool>,
    explicit_parallel_route_children: Vc<bool>,
    strict_route_matching: Vc<bool>,
    next_mode: Vc<NextMode>,
) -> Result<Vc<Entrypoints>> {
    Ok(*entrypoints_with_issues(
        app_dir,
        page_extensions,
        is_global_not_found_enabled,
        explicit_parallel_route_children,
        strict_route_matching,
        next_mode,
    )
    .await?
    .entrypoints)
}

/// Emits the issues found while computing the [`get_entrypoints`] of an app directory (e.g.
/// conflicting routes or a missing root layout).
///
/// They're not emitted by [`get_entrypoints`], because every route's operation reads the
/// entrypoints. Emitted there, they would be reported for every route, and kept by the routes that
/// aren't compiled again after the issue is fixed.
#[turbo_tasks::function]
pub async fn emit_entrypoints_issues(
    app_dir: FileSystemPath,
    page_extensions: Vc<Vec<RcStr>>,
    is_global_not_found_enabled: Vc<bool>,
    explicit_parallel_route_children: Vc<bool>,
    strict_route_matching: Vc<bool>,
    next_mode: Vc<NextMode>,
) -> Result<()> {
    let entrypoints = entrypoints_with_issues(
        app_dir,
        page_extensions,
        is_global_not_found_enabled,
        explicit_parallel_route_children,
        strict_route_matching,
        next_mode,
    )
    .await?;
    for &issue in &entrypoints.issues {
        turbo_tasks::emit(issue);
    }
    Ok(())
}

#[turbo_tasks::value(transparent)]
pub struct CollectedRootParams(OrderedAutoSet<RcStr>);

#[turbo_tasks::function]
pub async fn collect_root_params(
    entrypoints: ResolvedVc<Entrypoints>,
) -> Result<Vc<CollectedRootParams>> {
    let mut collected_root_params = FxIndexSet::<RcStr>::default();
    for (_, entrypoint) in entrypoints.await?.iter() {
        if let Some(ref root_params) = *entrypoint.root_params().await? {
            collected_root_params.extend(root_params.iter().cloned());
        }
    }
    Ok(Vc::cell(collected_root_params.into()))
}

#[turbo_tasks::function]
async fn directory_tree_to_entrypoints(
    app_dir: FileSystemPath,
    directory_tree: Vc<DirectoryTree>,
    global_metadata: Vc<GlobalMetadata>,
    is_global_not_found_enabled: Vc<bool>,
    explicit_parallel_route_children: Vc<bool>,
    strict_route_matching: Vc<bool>,
    next_mode: Vc<NextMode>,
    root_layouts: Vc<FileSystemPathVec>,
    root_params: Vc<RootParamVecOption>,
) -> Result<Vc<EntrypointsWithIssues>> {
    let entrypoints_with_issues = directory_tree_to_entrypoints_internal(
        app_dir.clone(),
        global_metadata,
        is_global_not_found_enabled,
        explicit_parallel_route_children,
        strict_route_matching,
        next_mode,
        rcstr!(""),
        directory_tree,
        AppPage::new(),
        root_layouts,
        root_params,
    );

    if !*strict_route_matching.await? {
        return Ok(entrypoints_with_issues);
    }
    let EntrypointsWithIssues {
        entrypoints,
        issues,
    } = &*entrypoints_with_issues.await?;
    let mut issues = issues.clone();

    let builtin_default = get_next_package(app_dir.clone())
        .await?
        .join("dist/client/components/builtin/default.js")?;
    let entrypoints_ref = (*entrypoints).await?;
    let plain_tree = directory_tree.into_plain().await?;
    let mut declared_slots = FxIndexMap::default();
    collect_declared_parallel_route_slots(&plain_tree, &mut declared_slots);
    let mut candidate_entrypoints = FxIndexMap::default();

    // Loader trees built while walking a subtree may still contain temporary synthesized
    // defaults that disappear when sibling pages are combined. Inspect only the finalized root
    // entrypoints so complete routes are never discarded based on an intermediate tree. This
    // layer retains incomplete static matchers long enough to report their exact slot topology;
    // incomplete catch-all matchers preserve the pruning behavior from the lower layer.
    for (app_path, entrypoint) in entrypoints_ref.iter() {
        let is_incomplete = match entrypoint {
            Entrypoint::AppPage { loader_tree, .. } => loader_tree
                .await?
                .has_unmatched_parallel_route(&builtin_default, &declared_slots, None),
            _ => false,
        };

        if !is_incomplete {
            candidate_entrypoints.insert(app_path.clone(), entrypoint.clone());
        }
    }

    let mut incompatible_parallel_route_slots = Vec::new();
    let mut retained_entrypoints = FxIndexMap::default();

    // Report incomplete static matchers from their finalized loader trees, but still prune them
    // from the matcher set. Interception routes intentionally use synthetic retain markers and
    // therefore follow different reporting rules.
    for (app_path, entrypoint) in &candidate_entrypoints {
        let Entrypoint::AppPage { loader_tree, .. } = entrypoint else {
            retained_entrypoints.insert(app_path.clone(), entrypoint.clone());
            continue;
        };
        let loader_tree = loader_tree.await?;
        if !loader_tree.contains_declared_builtin_not_found_default(
            &builtin_default,
            &declared_slots,
            None,
        ) {
            retained_entrypoints.insert(app_path.clone(), entrypoint.clone());
            continue;
        }
        if app_path.intercepted_path().is_some() {
            continue;
        }

        let mut missing_slots = FxIndexMap::default();
        loader_tree.collect_builtin_not_found_defaults(
            &builtin_default,
            &declared_slots,
            None,
            &mut missing_slots,
        );
        if missing_slots.is_empty() {
            bail!(
                "Invariant: strict route matching retained the incomplete route matcher \
                 `{app_path}`"
            );
        }
        incompatible_parallel_route_slots.extend(
            missing_slots
                .into_iter()
                .map(|(layout, slots)| (layout, app_path.clone(), slots.into_iter().collect())),
        );
    }

    if !incompatible_parallel_route_slots.is_empty() {
        issues.push(ResolvedVc::upcast(
            IncompatibleParallelRouteSlotsIssue {
                app_dir: app_dir.clone(),
                routes: incompatible_parallel_route_slots,
            }
            .resolved_cell(),
        ));
    }

    // This assertion is intentionally separate from the filtering condition above. It guards
    // future changes to entrypoint construction or pruning that might retain an incomplete tree.
    for (app_path, entrypoint) in &retained_entrypoints {
        let Entrypoint::AppPage { loader_tree, .. } = entrypoint else {
            continue;
        };
        if !app_path.contains_interception()
            && loader_tree
                .await?
                .contains_declared_builtin_not_found_default(
                    &builtin_default,
                    &declared_slots,
                    None,
                )
        {
            bail!(
                "Invariant: strict route matching retained the incomplete route matcher \
                 `{app_path}`"
            );
        }
    }

    let ordinary_routes = retained_entrypoints
        .iter()
        .filter_map(|(route, entrypoint)| {
            (!route.contains_interception() && matches!(entrypoint, Entrypoint::AppPage { .. }))
                .then_some(route)
        })
        .collect::<Vec<_>>();
    let missing_canonical_interception_routes = retained_entrypoints
        .iter()
        .filter_map(|(interception_route, entrypoint)| {
            let Entrypoint::AppPage {
                participating_page_files,
                ..
            } = entrypoint
            else {
                return None;
            };
            let canonical_route = interception_route.intercepted_path()?;
            if canonical_route.is_route_pattern_covered_by(ordinary_routes.iter().copied()) {
                return None;
            }

            Some((
                interception_route.clone(),
                canonical_route,
                participating_page_files.first()?.clone(),
            ))
        })
        .collect::<Vec<_>>();
    if !missing_canonical_interception_routes.is_empty() {
        issues.push(ResolvedVc::upcast(
            MissingCanonicalInterceptionRoutesIssue {
                routes: missing_canonical_interception_routes,
            }
            .resolved_cell(),
        ));
    }

    let mut authored_pages = FxIndexSet::default();
    collect_authored_page_files(&plain_tree, &mut authored_pages);

    let mut matched_pages = FxIndexSet::default();
    for entrypoint in retained_entrypoints.values() {
        if let Entrypoint::AppPage {
            participating_page_files,
            ..
        } = entrypoint
        {
            matched_pages.extend(participating_page_files.iter().cloned());
        }
    }

    let unmatched_pages = authored_pages
        .into_iter()
        .filter(|page| !matched_pages.contains(page))
        .collect::<Vec<_>>();
    if !unmatched_pages.is_empty() {
        issues.push(ResolvedVc::upcast(
            UnmatchedAppPagesIssue {
                app_dir,
                pages: unmatched_pages,
            }
            .resolved_cell(),
        ));
    }
    Ok(EntrypointsWithIssues {
        entrypoints: ResolvedVc::cell(retained_entrypoints.into()),
        issues,
    }
    .cell())
}

#[turbo_tasks::value]
struct MissingCanonicalInterceptionRoutesIssue {
    routes: Vec<(AppPath, AppPath, FileSystemPath)>,
}

#[turbo_tasks::value]
struct IncompatibleParallelRouteSlotsIssue {
    app_dir: FileSystemPath,
    routes: Vec<(FileSystemPath, AppPath, Vec<RcStr>)>,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for IncompatibleParallelRouteSlotsIssue {
    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.routes[0].0.clone())
    }

    fn stage(&self) -> IssueStage {
        IssueStage::AppStructure
    }

    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!(
            "Parallel route slots cannot render the same URLs"
        )))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        let mut routes_by_layout = FxIndexMap::<FileSystemPath, Vec<_>>::default();
        for (layout, route, missing_slots) in &self.routes {
            routes_by_layout
                .entry(layout.clone())
                .or_default()
                .push((route.clone(), missing_slots.clone()));
        }

        let mut layouts = routes_by_layout
            .into_iter()
            .map(|(layout, mut routes)| {
                routes.sort_by_cached_key(|(route, _)| route.to_string());
                let layout_path = self
                    .app_dir
                    .get_path_to(&layout)
                    .expect("parallel route layout should be within the app directory")
                    .to_string();
                let routes = routes
                    .into_iter()
                    .map(|(route, missing_slots)| {
                        let missing_slots = missing_slots
                            .iter()
                            .map(|slot| {
                                if &**slot == "children" {
                                    slot.to_string()
                                } else {
                                    format!("@{slot}")
                                }
                            })
                            .collect::<Vec<_>>()
                            .join(", ");
                        format!(
                            "- {route} is missing a matching page or default.tsx in \
                             {missing_slots}"
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                (layout_path, routes)
            })
            .collect::<Vec<_>>();
        layouts.sort_by(|a, b| a.0.cmp(&b.0));
        let layouts = layouts
            .into_iter()
            .map(|(layout_path, routes)| format!("app/{layout_path}\n{routes}"))
            .collect::<Vec<_>>()
            .join("\n\n");

        Ok(Some(StyledString::Text(
            format!(
                "The following layouts have parallel route slots that cannot render the same \
                 URLs:\n{layouts}\n\nEvery URL matched by one slot must have a matching page or \
                 default.tsx in every sibling slot."
            )
            .into(),
        )))
    }
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for MissingCanonicalInterceptionRoutesIssue {
    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.routes[0].2.clone())
    }

    fn stage(&self) -> IssueStage {
        IssueStage::AppStructure
    }

    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!(
            "Interception routes must have a canonical route"
        )))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        let routes = self
            .routes
            .iter()
            .map(|(interception_route, canonical_route, _)| {
                format!("- {interception_route} (expected {canonical_route})")
            })
            .collect::<Vec<_>>()
            .join("\n");
        Ok(Some(StyledString::Text(
            format!(
                "The following interception routes do not have a canonical \
                 route:\n{routes}\n\nEvery interception route must have a matching \
                 non-interception route so the URL can be loaded directly or refreshed."
            )
            .into(),
        )))
    }
}

fn collect_authored_page_files(
    directory_tree: &PlainDirectoryTree,
    pages: &mut FxIndexSet<FileSystemPath>,
) {
    if let Some(page) = &directory_tree.modules.page {
        pages.insert(page.clone());
    }

    for subdirectory in directory_tree.subdirectories.values() {
        collect_authored_page_files(subdirectory, pages);
    }
}

#[turbo_tasks::value]
struct UnmatchedAppPagesIssue {
    app_dir: FileSystemPath,
    pages: Vec<FileSystemPath>,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for UnmatchedAppPagesIssue {
    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.pages[0].clone())
    }

    fn stage(&self) -> IssueStage {
        IssueStage::AppStructure
    }

    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!("Unmatched app pages")))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        let page_paths = self
            .pages
            .iter()
            .map(|page| {
                let relative_path = self
                    .app_dir
                    .get_path_to(page)
                    .expect("authored page should be within the app directory");
                format!("- app/{}", relative_path)
            })
            .collect::<Vec<_>>()
            .join("\n");
        Ok(Some(StyledString::Text(
            format!(
                "The following page files do not match any complete route:\n{page_paths}\n\nEvery \
                 page must be part of at least one complete route. Add matching pages or default \
                 files for the sibling parallel route slots, or remove the unreachable pages."
            )
            .into(),
        )))
    }
}

#[turbo_tasks::value]
struct DuplicateParallelRouteIssue {
    app_dir: FileSystemPath,
    previously_inserted_page: AppPage,
    page: AppPage,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for DuplicateParallelRouteIssue {
    async fn file_path(&self) -> Result<FileSystemPath> {
        self.app_dir.join(&self.page.to_string())
    }

    fn stage(&self) -> IssueStage {
        IssueStage::ProcessModule
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(
            format!(
                "You cannot have two parallel pages that resolve to the same path. Please check \
                 {} and {}.",
                self.previously_inserted_page, self.page
            )
            .into(),
        ))
    }
}

#[turbo_tasks::value]
struct MissingRootLayoutIssue {
    app_dir: FileSystemPath,
    page_path: FileSystemPath,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for MissingRootLayoutIssue {
    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.page_path.clone())
    }

    fn stage(&self) -> IssueStage {
        IssueStage::AppStructure
    }

    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn title(&self) -> Result<StyledString> {
        let page_path = self
            .app_dir
            .get_path_to(&self.page_path)
            .context("page should be within the app directory")?;

        Ok(StyledString::Text(
            format!(
                "{page_path} doesn't have a root layout. To fix this error, make sure every page \
                 has a root layout."
            )
            .into(),
        ))
    }
}

#[turbo_tasks::value]
struct MissingDefaultParallelRouteIssue {
    app_dir: FileSystemPath,
    app_page: AppPage,
    slot_name: RcStr,
}

#[turbo_tasks::function]
fn missing_default_parallel_route_issue(
    app_dir: FileSystemPath,
    app_page: AppPage,
    slot_name: RcStr,
) -> Vc<MissingDefaultParallelRouteIssue> {
    MissingDefaultParallelRouteIssue {
        app_dir,
        app_page,
        slot_name,
    }
    .cell()
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for MissingDefaultParallelRouteIssue {
    async fn file_path(&self) -> Result<FileSystemPath> {
        self.app_dir
            .join(&self.app_page.to_string())?
            .join(&format!("@{}", self.slot_name))
    }

    fn stage(&self) -> IssueStage {
        IssueStage::AppStructure
    }

    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(
            format!(
                "Missing required default.js file for parallel route at {}/@{}",
                self.app_page, self.slot_name
            )
            .into(),
        ))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Stack(vec![
            StyledString::Text(
                format!(
                    "The parallel route slot \"@{}\" is missing a default.js file. When using \
                     parallel routes, each slot must have a default.js file to serve as a \
                     fallback.",
                    self.slot_name
                )
                .into(),
            ),
            StyledString::Text(
                format!(
                    "Create a default.js file at: {}/@{}/default.js",
                    self.app_page, self.slot_name
                )
                .into(),
            ),
        ])))
    }

    fn documentation_link(&self) -> RcStr {
        rcstr!("https://nextjs.org/docs/messages/slot-missing-default")
    }
}

fn page_path_except_parallel(loader_tree: &AppPageLoaderTree) -> Option<AppPage> {
    if loader_tree.page.iter().any(|v| {
        matches!(
            v,
            PageSegment::CatchAll(..)
                | PageSegment::OptionalCatchAll(..)
                | PageSegment::Parallel(..)
        )
    }) {
        return None;
    }

    if loader_tree.modules.page.is_some() {
        return Some(loader_tree.page.clone());
    }

    if let Some(children) = loader_tree.parallel_routes.get("children") {
        return page_path_except_parallel(children);
    }

    None
}

/// Checks if a directory tree has child routes (non-parallel, non-group routes).
/// Leaf segments don't need default.js because there are no child routes
/// that could cause the parallel slot to unmatch.
fn has_child_routes(directory_tree: &PlainDirectoryTree) -> bool {
    for (name, subdirectory) in &directory_tree.subdirectories {
        // Skip parallel routes (start with '@')
        if is_parallel_route(name) {
            continue;
        }

        // Skip route groups, but check if they have pages inside
        if is_group_route(name) {
            // Recursively check if the group has child routes
            if has_child_routes(subdirectory) {
                return true;
            }
            continue;
        }

        // If we get here, it's a regular route segment (child route)
        return true;
    }

    false
}

/// Returns whether the filesystem declares a children slot at this level. Route groups are
/// transparent, while a named slot does not declare children for its parent layout. Once an
/// ordinary branch is entered, route targets inside deeper named slots still make it renderable.
fn has_declared_children_slot(directory_tree: &PlainDirectoryTree) -> bool {
    directory_tree.modules.page.is_some()
        || directory_tree.modules.default.is_some()
        || directory_tree
            .subdirectories
            .iter()
            .filter(|(name, _)| !is_parallel_route(name))
            .any(|(_, subdirectory)| subdirectory.contains_page_or_default)
}

/// Collects named slots at the current URL level. Route groups are transparent, while ordinary
/// segments and parallel routes establish nested levels with their own layout ownership.
fn collect_named_slots_at_level(
    directory_tree: &PlainDirectoryTree,
    slots: &mut FxIndexSet<RcStr>,
) {
    for (name, subdirectory) in &directory_tree.subdirectories {
        if let Some(slot) = match_parallel_route(name) {
            if subdirectory.contains_page_or_default {
                slots.insert(slot.into());
            }
        } else if is_group_route(name) {
            collect_named_slots_at_level(subdirectory, slots);
        }
    }
}

/// Records the filesystem slots owned by each layout. Loader trees can also contain structural
/// branches used to carry parallel-route state; those branches must not participate in matcher
/// completeness unless the owning layout actually declares the slot.
fn collect_declared_parallel_route_slots(
    directory_tree: &PlainDirectoryTree,
    slots_by_layout: &mut FxIndexMap<FileSystemPath, FxIndexSet<RcStr>>,
) {
    if let Some(layout) = &directory_tree.modules.layout {
        let mut slots = FxIndexSet::default();
        if has_declared_children_slot(directory_tree) {
            slots.insert(rcstr!("children"));
        }
        collect_named_slots_at_level(directory_tree, &mut slots);
        slots_by_layout.insert(layout.clone(), slots);
    }

    for subdirectory in directory_tree.subdirectories.values() {
        collect_declared_parallel_route_slots(subdirectory, slots_by_layout);
    }
}

async fn check_duplicate(
    duplicate: &mut FxHashMap<AppPath, AppPage>,
    loader_tree: &AppPageLoaderTree,
    app_dir: FileSystemPath,
    issues: &mut AppStructureIssues,
) -> Result<()> {
    let page_path = page_path_except_parallel(loader_tree);

    if let Some(page_path) = page_path
        && let Some(prev) = duplicate.insert(AppPath::from(page_path.clone()), page_path.clone())
        && prev != page_path
    {
        issues.push(ResolvedVc::upcast(
            DuplicateParallelRouteIssue {
                app_dir: app_dir.clone(),
                previously_inserted_page: prev.clone(),
                page: loader_tree.page.clone(),
            }
            .resolved_cell(),
        ));
    }

    Ok(())
}

/// The loader tree of a route, with the issues found while computing it, see
/// [`AppStructureIssues`].
#[turbo_tasks::value]
struct LoaderTreeWithIssues {
    loader_tree: Option<ResolvedVc<AppPageLoaderTree>>,
    issues: AppStructureIssues,
}

/// Creates the loader tree for a specific route (pathname / [AppPath]).
#[turbo_tasks::function]
async fn directory_tree_to_loader_tree(
    app_dir: FileSystemPath,
    global_metadata: Vc<GlobalMetadata>,
    directory_name: RcStr,
    directory_tree: Vc<DirectoryTree>,
    app_page: AppPage,
    // the page this loader tree is constructed for
    for_app_path: AppPath,
    explicit_parallel_route_children: Vc<bool>,
    strict_route_matching: Vc<bool>,
) -> Result<Vc<LoaderTreeWithIssues>> {
    let plain_tree_vc = directory_tree.into_plain();
    let plain_tree = &*plain_tree_vc.await?;
    let strict_route_matching = *strict_route_matching.await?;
    let mut missing_defaults = Vec::new();
    let mut issues = AppStructureIssues::new();
    let tree = directory_tree_to_loader_tree_internal(
        app_dir.clone(),
        global_metadata,
        directory_name,
        plain_tree,
        app_page.clone(),
        for_app_path,
        *explicit_parallel_route_children.await?,
        AppDirModules::default(),
        Some(&plain_tree.url_tree),
        &mut missing_defaults,
        &mut issues,
    )
    .await?;

    // Strict matching handles incomplete routes after the finalized entrypoint is assembled.
    // Preserve the legacy per-tree missing-default diagnostics when strict matching is disabled.
    if !strict_route_matching {
        for (page, slot) in missing_defaults {
            issues.push(ResolvedVc::upcast(
                missing_default_parallel_route_issue(app_dir.clone(), page, slot)
                    .to_resolved()
                    .await?,
            ));
        }
    }

    Ok(LoaderTreeWithIssues {
        loader_tree: tree.map(AppPageLoaderTree::resolved_cell),
        issues,
    }
    .cell())
}

/// Checks the current module if it needs to be updated with the default page.
/// If the module is already set, update the parent module to the same value.
/// If the parent module is set and module is not set, set the module to the parent module.
/// If the module and the parent module are not set, set them to the default value.
///
/// # Arguments
/// * `app_dir` - The application directory.
/// * `module` - The current module to check and update if it is not set.
/// * `parent_module` - The parent module to update if the current module is set or both are not
///   set.
/// * `file_path` - The file path to the default page if neither the current module nor the parent
///   module is set.
/// * `is_first_layer_group_route` - If true, the module will be overridden with the parent module
///   if it is not set.
async fn check_and_update_module_references(
    app_dir: FileSystemPath,
    module: &mut Option<FileSystemPath>,
    parent_module: &mut Option<FileSystemPath>,
    file_path: &str,
    is_first_layer_group_route: bool,
) -> Result<()> {
    match (module.as_mut(), parent_module.as_mut()) {
        // If the module is set, update the parent module to the same value
        (Some(module), _) => *parent_module = Some(module.clone()),
        // If we are in a first layer group route and we have a parent module, we want to override
        // a nonexistent module with the parent module
        (None, Some(parent_module)) if is_first_layer_group_route => {
            *module = Some(parent_module.clone())
        }
        // If we are not in a first layer group route, and the module is not set, and the parent
        // module is set, we do nothing
        (None, Some(_)) => {}
        // If the module is not set, and the parent module is not set, we override with the default
        // page. This can only happen in the root directory because after this the parent module
        // will always be set.
        (None, None) => {
            let default_page = get_next_package(app_dir).await?.join(file_path)?;
            *module = Some(default_page.clone());
            *parent_module = Some(default_page);
        }
    }

    Ok(())
}

/// Checks if the current directory is the root directory and if the module is not set.
/// If the module is not set, it will be set to the default page.
///
/// # Arguments
/// * `app_dir` - The application directory.
/// * `module` - The module to check and update if it is not set.
/// * `file_path` - The file path to the default page if the module is not set.
async fn check_and_update_global_module_references(
    app_dir: FileSystemPath,
    module: &mut Option<FileSystemPath>,
    file_path: &str,
) -> Result<()> {
    if module.is_none() {
        *module = Some(get_next_package(app_dir).await?.join(file_path)?);
    }

    Ok(())
}

async fn directory_tree_to_loader_tree_internal(
    app_dir: FileSystemPath,
    global_metadata: Vc<GlobalMetadata>,
    directory_name: RcStr,
    directory_tree: &PlainDirectoryTree,
    app_page: AppPage,
    // the page this loader tree is constructed for
    for_app_path: AppPath,
    explicit_parallel_route_children: bool,
    mut parent_modules: AppDirModules,
    url_tree: Option<&UrlSegmentTree>,
    missing_defaults: &mut Vec<(AppPage, RcStr)>,
    issues: &mut AppStructureIssues,
) -> Result<Option<AppPageLoaderTree>> {
    let app_path = AppPath::from(app_page.clone());

    if !for_app_path.contains(&app_path) {
        return Ok(None);
    }

    let mut modules = directory_tree.modules.clone();

    // Capture the current page for the metadata to calculate segment relative to
    // the corresponding page for the static metadata files.
    modules.metadata.base_page = Some(app_page.clone());

    // the root directory in the app dir.
    let is_root_directory = app_page.is_root();

    // If the first layer is a group route, we treat it as root layer
    let is_first_layer_group_route = app_page.is_first_layer_group_route();

    // Handle the non-global modules that should always be overridden for top level groups or set to
    // the default page if they are not set.
    if is_root_directory || is_first_layer_group_route {
        check_and_update_module_references(
            app_dir.clone(),
            &mut modules.not_found,
            &mut parent_modules.not_found,
            "dist/client/components/builtin/not-found.js",
            is_first_layer_group_route,
        )
        .await?;

        check_and_update_module_references(
            app_dir.clone(),
            &mut modules.forbidden,
            &mut parent_modules.forbidden,
            "dist/client/components/builtin/forbidden.js",
            is_first_layer_group_route,
        )
        .await?;

        check_and_update_module_references(
            app_dir.clone(),
            &mut modules.unauthorized,
            &mut parent_modules.unauthorized,
            "dist/client/components/builtin/unauthorized.js",
            is_first_layer_group_route,
        )
        .await?;
    }

    if is_root_directory {
        check_and_update_global_module_references(
            app_dir.clone(),
            &mut modules.global_error,
            "dist/client/components/builtin/global-error.js",
        )
        .await?;
    }

    // For dynamic segments like [id], find all static siblings at the same URL level.
    // This is used by the client to determine if a prefetch can be reused when
    // navigating between routes that share the same parent layout.
    let static_siblings: Vec<RcStr> = if is_dynamic_segment(&directory_name) {
        url_tree
            .map(|t| {
                t.static_children()
                    .into_iter()
                    .filter(|s| s != &directory_name)
                    .collect()
            })
            .unwrap_or_default()
    } else {
        // Static segments don't need sibling info - only dynamic segments use it
        Vec::new()
    };

    let mut tree = AppPageLoaderTree {
        page: app_page.clone(),
        segment: directory_name.clone(),
        parallel_routes: OrderedAutoMap::default(),
        modules: modules.without_leaves(),
        global_metadata: global_metadata.to_resolved().await?,
        static_siblings,
    };

    let current_level_is_parallel_route = is_parallel_route(&directory_name);

    if current_level_is_parallel_route {
        tree.segment = rcstr!("(__SLOT__)");
    }

    if let Some(page) = (app_path == for_app_path || app_path.is_catchall())
        .then_some(modules.page)
        .flatten()
    {
        tree.parallel_routes.insert(
            rcstr!("children"),
            Box::new(AppPageLoaderTree {
                page: app_page.clone(),
                segment: rcstr!("__PAGE__"),
                parallel_routes: OrderedAutoMap::default(),
                modules: AppDirModules {
                    page: Some(page),
                    metadata: modules.metadata,
                    ..Default::default()
                },
                global_metadata: global_metadata.to_resolved().await?,
                static_siblings: Vec::new(),
            }),
        );
    }

    let mut duplicate = FxHashMap::default();

    // Root/transparent segments don't consume a URL level; others descend.
    let child_url_tree: Option<&UrlSegmentTree> =
        if directory_name.is_empty() || is_url_transparent_segment(&directory_name) {
            url_tree
        } else {
            url_tree.and_then(|t| t.get_child(&directory_name))
        };

    for (subdir_name, subdirectory) in &directory_tree.subdirectories {
        let parallel_route_key = match_parallel_route(subdir_name);

        let mut child_app_page = app_page.clone();
        let mut illegal_path_error = None;

        // When constructing the app_page fails (e. g. due to limitations of the order),
        // we only want to emit the error when there are actual pages below that
        // directory.
        match child_app_page.push_str(&normalize_underscore(subdir_name)) {
            Ok(()) => {}
            // Routes nested inside a catch-all segment can never be matched, so they can't be
            // part of this loader tree. `directory_tree_to_entrypoints_internal` reports them.
            Err(AppPageError::SegmentAfterCatchAll { .. }) => continue,
            Err(e) => illegal_path_error = Some(e),
        }

        // The recursive call returns `None` without any side effects when the child can't
        // contain `for_app_path`. Check that up front so that building the loader tree for a
        // single route doesn't recurse into (and clone state for) every sibling directory,
        // which is quadratic in the number of sibling routes. A `None` subtree is still handled
        // below exactly as if it had been returned by the recursive call.
        let subtree = if for_app_path.contains_page(&child_app_page) {
            Box::pin(directory_tree_to_loader_tree_internal(
                app_dir.clone(),
                global_metadata,
                subdir_name.clone(),
                subdirectory,
                child_app_page,
                for_app_path.clone(),
                explicit_parallel_route_children,
                parent_modules.clone(),
                child_url_tree,
                missing_defaults,
                issues,
            ))
            .await?
        } else {
            None
        };

        if let Some(illegal_path) = subtree.as_ref().and(illegal_path_error) {
            return Err(illegal_path.into());
        }

        if let Some(subtree) = subtree {
            if let Some(key) = parallel_route_key {
                // Validate that parallel routes (except "children") have a default.js file.
                // This validation matches the webpack loader's logic but is implemented
                // differently due to Turbopack's single-pass recursive processing.

                // Check if we're inside a catch-all route (i.e., the parallel route is a child
                // of a catch-all segment). Only skip validation if the slot is UNDER a catch-all.
                // For example:
                //   /[...catchAll]/@slot - is_inside_catchall = true (skip validation) ✓
                //   /@slot/[...catchAll] - is_inside_catchall = false (require default) ✓
                // The catch-all provides fallback behavior, so default.js is not required.
                let is_inside_catchall = app_page.is_catchall();

                // Check if this is a leaf segment (no child routes).
                // Leaf segments don't need default.js because there are no child routes
                // that could cause the parallel slot to unmatch. For example:
                //   /repo-overview/@slot/page with no child routes - is_leaf_segment = true (skip
                // validation) ✓   /repo-overview/@slot/page with
                // /repo-overview/child/page - is_leaf_segment = false (require default) ✓
                // This also handles route groups correctly by filtering them out.
                let is_leaf_segment = !has_child_routes(directory_tree);

                // Turbopack-specific: Check if the parallel slot has matching child routes.
                // In webpack, this is checked implicitly via the two-phase processing:
                // slots with content are processed first and skip validation in the second phase.
                // In Turbopack's single-pass approach, we check directly if the slot has child
                // routes. If the slot has child routes that match the parent's
                // child routes, it can render content for those routes and doesn't
                // need a default. For example:
                //   /parent/@slot/page + /parent/@slot/child + /parent/child - slot_has_children =
                // true (skip validation) ✓   /parent/@slot/page + /parent/child (no
                // @slot/child) - slot_has_children = false (require default) ✓
                let slot_has_children = has_child_routes(subdirectory);

                if key != "children"
                    && subdirectory.modules.default.is_none()
                    && !is_inside_catchall
                    && !is_leaf_segment
                    && !slot_has_children
                {
                    missing_defaults.push((app_page.clone(), key.into()));
                }

                tree.parallel_routes.insert(key.into(), Box::new(subtree));
                continue;
            }

            // skip groups which don't have a page match.
            if is_group_route(subdir_name) && !subtree.has_page() {
                continue;
            }

            if subtree.has_page() {
                check_duplicate(&mut duplicate, &subtree, app_dir.clone(), issues).await?;
            }

            if let Some(current_tree) = tree.parallel_routes.get("children") {
                if current_tree.has_only_catchall()
                    && (!subtree.has_only_catchall()
                        || current_tree.get_specificity() < subtree.get_specificity())
                {
                    tree.parallel_routes
                        .insert(rcstr!("children"), Box::new(subtree.clone()));
                }
            } else {
                tree.parallel_routes
                    .insert(rcstr!("children"), Box::new(subtree));
            }
        } else if let Some(key) = parallel_route_key {
            bail!(
                "missing page or default for parallel route `{}` (page: {})",
                key,
                app_page
            );
        }
    }

    // An interception match is a partial update of its host's slots. Retain
    // every non-intercepting sibling above the interception marker, but keep
    // normal matching semantics inside the newly selected subtree.
    let is_interception_host = !app_path.contains_interception()
        && tree
            .parallel_routes
            .iter()
            .any(|(_, parallel_tree)| parallel_tree.is_intercepting());

    if is_interception_host {
        let keys_to_replace = tree
            .parallel_routes
            .iter()
            .filter(|(_, parallel_tree)| !parallel_tree.is_intercepting())
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        let is_inside_catchall = app_page.is_catchall();
        let is_leaf_segment = !has_child_routes(directory_tree);

        for key in keys_to_replace {
            let subdir_name: RcStr = format!("@{key}").into();

            let default = if key == "children" {
                modules.default.clone()
            } else if let Some(subdirectory) = directory_tree.subdirectories.get(&subdir_name) {
                subdirectory.modules.default.clone()
            } else {
                None
            };
            let slot_has_children = directory_tree
                .subdirectories
                .get(&subdir_name)
                .is_some_and(has_child_routes);

            // Only emit the issue if this is not the children slot and there's no default
            // component. The ordinary children route does not require a default.js file.
            // Also skip validation if the slot is UNDER a catch-all route or if this is a
            // leaf segment (no child routes), or if the slot has matching child routes.
            if default.is_none()
                && key != "children"
                && !is_inside_catchall
                && !is_leaf_segment
                && !slot_has_children
            {
                missing_defaults.push((app_page.clone(), key.clone()));
            }

            tree.parallel_routes.insert(
                key.clone(),
                Box::new(
                    retained_route_tree(app_dir.clone(), global_metadata, app_page.clone()).await?,
                ),
            );
        }
    }

    if tree.parallel_routes.is_empty() {
        if modules.default.is_some() || current_level_is_parallel_route {
            tree = default_route_tree(
                app_dir.clone(),
                global_metadata,
                app_page.clone(),
                modules.default.clone(),
                rcstr!("children"),
                for_app_path.clone(),
            )
            .await?;
        } else {
            return Ok(None);
        }
    } else if tree.parallel_routes.get("children").is_none()
        && (!explicit_parallel_route_children || has_declared_children_slot(directory_tree))
    {
        // `children` is only a slot when this level has ordinary route
        // content. Named-only layouts can carry their parallel route state
        // directly without a synthetic default child.
        let children = if is_interception_host {
            retained_route_tree(app_dir.clone(), global_metadata, app_page.clone()).await?
        } else {
            default_route_tree(
                app_dir.clone(),
                global_metadata,
                app_page.clone(),
                modules.default.clone(),
                rcstr!("children"),
                for_app_path.clone(),
            )
            .await?
        };
        tree.parallel_routes
            .insert(rcstr!("children"), Box::new(children));
    }

    Ok(Some(tree))
}

async fn default_route_tree(
    app_dir: FileSystemPath,
    global_metadata: Vc<GlobalMetadata>,
    app_page: AppPage,
    default_component: Option<FileSystemPath>,
    slot_name: RcStr,
    for_app_path: AppPath,
) -> Result<AppPageLoaderTree> {
    let default = if let Some(default) = default_component {
        default
    } else {
        let contains_interception = for_app_path.contains_interception();

        // Legacy slot discovery can synthesize a children slot inside an
        // interception subtree even when no ordinary route declares it.
        // Explicit children detection omits that structural child; this
        // fallback remains for applications that disable the flag.
        let default_file = if contains_interception && slot_name == "children" {
            "dist/client/components/builtin/default-null.js"
        } else {
            "dist/client/components/builtin/default.js"
        };

        get_next_package(app_dir).await?.join(default_file)?
    };

    synthetic_default_route_tree(global_metadata, app_page, default).await
}

async fn retained_route_tree(
    app_dir: FileSystemPath,
    global_metadata: Vc<GlobalMetadata>,
    app_page: AppPage,
) -> Result<AppPageLoaderTree> {
    let default_null = get_next_package(app_dir)
        .await?
        .join("dist/client/components/builtin/default-null.js")?;
    synthetic_default_route_tree(global_metadata, app_page, default_null).await
}

async fn synthetic_default_route_tree(
    global_metadata: Vc<GlobalMetadata>,
    app_page: AppPage,
    default: FileSystemPath,
) -> Result<AppPageLoaderTree> {
    Ok(AppPageLoaderTree {
        page: app_page,
        segment: rcstr!("__DEFAULT__"),
        parallel_routes: OrderedAutoMap::default(),
        modules: AppDirModules {
            default: Some(default),
            ..Default::default()
        },
        global_metadata: global_metadata.to_resolved().await?,
        static_siblings: Vec::new(),
    })
}

#[turbo_tasks::function]
async fn directory_tree_to_entrypoints_internal(
    app_dir: FileSystemPath,
    global_metadata: ResolvedVc<GlobalMetadata>,
    is_global_not_found_enabled: Vc<bool>,
    explicit_parallel_route_children: Vc<bool>,
    strict_route_matching: Vc<bool>,
    next_mode: Vc<NextMode>,
    directory_name: RcStr,
    directory_tree: Vc<DirectoryTree>,
    app_page: AppPage,
    root_layouts: ResolvedVc<FileSystemPathVec>,
    root_params: ResolvedVc<RootParamVecOption>,
) -> Result<Vc<EntrypointsWithIssues>> {
    let span = tracing::info_span!("build layout trees", name = display(&app_page));
    directory_tree_to_entrypoints_internal_untraced(
        app_dir,
        global_metadata,
        is_global_not_found_enabled,
        explicit_parallel_route_children,
        strict_route_matching,
        next_mode,
        directory_name,
        directory_tree,
        app_page,
        root_layouts,
        root_params,
    )
    .instrument(span)
    .await
}

async fn directory_tree_to_entrypoints_internal_untraced(
    app_dir: FileSystemPath,
    global_metadata: ResolvedVc<GlobalMetadata>,
    is_global_not_found_enabled: Vc<bool>,
    explicit_parallel_route_children: Vc<bool>,
    strict_route_matching: Vc<bool>,
    next_mode: Vc<NextMode>,
    directory_name: RcStr,
    directory_tree: Vc<DirectoryTree>,
    app_page: AppPage,
    root_layouts: ResolvedVc<FileSystemPathVec>,
    root_params: ResolvedVc<RootParamVecOption>,
) -> Result<Vc<EntrypointsWithIssues>> {
    let mut result = FxIndexMap::default();
    let mut issues = AppStructureIssues::new();

    let directory_tree_vc = directory_tree;
    let directory_tree = &*directory_tree.await?;
    issues.extend(directory_tree.issues.iter().copied());

    let subdirectories = &directory_tree.subdirectories;
    let modules = &directory_tree.modules;
    // Route can have its own segment config, also can inherit from the layout root
    // segment config. https://nextjs.org/docs/app/building-your-application/rendering/edge-and-nodejs-runtimes#segment-runtime-option
    // Pass down layouts from each tree to apply segment config when adding route.
    let root_layouts = if let Some(layout) = &modules.layout {
        let mut layouts = root_layouts.owned().await?;
        layouts.push(layout.clone());
        ResolvedVc::cell(layouts)
    } else {
        root_layouts
    };

    // TODO: `root_layouts` is a misnomer, they're just parent layouts
    let root_params = if root_params.await?.is_none() && (*root_layouts.await?).len() == 1 {
        // found a root layout. the params up-to-and-including this point are the root params
        // for all child segments
        ResolvedVc::cell(Some(
            app_page
                .0
                .iter()
                .filter_map(|segment| match segment {
                    PageSegment::Dynamic(param)
                    | PageSegment::CatchAll(param)
                    | PageSegment::OptionalCatchAll(param) => Some(param.clone()),
                    _ => None,
                })
                .collect::<Vec<RcStr>>(),
        ))
    } else {
        root_params
    };

    if let Some(page_path) = &modules.page {
        if root_layouts.await?.is_empty() {
            issues.push(ResolvedVc::upcast(
                MissingRootLayoutIssue {
                    app_dir: app_dir.clone(),
                    page_path: page_path.clone(),
                }
                .resolved_cell(),
            ));
        }

        let app_path = AppPath::from(app_page.clone());

        let LoaderTreeWithIssues {
            loader_tree,
            issues: loader_tree_issues,
        } = &*directory_tree_to_loader_tree(
            app_dir.clone(),
            *global_metadata,
            directory_name.clone(),
            directory_tree_vc,
            app_page.clone(),
            app_path,
            explicit_parallel_route_children,
            strict_route_matching,
        )
        .await?;
        issues.extend(loader_tree_issues.iter().copied());

        let loader_tree =
            loader_tree.context("loader tree should be created for a page/default")?;
        let mut participating_page_files = FxIndexSet::default();
        loader_tree
            .await?
            .collect_page_files(&mut participating_page_files);
        add_app_page(
            app_dir.clone(),
            &mut result,
            &mut issues,
            app_page.complete(PageType::Page)?,
            loader_tree,
            participating_page_files.into_iter().collect(),
            root_params,
        );
    }

    if let Some(route) = &modules.route {
        let page = app_page.complete(PageType::Route)?;
        let entrypoint = if route.path.ends_with("/route.go") {
            Entrypoint::AppGoRoute {
                page,
                path: route.clone(),
                root_params,
            }
        } else {
            Entrypoint::AppRoute {
                page,
                path: route.clone(),
                root_params,
            }
        };
        add_app_route(app_dir.clone(), &mut result, &mut issues, entrypoint);
    }

    let Metadata {
        icon,
        apple,
        twitter,
        open_graph_image,
        open_graph_video,
        sitemap,
        base_page: _,
    } = &modules.metadata;

    for meta in sitemap
        .iter()
        .cloned()
        .chain(open_graph_video.iter().cloned())
        .chain(icon.iter().cloned().map(MetadataItem::from))
        .chain(apple.iter().cloned().map(MetadataItem::from))
        .chain(twitter.iter().cloned().map(MetadataItem::from))
        .chain(open_graph_image.iter().cloned().map(MetadataItem::from))
    {
        let route_name = get_metadata_route_name(meta.clone()).await?;
        let metadata_page = match app_page.clone_push_str(&route_name) {
            Ok(metadata_page) => metadata_page,
            // A metadata file inside a catch-all segment would create a route like
            // `/[...slug]/opengraph-image`, which can never be matched. Report it instead of
            // failing the whole app.
            Err(AppPageError::SegmentAfterCatchAll { catch_all, .. }) => {
                let (MetadataItem::Static { path } | MetadataItem::Dynamic { path }) = &meta;
                issues.push(ResolvedVc::upcast(
                    NestedInCatchAllSegmentIssue {
                        path: path.clone(),
                        catch_all_segment: catch_all.to_string().into(),
                        metadata_route: Some(format!("{app_page}/{route_name}").into()),
                    }
                    .resolved_cell(),
                ));
                continue;
            }
            Err(err) => return Err(err.into()),
        };

        add_app_metadata_route(
            app_dir.clone(),
            &mut result,
            &mut issues,
            normalize_metadata_route(metadata_page)?,
            meta,
            root_params,
        );
    }

    // root path: /
    if app_page.is_root() {
        let GlobalMetadata {
            favicon,
            robots,
            manifest,
        } = &*global_metadata.await?;

        for meta in favicon.iter().chain(robots.iter()).chain(manifest.iter()) {
            let app_page =
                app_page.clone_push_str(&get_metadata_route_name(meta.clone()).await?)?;

            add_app_metadata_route(
                app_dir.clone(),
                &mut result,
                &mut issues,
                normalize_metadata_route(app_page)?,
                meta.clone(),
                root_params,
            );
        }

        let mut modules = directory_tree.modules.clone();

        // Determine if we enable the global not-found feature.
        let is_global_not_found_enabled = *is_global_not_found_enabled.await?;
        let use_global_not_found =
            is_global_not_found_enabled || modules.global_not_found.is_some();

        if modules.layout.is_none()
            && !use_global_not_found
            && let Some(not_found_file) = &modules.not_found
        {
            let (detected_not_found, global_not_found) =
                if let Some(ext) = &directory_tree.not_found_extension {
                    (
                        app_dir.join(&format!("not-found.{ext}"))?,
                        app_dir.join(&format!("global-not-found.{ext}"))?,
                    )
                } else {
                    let not_found_ext = not_found_file
                        .file_name()
                        .strip_prefix("not-found")
                        .unwrap_or_default();
                    (
                        not_found_file.clone(),
                        app_dir.join(&format!("global-not-found{not_found_ext}"))?,
                    )
                };
            issues.push(ResolvedVc::upcast(
                DirectoryTreeIssue {
                    severity: IssueSeverity::Warning,
                    app_dir: detected_not_found.clone(),
                    message: StyledString::Line(vec![
                        StyledString::Text(rcstr!("Detected ")),
                        StyledString::Code(detected_not_found.path),
                        StyledString::Text(rcstr!(" without a root layout in ")),
                        StyledString::Code(app_dir.path.clone()),
                        StyledString::Text(rcstr!(
                            ". Next.js wraps unmatched 404 responses in a minimal built-in "
                        )),
                        StyledString::Code(rcstr!("<html><body>")),
                        StyledString::Text(rcstr!(" layout without lang/dir attributes. Use ")),
                        StyledString::Code(global_not_found.path),
                        StyledString::Text(rcstr!(" instead to customize the root 404 document.")),
                    ])
                    .resolved_cell(),
                }
                .resolved_cell(),
            ));
        }

        // fill in the default modules for the not-found entrypoint
        if modules.layout.is_none() {
            modules.layout = Some(
                get_next_package(app_dir.clone())
                    .await?
                    .join("dist/client/components/builtin/layout.js")?,
            );
        }

        if modules.not_found.is_none() {
            modules.not_found = Some(
                get_next_package(app_dir.clone())
                    .await?
                    .join("dist/client/components/builtin/not-found.js")?,
            );
        }
        if modules.forbidden.is_none() {
            modules.forbidden = Some(
                get_next_package(app_dir.clone())
                    .await?
                    .join("dist/client/components/builtin/forbidden.js")?,
            );
        }
        if modules.unauthorized.is_none() {
            modules.unauthorized = Some(
                get_next_package(app_dir.clone())
                    .await?
                    .join("dist/client/components/builtin/unauthorized.js")?,
            );
        }
        if modules.global_error.is_none() {
            modules.global_error = Some(
                get_next_package(app_dir.clone())
                    .await?
                    .join("dist/client/components/builtin/global-error.js")?,
            );
        }

        // Next.js has this logic in "collect-app-paths", where the root not-found page
        // is considered as its own entry point.

        let not_found_root_modules = modules.without_leaves();
        let not_found_tree = AppPageLoaderTree {
            page: app_page.clone(),
            segment: directory_name.clone(),
            parallel_routes: OrderedAutoMap::from_iter([(
                rcstr!("children"),
                Box::new(AppPageLoaderTree {
                    page: app_page.clone(),
                    segment: rcstr!("/_not-found"),
                    parallel_routes: OrderedAutoMap::from_iter([(
                        rcstr!("children"),
                        Box::new(AppPageLoaderTree {
                            // Keep the root identity so the synthetic leaf does not contribute
                            // runtime or deployment config, matching webpack's layout inheritance.
                            page: app_page.clone(),
                            segment: rcstr!("__PAGE__"),
                            parallel_routes: OrderedAutoMap::default(),
                            modules: if use_global_not_found {
                                // if global-not-found.js is present:
                                // leaf module only keeps page pointing to empty-stub
                                AppDirModules {
                                    // page is built-in/empty-stub
                                    page: Some(
                                        get_next_package(app_dir.clone())
                                            .await?
                                            .join("dist/client/components/builtin/empty-stub.js")?,
                                    ),
                                    ..Default::default()
                                }
                            } else {
                                // if global-not-found.js is not present:
                                // we search if we can compose root layout with the root
                                // not-found.js;
                                AppDirModules {
                                    page: match modules.not_found {
                                        Some(v) => Some(v),
                                        None => {
                                            Some(get_next_package(app_dir.clone()).await?.join(
                                                "dist/client/components/builtin/not-found.js",
                                            )?)
                                        }
                                    },
                                    ..Default::default()
                                }
                            },
                            global_metadata,
                            static_siblings: Vec::new(),
                        }),
                    )]),
                    modules: AppDirModules {
                        ..Default::default()
                    },
                    global_metadata,
                    static_siblings: Vec::new(),
                }),
            )]),
            modules: AppDirModules {
                // `global-not-found.js` does not need a layout since it's included.
                // Skip it if it's present.
                // Otherwise, we need to compose it with the root layout to compose with
                // not-found.js boundary.
                layout: if use_global_not_found {
                    match modules.global_not_found {
                        Some(v) => Some(v),
                        None => Some(
                            get_next_package(app_dir.clone())
                                .await?
                                .join("dist/client/components/builtin/global-not-found.js")?,
                        ),
                    }
                } else {
                    modules.layout
                },
                ..not_found_root_modules
            },
            global_metadata,
            static_siblings: Vec::new(),
        }
        .resolved_cell();

        {
            let app_page = app_page
                .clone_push_str("_not-found")?
                .complete(PageType::Page)?;

            add_app_page(
                app_dir.clone(),
                &mut result,
                &mut issues,
                app_page,
                not_found_tree,
                Vec::new(),
                root_params,
            );
        }

        // Create production global error page only in build mode
        // This aligns with webpack: default Pages entries (including /_error) are only added when
        // the build isn't app-only. If the build is app-only (no user pages/api), we should still
        // expose the app global error so runtime errors render, but we shouldn't emit it otherwise.
        if matches!(*next_mode.await?, NextMode::Build) {
            // Create a `_global-error/page` route using user's global-error.js or built-in
            // fallback.
            let next_package = get_next_package(app_dir.clone()).await?;
            let global_error_tree = AppPageLoaderTree {
                page: app_page.clone(),
                segment: directory_name.clone(),
                parallel_routes: OrderedAutoMap::from_iter([(
                    rcstr!("children"),
                    Box::new(AppPageLoaderTree {
                        page: app_page.clone(),
                        segment: rcstr!("__PAGE__"),
                        parallel_routes: OrderedAutoMap::default(),
                        modules: AppDirModules {
                            page: Some(
                                next_package.join("dist/client/components/builtin/app-error.js")?,
                            ),
                            ..Default::default()
                        },
                        global_metadata,
                        static_siblings: Vec::new(),
                    }),
                )]),
                // global-error is needed for getGlobalErrorStyles to work during rendering.
                // Use user's custom global-error if defined, otherwise builtin fallback.
                modules: AppDirModules {
                    global_error: modules.global_error.clone(),
                    ..Default::default()
                },
                global_metadata,
                static_siblings: Vec::new(),
            }
            .resolved_cell();

            let app_global_error_page = app_page
                .clone_push_str("_global-error")?
                .complete(PageType::Page)?;
            add_app_page(
                app_dir.clone(),
                &mut result,
                &mut issues,
                app_global_error_page,
                global_error_tree,
                Vec::new(),
                root_params,
            );
        }
    }

    let app_page = &app_page;
    let directory_name = &directory_name;
    let subdirectories = subdirectories
        .iter()
        .map(|(subdir_name, &subdirectory)| {
            let app_dir = app_dir.clone();

            async move {
                let mut child_app_page = app_page.clone();
                let mut illegal_path = None;

                // When constructing the app_page fails (e. g. due to limitations of the order),
                // we only want to emit the error when there are actual pages below that
                // directory.
                match child_app_page.push_str(&normalize_underscore(subdir_name)) {
                    Ok(()) => {}
                    // A segment after a catch-all segment can never be matched. Report the
                    // directory (once, at the topmost invalid level) if it contains any
                    // entrypoints, and skip it instead of failing the whole app.
                    Err(AppPageError::SegmentAfterCatchAll { catch_all, .. }) => {
                        // The subdirectory's entrypoints are skipped, so add the issues of its
                        // directory tree here.
                        let mut issues = directory_tree_issues(*subdirectory).owned().await?;
                        if *directory_tree_has_entrypoints(*subdirectory).await? {
                            let directory = if app_page.is_root() {
                                subdir_name.to_string()
                            } else {
                                format!("{}/{subdir_name}", &app_page.to_string()[1..])
                            };
                            issues.push(ResolvedVc::upcast(
                                NestedInCatchAllSegmentIssue {
                                    path: app_dir.join(&directory)?,
                                    catch_all_segment: catch_all.to_string().into(),
                                    metadata_route: None,
                                }
                                .resolved_cell(),
                            ));
                        }
                        return Ok((issues, None));
                    }
                    Err(e) => illegal_path = Some(e),
                }

                let child = directory_tree_to_entrypoints_internal(
                    app_dir.clone(),
                    *global_metadata,
                    is_global_not_found_enabled,
                    explicit_parallel_route_children,
                    strict_route_matching,
                    next_mode,
                    subdir_name.clone(),
                    *subdirectory,
                    child_app_page.clone(),
                    *root_layouts,
                    *root_params,
                )
                .await?;
                let map = child.entrypoints.await?;

                if let Some(illegal_path) = illegal_path
                    && !map.is_empty()
                {
                    return Err(illegal_path.into());
                }

                let mut loader_trees = Vec::new();

                for (_, entrypoint) in map.iter() {
                    if let Entrypoint::AppPage { ref pages, .. } = *entrypoint {
                        for page in pages {
                            let app_path = AppPath::from(page.clone());

                            let loader_tree = directory_tree_to_loader_tree(
                                app_dir.clone(),
                                *global_metadata,
                                directory_name.clone(),
                                directory_tree_vc,
                                app_page.clone(),
                                app_path,
                                explicit_parallel_route_children,
                                strict_route_matching,
                            );
                            loader_trees.push(loader_tree);
                        }
                    }
                }
                Ok((Vec::new(), Some((child, map, loader_trees))))
            }
        })
        .try_join()
        .await?;

    for (skipped_issues, entrypoints) in subdirectories {
        issues.extend(skipped_issues);
        let Some((child, map, loader_trees)) = entrypoints else {
            continue;
        };
        issues.extend(child.issues.iter().copied());
        let mut i = 0;
        for (_, entrypoint) in map.iter() {
            match entrypoint {
                Entrypoint::AppPage {
                    pages,
                    loader_tree: _,
                    participating_page_files: child_participating_page_files,
                    root_params,
                } => {
                    for page in pages {
                        let LoaderTreeWithIssues {
                            loader_tree,
                            issues: loader_tree_issues,
                        } = &*loader_trees[i].await?;
                        i += 1;
                        issues.extend(loader_tree_issues.iter().copied());

                        let loader_tree = loader_tree
                            .context("loader tree should be created for a page/default")?;
                        let mut participating_page_files = FxIndexSet::default();
                        loader_tree
                            .await?
                            .collect_page_files(&mut participating_page_files);
                        participating_page_files
                            .extend(child_participating_page_files.iter().cloned());
                        add_app_page(
                            app_dir.clone(),
                            &mut result,
                            &mut issues,
                            page.clone(),
                            loader_tree,
                            participating_page_files.into_iter().collect(),
                            *root_params,
                        );
                    }
                }
                entrypoint @ (Entrypoint::AppRoute { .. } | Entrypoint::AppGoRoute { .. }) => {
                    add_app_route(
                        app_dir.clone(),
                        &mut result,
                        &mut issues,
                        entrypoint.clone(),
                    );
                }
                Entrypoint::AppMetadata {
                    page,
                    metadata,
                    root_params,
                } => {
                    add_app_metadata_route(
                        app_dir.clone(),
                        &mut result,
                        &mut issues,
                        page.clone(),
                        metadata.clone(),
                        *root_params,
                    );
                }
            }
        }
    }
    Ok(EntrypointsWithIssues {
        entrypoints: ResolvedVc::cell(result.into()),
        issues,
    }
    .cell())
}

/// Returns the global metadata for an app directory.
#[turbo_tasks::function]
pub async fn get_global_metadata(
    app_dir: FileSystemPath,
    page_extensions: Vc<Vec<RcStr>>,
) -> Result<Vc<GlobalMetadata>> {
    // DETERMINISM: Sorting full filenames makes metadata-category overwrites deterministic.
    let DirectoryContent::Entries(entries) = &*app_dir.read_dir().await? else {
        bail!("app_dir must be a directory")
    };
    let mut metadata = GlobalMetadata::default();
    let mut entries = entries.iter().collect::<Vec<_>>();
    entries.sort_unstable_by_key(|(name, _)| *name);

    for (basename, entry) in entries {
        let DirectoryEntry::File(file) = entry else {
            continue;
        };

        let Some(GlobalMetadataFileMatch {
            metadata_type,
            dynamic,
        }) = match_global_metadata_file(basename, &page_extensions.await?)
        else {
            continue;
        };

        let entry = match metadata_type {
            "favicon" => &mut metadata.favicon,
            "manifest" => &mut metadata.manifest,
            "robots" => &mut metadata.robots,
            _ => continue,
        };

        if dynamic {
            *entry = Some(MetadataItem::Dynamic { path: file.clone() });
        } else {
            *entry = Some(MetadataItem::Static { path: file.clone() });
        }
        // TODO(WEB-952) handle symlinks in app dir
    }

    Ok(metadata.cell())
}

#[turbo_tasks::value(shared)]
struct DirectoryTreeIssue {
    pub severity: IssueSeverity,
    pub app_dir: FileSystemPath,
    pub message: ResolvedVc<StyledString>,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for DirectoryTreeIssue {
    fn severity(&self) -> IssueSeverity {
        self.severity
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!(
            "An issue occurred while preparing your Next.js app"
        )))
    }

    fn stage(&self) -> IssueStage {
        IssueStage::AppStructure
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.app_dir.clone())
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some((*self.message.await?).clone()))
    }
}

/// Emitted for a route (a page, a route handler or a metadata file) that is nested inside a
/// catch-all segment. A catch-all segment matches all remaining segments of the URL, so such a
/// route can never be matched.
#[turbo_tasks::value(shared)]
struct NestedInCatchAllSegmentIssue {
    /// The metadata file, or the directory containing the nested routes.
    path: FileSystemPath,
    /// The catch-all segment, e.g. `[...slug]` or `[[...slug]]`.
    catch_all_segment: RcStr,
    /// The metadata route that would be created, or `None` when `path` is a directory.
    metadata_route: Option<RcStr>,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for NestedInCatchAllSegmentIssue {
    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    fn stage(&self) -> IssueStage {
        IssueStage::AppStructure
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.path.clone())
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Line(vec![
            StyledString::Text(if self.metadata_route.is_some() {
                rcstr!("Metadata file ")
            } else {
                rcstr!("Routes in ")
            }),
            StyledString::Code(self.path.path.clone()),
            StyledString::Text(if self.metadata_route.is_some() {
                rcstr!(" can't be used inside the catch-all segment ")
            } else {
                rcstr!(" can't be nested inside the catch-all segment ")
            }),
            StyledString::Code(self.catch_all_segment.clone()),
        ]))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        let catch_all_segment = StyledString::Code(self.catch_all_segment.clone());
        Ok(Some(StyledString::Line(
            if let Some(metadata_route) = &self.metadata_route {
                vec![
                    StyledString::Text(rcstr!(
                        "A catch-all segment must be the last segment of a route, so the metadata \
                         route "
                    )),
                    StyledString::Code(metadata_route.clone()),
                    StyledString::Text(rcstr!(
                        " can never be matched. Serve the file from a Route Handler outside of \
                         the catch-all segment "
                    )),
                    catch_all_segment,
                    StyledString::Text(rcstr!(
                        " instead. For images, reference that Route Handler with "
                    )),
                    StyledString::Code(rcstr!("generateMetadata")),
                    StyledString::Text(rcstr!(" (for example ")),
                    StyledString::Code(rcstr!("openGraph.images")),
                    StyledString::Text(rcstr!(", ")),
                    StyledString::Code(rcstr!("twitter.images")),
                    StyledString::Text(rcstr!(" or ")),
                    StyledString::Code(rcstr!("icons")),
                    StyledString::Text(rcstr!(").")),
                ]
            } else {
                vec![
                    StyledString::Text(rcstr!(
                        "A catch-all segment must be the last segment of a route, so pages, route \
                         handlers and metadata files nested inside the catch-all segment "
                    )),
                    catch_all_segment,
                    StyledString::Text(rcstr!(
                        " can never be matched. Move them outside of the catch-all segment."
                    )),
                ]
            },
        )))
    }

    fn documentation_link(&self) -> RcStr {
        rcstr!(
            "https://nextjs.org/docs/app/api-reference/file-conventions/dynamic-routes#catch-all-segments"
        )
    }
}

/// Returns whether the directory tree contains a file that creates an entrypoint (a page, a route
/// handler or a metadata file), at any depth.
#[turbo_tasks::function]
async fn directory_tree_has_entrypoints(directory_tree: Vc<DirectoryTree>) -> Result<Vc<bool>> {
    let DirectoryTree {
        subdirectories,
        modules,
        not_found_extension: _,
        issues: _,
    } = &*directory_tree.await?;
    let Metadata {
        icon,
        apple,
        twitter,
        open_graph_image,
        open_graph_video,
        sitemap,
        base_page: _,
    } = &modules.metadata;

    if modules.page.is_some()
        || modules.route.is_some()
        || !icon.is_empty()
        || !apple.is_empty()
        || !twitter.is_empty()
        || !open_graph_image.is_empty()
        || open_graph_video.is_some()
        || sitemap.is_some()
    {
        return Ok(Vc::cell(true));
    }

    for subdirectory in subdirectories.values() {
        if *directory_tree_has_entrypoints(**subdirectory).await? {
            return Ok(Vc::cell(true));
        }
    }

    Ok(Vc::cell(false))
}
