use std::{
    fmt::Write,
    mem::{replace, take},
};

use anyhow::Result;
use turbo_rcstr::RcStr;
use turbo_tasks::{FxIndexMap, ResolvedVc, Vc};
use turbo_tasks_fs::{FileContent, FileSystemPath};
use turbo_tasks_hash::{encode_hex, hash_xxh3_hash64};
use turbopack::{ModuleAssetContext, transition::Transition};
use turbopack_core::{file_source::FileSource, module::Module};
use turbopack_ecmascript::{magic_identifier, text::TextContentFileSource, utils::StringifyJs};

use crate::{
    app_structure::{
        AppDirModules, AppPageLoaderTree, GlobalMetadata, Metadata, MetadataItem,
        MetadataWithAltItem, get_metadata_route_name,
    },
    base_loader_tree::{AppDirModuleType, BaseLoaderTreeBuilder},
    next_app::{
        AppPage,
        metadata::{
            fill_static_metadata_segment, get_content_type, image::dynamic_image_metadata_source,
        },
    },
    next_image::module::{BlurPlaceholderMode, StructuredImageModuleType},
};

pub struct AppPageLoaderTreeBuilder {
    base: BaseLoaderTreeBuilder,
    loader_tree_code: String,
    /// next.config.js' basePath option to construct og metadata.
    base_path: Option<RcStr>,
}

impl AppPageLoaderTreeBuilder {
    fn new(
        module_asset_context: ResolvedVc<ModuleAssetContext>,
        server_component_transition: ResolvedVc<Box<dyn Transition>>,
        base_path: Option<RcStr>,
        is_static_export: bool,
    ) -> Self {
        let mut base =
            BaseLoaderTreeBuilder::new(module_asset_context, server_component_transition);
        // Static exports prerender Go segments at build time, so the stub
        // must not force dynamic rendering there.
        base.go_stub_force_dynamic = !is_static_export;
        AppPageLoaderTreeBuilder {
            base,
            loader_tree_code: String::new(),
            base_path,
        }
    }

    async fn write_modules_entry(
        &mut self,
        module_type: AppDirModuleType,
        path: Option<FileSystemPath>,
        depth: u32,
    ) -> Result<()> {
        if let Some(path) = path {
            let tuple_code = self
                .base
                .create_module_tuple_code(module_type, path, depth)
                .await?;

            writeln!(
                self.loader_tree_code,
                "  {name}: {tuple_code},",
                name = StringifyJs(module_type.name())
            )?;
        }
        Ok(())
    }

    async fn write_metadata(
        &mut self,
        app_page: &AppPage,
        metadata: &Metadata,
        global_metadata: Option<&GlobalMetadata>,
        depth: u32,
    ) -> Result<()> {
        if metadata.is_empty()
            && global_metadata
                .map(|global| global.is_empty())
                .unwrap_or_default()
        {
            return Ok(());
        }
        let Metadata {
            icon,
            apple,
            twitter,
            open_graph_image,
            open_graph_video,
            sitemap: _,
            base_page,
        } = metadata;
        let app_page = base_page.as_ref().unwrap_or(app_page);
        self.loader_tree_code += "  metadata: {";

        // naively convert metadataitem -> metadatawithaltitem to iterate along with
        // other icon items
        let icon = if let Some(favicon) = global_metadata.and_then(|m| m.favicon.clone()) {
            let item = match favicon {
                MetadataItem::Static { path } => MetadataWithAltItem::Static {
                    path,
                    alt_path: None,
                },
                MetadataItem::Dynamic { path } => MetadataWithAltItem::Dynamic { path },
            };
            let mut item = vec![item];
            item.extend(icon.iter().cloned());
            item
        } else {
            icon.clone()
        };

        self.write_metadata_items(app_page, "icon", icon.iter(), depth)
            .await?;
        self.write_metadata_items(app_page, "apple", apple.iter(), depth)
            .await?;
        self.write_metadata_items(app_page, "twitter", twitter.iter(), depth)
            .await?;
        self.write_metadata_items(app_page, "openGraphImage", open_graph_image.iter(), depth)
            .await?;
        if let Some(open_graph_video) = open_graph_video {
            self.write_metadata_video(app_page, "openGraphVideo", open_graph_video)
                .await?;
        }

        if let Some(global_metadata) = global_metadata {
            self.write_metadata_manifest(global_metadata.manifest.clone())
                .await?;
        }
        self.loader_tree_code += "  },";
        Ok(())
    }

    async fn write_metadata_manifest(&mut self, manifest: Option<MetadataItem>) -> Result<()> {
        let Some(manifest) = manifest else {
            return Ok(());
        };

        let metadata_manifest_route = get_metadata_route_name(manifest).await?;
        // prefix with base_path if it exists
        let manifest_route = if let Some(base_path) = &self.base_path {
            format!("{base_path}/{metadata_manifest_route}")
        } else {
            metadata_manifest_route.to_string()
        };

        writeln!(
            self.loader_tree_code,
            "    manifest: {},",
            StringifyJs(&manifest_route)
        )?;

        Ok(())
    }

    /// Writes a static metadata video item, e.g. `opengraph-video.mp4`. Unlike images, the
    /// dimensions are not resolved, only the url (with a content hash) and the mime type.
    ///
    /// For webpack, refer to the `openGraphVideo` branch in `next-metadata-image-loader`.
    async fn write_metadata_video(
        &mut self,
        app_page: &AppPage,
        name: &str,
        item: &MetadataItem,
    ) -> Result<()> {
        let path = item.clone().into_path();
        let content_hash = match &*path.read().await? {
            FileContent::Content(file) => {
                encode_hex(hash_xxh3_hash64(file.content().content_hash()))
            }
            FileContent::NotFound => String::new(),
        };
        let pathname_prefix = match &self.base_path {
            Some(base_path) if !base_path.is_empty() => {
                format!("{base_path}{app_page}")
            }
            _ => app_page.to_string(),
        };
        let metadata_route = fill_static_metadata_segment(
            &pathname_prefix,
            &get_metadata_route_name(item.clone()).await?,
        );
        let url = if content_hash.is_empty() {
            metadata_route.to_string()
        } else {
            format!("{metadata_route}?{content_hash}")
        };
        let content_type = get_content_type(path).await?;

        writeln!(self.loader_tree_code, "    {name}: [")?;
        writeln!(
            self.loader_tree_code,
            "      async () => [{{ url: {}, type: {} }}],",
            StringifyJs(&url),
            StringifyJs(&content_type),
        )?;
        writeln!(self.loader_tree_code, "    ],")?;
        Ok(())
    }

    async fn write_metadata_items<'a>(
        &mut self,
        app_page: &AppPage,
        name: &str,
        it: impl Iterator<Item = &'a MetadataWithAltItem>,
        depth: u32,
    ) -> Result<()> {
        let mut it = it.peekable();
        if it.peek().is_none() {
            return Ok(());
        }
        writeln!(self.loader_tree_code, "    {name}: [")?;
        for item in it {
            self.write_metadata_item(app_page, name, item, depth)
                .await?;
        }
        writeln!(self.loader_tree_code, "    ],")?;
        Ok(())
    }

    async fn write_metadata_item(
        &mut self,
        app_page: &AppPage,
        name: &str,
        item: &MetadataWithAltItem,
        depth: u32,
    ) -> Result<()> {
        match item {
            MetadataWithAltItem::Static { path, alt_path } => {
                self.write_static_metadata_item(
                    app_page,
                    name,
                    item,
                    path.clone(),
                    alt_path.clone(),
                    depth,
                )
                .await?;
            }
            MetadataWithAltItem::Dynamic { path, .. } => {
                let i = self.base.unique_number();
                let identifier = magic_identifier::mangle(&format!("{name} #{i}"));
                let inner_module_id = format!("METADATA_{i}");

                self.base
                    .create_module_getter_declaration(depth, &identifier, &inner_module_id);

                let source = dynamic_image_metadata_source(
                    *ResolvedVc::upcast(self.base.module_asset_context),
                    path.clone(),
                    name.into(),
                    app_page.clone(),
                );

                let module = self.base.process_source(source).to_resolved().await?;
                self.base
                    .inner_assets
                    .insert(inner_module_id.into(), module);

                let s = "      ";
                writeln!(
                    self.loader_tree_code,
                    "{s}async (props) => interopDefault(await {identifier}())(props),"
                )?;
            }
        }
        Ok(())
    }

    async fn write_static_metadata_item(
        &mut self,
        app_page: &AppPage,
        name: &str,
        item: &MetadataWithAltItem,
        path: FileSystemPath,
        alt_path: Option<FileSystemPath>,
        depth: u32,
    ) -> Result<()> {
        let i = self.base.unique_number();

        let identifier = magic_identifier::mangle(&format!("{name} #{i}"));
        let inner_module_id = format!("METADATA_{i}");

        self.base
            .create_module_getter_declaration(depth, &identifier, &inner_module_id);
        let module = StructuredImageModuleType::create_module(
            Vc::upcast(FileSource::new(path.clone())),
            BlurPlaceholderMode::None,
            *self.base.module_asset_context,
        );
        let module = self.base.process_module(module).to_resolved().await?;
        self.base
            .inner_assets
            .insert(inner_module_id.into(), module);

        let alt = if let Some(alt_path) = alt_path {
            let identifier = magic_identifier::mangle(&format!("{name} alt text #{i}"));
            let inner_module_id = format!("METADATA_ALT_{i}");

            self.base
                .create_module_getter_declaration(depth, &identifier, &inner_module_id);

            let module = self
                .base
                .process_source(Vc::upcast(TextContentFileSource::new(Vc::upcast(
                    FileSource::new(alt_path),
                ))))
                .to_resolved()
                .await?;

            self.base
                .inner_assets
                .insert(inner_module_id.into(), module);

            Some(identifier)
        } else {
            None
        };

        let s = "      ";
        writeln!(self.loader_tree_code, "{s}(async () => {{")?;
        writeln!(
            self.loader_tree_code,
            "{s}  const mod = interopDefault(await {identifier}());"
        )?;
        if let Some(alt) = &alt {
            writeln!(
                self.loader_tree_code,
                "{s}  const alt = interopDefault(await {alt}());"
            )?;
        }
        writeln!(self.loader_tree_code, "{s}  return [{{")?;
        let pathname_prefix = match &self.base_path {
            Some(base_path) if !base_path.is_empty() => {
                format!("{base_path}{app_page}")
            }
            _ => app_page.to_string(),
        };
        let metadata_route = fill_static_metadata_segment(
            &pathname_prefix,
            &get_metadata_route_name(item.clone().into()).await?,
        );
        writeln!(
            self.loader_tree_code,
            "{s}    url: {} + `?${{mod.src.split(\"/\").splice(-1)[0]}}`,",
            StringifyJs(&metadata_route),
        )?;

        let numeric_sizes = name == "twitter" || name == "openGraphImage";
        if numeric_sizes {
            writeln!(self.loader_tree_code, "{s}    width: mod.width,")?;
            writeln!(self.loader_tree_code, "{s}    height: mod.height,")?;
        } else {
            // For SVGs, skip sizes and use "any" to let it scale automatically based on viewport,
            // For the images doesn't provide the size properly, use "any" as well.
            // If the size is presented, use the actual size for the image.
            let sizes = if path.has_extension(".svg") {
                "any"
            } else {
                "${mod.width}x${mod.height}"
            };
            writeln!(self.loader_tree_code, "{s}    sizes: `{sizes}`,")?;
        }

        let content_type = get_content_type(path).await?;
        writeln!(self.loader_tree_code, "{s}    type: `{content_type}`,")?;

        if alt.is_some() {
            writeln!(self.loader_tree_code, "{s}    alt,")?;
        }

        writeln!(self.loader_tree_code, "{s}  }}];")?;
        writeln!(self.loader_tree_code, "{s}}}),")?;

        Ok(())
    }

    async fn walk_tree(
        &mut self,
        loader_tree: &AppPageLoaderTree,
        root: bool,
        depth: u32,
    ) -> Result<()> {
        use std::fmt::Write;

        let AppPageLoaderTree {
            page: app_page,
            segment,
            parallel_routes,
            modules,
            global_metadata,
            static_siblings,
        } = loader_tree;

        writeln!(
            self.loader_tree_code,
            "[{segment}, {{",
            segment = StringifyJs(segment)
        )?;

        let temp_loader_tree_code = take(&mut self.loader_tree_code);

        let AppDirModules {
            page,
            default,
            error,
            global_error,
            global_not_found,
            layout,
            loading,
            template,
            not_found,
            metadata,
            forbidden,
            unauthorized,
            route: _,
        } = &modules;

        // Ensure global metadata being written only once at the root level
        // Otherwise child pages will have redundant metadata
        let global_metadata = &*global_metadata.await?;
        self.write_metadata(
            app_page,
            metadata,
            if root { Some(global_metadata) } else { None },
            depth,
        )
        .await?;

        self.write_modules_entry(AppDirModuleType::Layout, layout.clone(), depth)
            .await?;
        self.write_modules_entry(AppDirModuleType::Error, error.clone(), depth)
            .await?;
        self.write_modules_entry(AppDirModuleType::Loading, loading.clone(), depth)
            .await?;
        self.write_modules_entry(AppDirModuleType::Template, template.clone(), depth)
            .await?;
        self.write_modules_entry(AppDirModuleType::NotFound, not_found.clone(), depth)
            .await?;
        self.write_modules_entry(AppDirModuleType::Forbidden, forbidden.clone(), depth)
            .await?;
        self.write_modules_entry(AppDirModuleType::Unauthorized, unauthorized.clone(), depth)
            .await?;
        self.write_modules_entry(AppDirModuleType::Page, page.clone(), depth)
            .await?;
        self.write_modules_entry(AppDirModuleType::DefaultPage, default.clone(), depth)
            .await?;
        self.write_modules_entry(AppDirModuleType::GlobalError, global_error.clone(), depth)
            .await?;
        self.write_modules_entry(
            AppDirModuleType::GlobalNotFound,
            global_not_found.clone(),
            depth,
        )
        .await?;

        let modules_code = replace(&mut self.loader_tree_code, temp_loader_tree_code);

        // Keep the serialized order stable for compatibility with existing
        // clients, but don't make the loader tree representation itself depend
        // on insertion order. Consumers that need the primary route should
        // select `children` by key.
        let ordered_parallel_routes = parallel_routes.get_key_value("children").into_iter().chain(
            parallel_routes
                .iter()
                .filter(|(key, _)| key.as_str() != "children"),
        );
        for (key, parallel_route) in ordered_parallel_routes {
            write!(self.loader_tree_code, "{key}: ", key = StringifyJs(key))?;
            let next_depth = if key.as_str() == "children" {
                depth + 1
            } else {
                depth
            };
            Box::pin(self.walk_tree(parallel_route, false, next_depth)).await?;
            writeln!(self.loader_tree_code, ",")?;
        }
        writeln!(self.loader_tree_code, "}}, {{")?;

        self.loader_tree_code += &modules_code;

        // Add static siblings for dynamic segments. An empty array means "known
        // to have no siblings" which is distinct from not outputting the field
        // (unknown). Turbopack always knows all siblings since it builds the full
        // directory tree.
        write!(
            self.loader_tree_code,
            "}}, {}]",
            StringifyJs(static_siblings)
        )?;
        Ok(())
    }

    async fn build(
        mut self,
        loader_tree: Vc<AppPageLoaderTree>,
    ) -> Result<AppPageLoaderTreeModule> {
        let loader_tree = &*loader_tree.await?;

        let modules = &loader_tree.modules;
        // load global-not-found module
        if let Some(global_not_found) = &modules.global_not_found {
            let module = self
                .base
                .process_source(Vc::upcast(FileSource::new(global_not_found.clone())))
                .to_resolved()
                .await?;
            self.base
                .inner_assets
                .insert(GLOBAL_NOT_FOUND.into(), module);
        };

        self.walk_tree(loader_tree, true, 0).await?;
        let mut imports = self.base.imports;
        imports.sort_by_key(|(position, _)| *position);
        Ok(AppPageLoaderTreeModule {
            imports: std::iter::once(
                "import { instrumentModuleGetter } from \
                 \"next/dist/server/app-render/module-loading/instrument-module-getter\";"
                    .into(),
            )
            .chain(imports.into_iter().map(|(_, import)| import))
            .collect(),
            loader_tree_code: self.loader_tree_code.into(),
            inner_assets: self.base.inner_assets,
        })
    }
}

pub struct AppPageLoaderTreeModule {
    pub imports: Vec<RcStr>,
    pub loader_tree_code: RcStr,
    pub inner_assets: FxIndexMap<RcStr, ResolvedVc<Box<dyn Module>>>,
}

impl AppPageLoaderTreeModule {
    pub async fn build(
        loader_tree: Vc<AppPageLoaderTree>,
        module_asset_context: ResolvedVc<ModuleAssetContext>,
        server_component_transition: ResolvedVc<Box<dyn Transition>>,
        base_path: Option<RcStr>,
        is_static_export: bool,
    ) -> Result<Self> {
        AppPageLoaderTreeBuilder::new(
            module_asset_context,
            server_component_transition,
            base_path,
            is_static_export,
        )
        .build(loader_tree)
        .await
    }
}

pub const GLOBAL_NOT_FOUND: &str = "GLOBAL_NOT_FOUND_MODULE";
