//! Rust port of the `next-metadata-route-loader`
//!
//! See `next/src/build/webpack/loaders/next-metadata-route-loader`

use anyhow::{Ok, Result};
use async_trait::async_trait;
use base64::{display::Base64Display, engine::general_purpose::STANDARD};
use indoc::formatdoc;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc, turbobail, turbofmt};
use turbo_tasks_fs::{self, File, FileContent, FileSystemPath};
use turbopack::ModuleAssetContext;
use turbopack_core::{
    asset::AssetContent,
    context::AssetContext,
    file_source::FileSource,
    issue::{CollectibleIssuesExt, Issue, IssueExt, IssueSeverity, IssueStage, StyledString},
    reference_type::{EcmaScriptModulesReferenceSubType, ReferenceType},
    source::Source,
    virtual_source::VirtualSource,
};
use turbopack_ecmascript::{
    chunk::{EcmascriptChunkPlaceable, EcmascriptExports},
    utils::StringifyJs,
};

use super::get_content_type;
use crate::{
    app_structure::MetadataItem,
    mode::NextMode,
    next_app::{
        AppPage, PageSegment, PageType, app_entry::AppEntry, app_route_entry::get_app_route_entry,
    },
    next_config::NextConfig,
    parse_segment_config_from_source,
    segment_config::{NextSegmentConfig, ParseSegmentMode},
    util::NextRuntime,
};

/// Computes the route source for a Next.js metadata file.
#[turbo_tasks::function]
pub async fn get_app_metadata_route_source(
    asset_context: Vc<ModuleAssetContext>,
    mode: NextMode,
    metadata: MetadataItem,
    is_multi_dynamic: bool,
) -> Result<Vc<Box<dyn Source>>> {
    Ok(match metadata {
        MetadataItem::Static { path } => static_route_source(mode, path),
        MetadataItem::Dynamic { path } => {
            let stem = path.file_stem();
            let stem = stem.unwrap_or_default();

            if stem == "robots" || stem == "manifest" {
                dynamic_text_route_source(path)
            } else if stem == "sitemap" {
                dynamic_site_map_route_source(path, is_multi_dynamic)
            } else {
                check_image_default_export(asset_context, path.clone()).await?;
                dynamic_image_route_source(path, is_multi_dynamic)
            }
        }
    })
}

#[turbo_tasks::value(shared)]
pub struct MetadataRouteInfo {
    pub page: AppPage,
    pub is_multi_dynamic: bool,
    pub segment_config: ResolvedVc<NextSegmentConfig>,
}

/// Computes the effective metadata route without creating or compiling its endpoint. Discovery
/// and compilation share these naming rules so generator exports cannot produce different URLs.
#[turbo_tasks::function]
pub async fn metadata_route_info(
    mut page: AppPage,
    metadata: MetadataItem,
) -> Result<Vc<MetadataRouteInfo>> {
    let source = Vc::upcast(FileSource::new(metadata.clone().into_path()));
    let segment_config = parse_segment_config_from_source(source, ParseSegmentMode::App)
        .to_resolved()
        .await?;
    let config = segment_config.await?;
    let is_multi_dynamic = config.generate_sitemaps || config.generate_image_metadata;
    if matches!(metadata, MetadataItem::Dynamic { .. }) {
        page.0.pop();
        if is_multi_dynamic {
            if page.last() == Some(&PageSegment::Static(rcstr!("sitemap.xml"))) {
                page.0.pop();
                page.push(PageSegment::Static(rcstr!("sitemap")))?;
            }
            page.push(PageSegment::Dynamic(rcstr!("__metadata_id__")))?;
        }
        page.push(PageSegment::PageType(PageType::Route))?;
    }
    Ok(MetadataRouteInfo {
        page,
        is_multi_dynamic,
        segment_config,
    }
    .cell())
}

/// Route discovery names metadata routes without reporting their parse diagnostics. Those belong
/// to the endpoint that compiles the file, not to the whole route inventory: otherwise a syntax
/// error in `sitemap.ts` would fail every page, and a candidate shadowed by another extension
/// would report errors for a file that is never compiled.
#[turbo_tasks::function(root)]
pub async fn metadata_route_info_for_discovery(
    page: AppPage,
    metadata: MetadataItem,
) -> Result<Vc<MetadataRouteInfo>> {
    let operation = metadata_route_info_operation(page, metadata);
    let info = operation.resolve().strongly_consistent().await?;
    operation.drop_issues();
    Ok(*info)
}

#[turbo_tasks::function(operation, root)]
async fn metadata_route_info_operation(
    page: AppPage,
    metadata: MetadataItem,
) -> Result<Vc<MetadataRouteInfo>> {
    Ok(metadata_route_info(page, metadata))
}

#[turbo_tasks::function]
pub async fn get_app_metadata_route_entry(
    nodejs_context: Vc<ModuleAssetContext>,
    edge_context: Vc<ModuleAssetContext>,
    project_root: FileSystemPath,
    page: AppPage,
    mode: NextMode,
    metadata: MetadataItem,
    next_config: Vc<NextConfig>,
) -> Result<Vc<AppEntry>> {
    let info = metadata_route_info(page, metadata.clone()).await?;
    let asset_context = if matches!(info.segment_config.await?.runtime, Some(NextRuntime::Edge)) {
        edge_context
    } else {
        nodejs_context
    };

    Ok(get_app_route_entry(
        nodejs_context,
        edge_context,
        get_app_metadata_route_source(asset_context, mode, metadata, info.is_multi_dynamic),
        info.page.clone(),
        project_root,
        Some(*info.segment_config),
        next_config,
    ))
}

const CACHE_HEADER_NONE: &str = "no-cache, no-store";
const CACHE_HEADER_REVALIDATE: &str = "public, max-age=0, must-revalidate";

async fn get_base64_file_content(path: FileSystemPath) -> Result<String> {
    let original_file_content = path.read().await?;

    Ok(match &*original_file_content {
        FileContent::Content(content) => {
            let content = content.content().to_bytes();
            Base64Display::new(&content, &STANDARD).to_string()
        }
        FileContent::NotFound => {
            turbobail!("metadata file not found: {path}")
        }
    })
}

#[turbo_tasks::function]
async fn static_route_source(mode: NextMode, path: FileSystemPath) -> Result<Vc<Box<dyn Source>>> {
    let stem = path.file_stem();
    let stem = stem.unwrap_or_default();

    let cache_control = if mode.is_production() {
        CACHE_HEADER_REVALIDATE
    } else {
        CACHE_HEADER_NONE
    };

    let is_twitter = stem == "twitter-image";
    let is_open_graph = stem == "opengraph-image";

    let content_type = get_content_type(path.clone()).await?;
    // Use full filename (stem + extension) to avoid conflicts when multiple icon
    // formats exist (e.g., icon.png and icon.svg)
    let filename = path.file_name();

    // Videos can be large, so instead of inlining the file content into the bundle,
    // reference it as an emitted asset and read it from disk when the route is
    // prerendered.
    if stem == "opengraph-video" {
        let code = formatdoc! {
            r#"
                import {{ NextResponse }} from 'next/server'
                import {{ readFileSync }} from 'fs'
                import {{ fileURLToPath }} from 'url'

                const contentType = {content_type}
                const cacheControl = {cache_control}
                const fileUrl = new URL({file_request}, import.meta.url)

                // Read the file synchronously, async I/O would opt the route out of static
                // prerendering with Cache Components.
                export function GET() {{
                    const buffer = readFileSync(fileURLToPath(fileUrl))
                    return new NextResponse(buffer, {{
                        headers: {{
                            'Content-Type': contentType,
                            'Cache-Control': cacheControl,
                        }},
                    }})
                }}

                export const dynamic = 'force-static'
            "#,
            content_type = StringifyJs(&content_type),
            cache_control = StringifyJs(cache_control),
            file_request = StringifyJs(&format!("./{filename}")),
        };
        let source = VirtualSource::new(
            path.parent().join(&format!("{filename}--route-entry.js"))?,
            AssetContent::file(FileContent::Content(File::from(code)).cell()),
        );
        return Ok(Vc::upcast(source));
    }
    let original_file_content_b64;

    // Twitter image file size limit is 5MB.
    // General Open Graph image file size limit is 8MB.
    // x-ref: https://developer.x.com/en/docs/x-for-websites/cards/overview/summary
    // x-ref(facebook): https://developers.facebook.com/docs/sharing/webmasters/images
    let file_size_limit_mb = if is_twitter { 5 } else { 8 };
    if (is_twitter || is_open_graph)
        && let Some(content) = path.read().await?.as_content()
        && let file_size = content.content().to_bytes().len()
        && file_size > (file_size_limit_mb * 1024 * 1024)
    {
        StaticMetadataFileSizeIssue {
            img_name: if is_twitter {
                rcstr!("Twitter")
            } else {
                rcstr!("Open Graph")
            },
            path: path.clone(),
            file_size_limit_mb,
            file_size,
        }
        .resolved_cell()
        .emit();

        // Don't inline huge string, just insert placeholder
        original_file_content_b64 = "".to_string();
    } else {
        original_file_content_b64 = get_base64_file_content(path.clone()).await?
    }

    let code = formatdoc! {
        r#"
            import {{ NextResponse }} from 'next/server'

            const contentType = {content_type}
            const cacheControl = {cache_control}
            const buffer = Buffer.from({original_file_content_b64}, 'base64')

            export function GET() {{
                return new NextResponse(buffer, {{
                    headers: {{
                        'Content-Type': contentType,
                        'Cache-Control': cacheControl,
                    }},
                }})
            }}

            export const dynamic = 'force-static'
        "#,
        content_type = StringifyJs(&content_type),
        cache_control = StringifyJs(cache_control),
        original_file_content_b64 = StringifyJs(&original_file_content_b64),
    };

    let file = File::from(code);
    let source = VirtualSource::new(
        path.parent().join(&format!("{filename}--route-entry.js"))?,
        AssetContent::file(FileContent::Content(file).cell()),
    );

    Ok(Vc::upcast(source))
}

#[turbo_tasks::function]
async fn dynamic_text_route_source(path: FileSystemPath) -> Result<Vc<Box<dyn Source>>> {
    let stem = path.file_stem();
    let stem = stem.unwrap_or_default();

    let content_type = get_content_type(path.clone()).await?;

    // refer https://github.com/vercel/next.js/blob/7b2b9823432fb1fa28ae0ac3878801d638d93311/packages/next/src/build/webpack/loaders/next-metadata-route-loader.ts#L84
    // for the original template.
    let code = formatdoc! {
        r#"
            import {{ NextResponse }} from 'next/server'
            import handler from {resource_path}
            import {{ resolveRouteData }} from
'next/dist/build/webpack/loaders/metadata/resolve-route-data'

            const contentType = {content_type}
            const cacheControl = {cache_control}
            const fileType = {file_type}

            if (typeof handler !== 'function') {{
                throw new Error('Default export is missing in {resource_path}')
            }}

            export async function GET() {{
              const data = await handler()
              const content = resolveRouteData(data, fileType)

              return new NextResponse(content, {{
                headers: {{
                  'Content-Type': contentType,
                  'Cache-Control': cacheControl,
                }},
              }})
            }}

            export * from {resource_path}
        "#,
        resource_path = StringifyJs(&format!("./{}", path.file_name())),
        content_type = StringifyJs(&content_type),
        file_type = StringifyJs(&stem),
        cache_control = StringifyJs(CACHE_HEADER_REVALIDATE),
    };

    let file = File::from(code);
    let source = VirtualSource::new(
        path.parent().join(&format!("{stem}--route-entry.js"))?,
        AssetContent::file(FileContent::Content(file).cell()),
    );

    Ok(Vc::upcast(source))
}

async fn dynamic_sitemap_route_with_generate_source(
    path: FileSystemPath,
) -> Result<Vc<Box<dyn Source>>> {
    let stem = path.file_stem();
    let stem = stem.unwrap_or_default();
    let content_type = get_content_type(path.clone()).await?;

    let code = formatdoc! {
        r#"
            import {{ NextResponse }} from 'next/server'
            import {{ default as handler, generateSitemaps }} from {resource_path}
            import {{ resolveRouteData }} from 'next/dist/build/webpack/loaders/metadata/resolve-route-data'

            const contentType = {content_type}
            const cache_control = {cache_control}
            const fileType = {file_type}

            if (typeof handler !== 'function') {{
                throw new Error('Default export is missing in {resource_path}')
            }}

            export async function GET(_, ctx) {{
                const paramsPromise = ctx.params
                const idPromise = paramsPromise.then(params => params?.__metadata_id__)

                const id = await idPromise
                const hasXmlExtension = id ? id.endsWith('.xml') : false
                const sitemaps = await generateSitemaps()
                let foundId
                for (const item of sitemaps) {{
                    if (item?.id == null) {{
                        throw new Error('id property is required for every item returned from generateSitemaps')
                    }}
                    const baseId = id && hasXmlExtension ? id.slice(0, -4) : undefined
                    if (item.id.toString() === baseId) {{
                        foundId = item.id
                    }}
                }}
                if (foundId == null) {{
                    return new NextResponse('Not Found', {{
                        status: 404,
                    }})
                }}
                
                const targetIdPromise = idPromise.then(id => {{
                    const hasXmlExtension = id ? id.endsWith('.xml') : false
                    return id && hasXmlExtension ? id.slice(0, -4) : undefined
                }})
                const data = await handler({{ id: targetIdPromise }})
                const content = resolveRouteData(data, fileType)

                return new NextResponse(content, {{
                    headers: {{
                        'Content-Type': contentType,
                        'Cache-Control': cache_control,
                    }},
                }})
            }}

            export * from {resource_path}

            export async function generateStaticParams() {{
                const sitemaps = await generateSitemaps()
                const params = []

                for (const item of sitemaps) {{
                    if (item?.id == null) {{
                        throw new Error('id property is required for every item returned from generateSitemaps')
                    }}
                    params.push({{ __metadata_id__: item.id.toString() + '.xml' }})
                }}
                return params
            }}
        "#,
        resource_path = StringifyJs(&format!("./{}", path.file_name())),
        content_type = StringifyJs(&content_type),
        file_type = StringifyJs(&stem),
        cache_control = StringifyJs(CACHE_HEADER_REVALIDATE),
    };

    let file = File::from(code);
    let source = VirtualSource::new(
        path.parent().join(&format!("{stem}--route-entry.js"))?,
        AssetContent::file(FileContent::Content(file).cell()),
    );

    Ok(Vc::upcast(source))
}

async fn dynamic_sitemap_route_without_generate_source(
    path: FileSystemPath,
) -> Result<Vc<Box<dyn Source>>> {
    let stem = path.file_stem();
    let stem = stem.unwrap_or_default();
    let content_type = get_content_type(path.clone()).await?;

    let code = formatdoc! {
        r#"
            import {{ NextResponse }} from 'next/server'
            import {{ default as handler }} from {resource_path}
            import {{ resolveRouteData }} from 'next/dist/build/webpack/loaders/metadata/resolve-route-data'

            const contentType = {content_type}
            const cacheControl = {cache_control}
            const fileType = {file_type}

            if (typeof handler !== 'function') {{
                throw new Error('Default export is missing in {resource_path}')
            }}

            export async function GET() {{
                const data = await handler()
                const content = resolveRouteData(data, fileType)

                return new NextResponse(content, {{
                    headers: {{
                        'Content-Type': contentType,
                        'Cache-Control': cacheControl,
                    }},
                }})
            }}

            export * from {resource_path}
        "#,
        resource_path = StringifyJs(&format!("./{}", path.file_name())),
        content_type = StringifyJs(&content_type),
        file_type = StringifyJs(&stem),
        cache_control = StringifyJs(CACHE_HEADER_REVALIDATE),
    };

    let file = File::from(code);
    let source = VirtualSource::new(
        path.parent().join(&format!("{stem}--route-entry.js"))?,
        AssetContent::file(FileContent::Content(file).cell()),
    );

    Ok(Vc::upcast(source))
}

#[turbo_tasks::function]
async fn dynamic_site_map_route_source(
    path: FileSystemPath,
    is_multi_dynamic: bool,
) -> Result<Vc<Box<dyn Source>>> {
    if is_multi_dynamic {
        dynamic_sitemap_route_with_generate_source(path).await
    } else {
        dynamic_sitemap_route_without_generate_source(path).await
    }
}

async fn dynamic_image_route_with_metadata_source(
    path: FileSystemPath,
) -> Result<Vc<Box<dyn Source>>> {
    let stem = path.file_stem();
    let stem = stem.unwrap_or_default();

    let code = formatdoc! {
        r#"
            import {{ NextResponse }} from 'next/server'
            import {{ generateImageMetadata }} from {resource_path}
            import * as imageModule from {resource_path}
            import {{ getMetadataImageHandler }} from 'next/dist/lib/metadata/get-metadata-image-handler'

            const handler = getMetadataImageHandler(imageModule, {file_path})

            export async function GET(_, ctx) {{
                const paramsPromise = ctx.params
                const idPromise = paramsPromise.then(params => params?.__metadata_id__)
                const restParamsPromise = paramsPromise.then(params => {{
                    if (!params) return undefined
                    const {{ __metadata_id__, ...rest }} = params
                    return rest
                }})

                const restParams = await restParamsPromise
                const __metadata_id__ = await idPromise
                const imageMetadata = await generateImageMetadata({{ params: restParams }})
                const id = imageMetadata.find((item) => {{
                    if (item?.id == null) {{
                        throw new Error('id property is required for every item returned from generateImageMetadata')
                    }}

                    return item.id.toString() === __metadata_id__
                }})?.id

                if (id == null) {{
                    return new NextResponse('Not Found', {{
                        status: 404,
                    }})
                }}

                return handler({{ params: restParamsPromise, id: idPromise }})
            }}

            export * from {resource_path}

            export async function generateStaticParams({{ params }}) {{
                const imageMetadata = await generateImageMetadata({{ params }})
                const staticParams = []

                for (const item of imageMetadata) {{
                    if (item?.id == null) {{
                        throw new Error('id property is required for every item returned from generateImageMetadata')
                    }}
                    staticParams.push({{ __metadata_id__: item.id.toString() }})
                }}
                return staticParams
            }}
        "#,
        resource_path = StringifyJs(&format!("./{}", path.file_name())),
        file_path = StringifyJs(&path.path),
    };

    let file = File::from(code);
    let source = VirtualSource::new(
        path.parent().join(&format!("{stem}--route-entry.js"))?,
        AssetContent::file(FileContent::Content(file).cell()),
    );

    Ok(Vc::upcast(source))
}

async fn dynamic_image_route_without_metadata_source(
    path: FileSystemPath,
) -> Result<Vc<Box<dyn Source>>> {
    let stem = path.file_stem();
    let stem = stem.unwrap_or_default();

    let code = formatdoc! {
        r#"
            import * as imageModule from {resource_path}
            import {{ getMetadataImageHandler }} from 'next/dist/lib/metadata/get-metadata-image-handler'

            const handler = getMetadataImageHandler(imageModule, {file_path})

            export async function GET(_, ctx) {{
                return handler({{ params: ctx.params }})
            }}

            export * from {resource_path}
        "#,
        resource_path = StringifyJs(&format!("./{}", path.file_name())),
        file_path = StringifyJs(&path.path),
    };

    let file = File::from(code);
    let source = VirtualSource::new(
        path.parent().join(&format!("{stem}--route-entry.js"))?,
        AssetContent::file(FileContent::Content(file).cell()),
    );

    Ok(Vc::upcast(source))
}

#[turbo_tasks::function]
async fn dynamic_image_route_source(
    path: FileSystemPath,
    is_multi_dynamic: bool,
) -> Result<Vc<Box<dyn Source>>> {
    if is_multi_dynamic {
        dynamic_image_route_with_metadata_source(path).await
    } else {
        dynamic_image_route_without_metadata_source(path).await
    }
}

#[turbo_tasks::function]
async fn check_image_default_export(
    asset_context: Vc<ModuleAssetContext>,
    path: FileSystemPath,
) -> Result<()> {
    let module = asset_context
        .process(
            Vc::upcast(FileSource::new(path.clone())),
            ReferenceType::EcmaScriptModules(EcmaScriptModulesReferenceSubType::Undefined),
        )
        .module()
        .to_resolved()
        .await?;
    if let Some(module) = ResolvedVc::try_sidecast::<Box<dyn EcmascriptChunkPlaceable>>(module)
        && let EcmascriptExports::EsmExports(exports) = *module.get_exports().await?
        && !exports.await?.exports.contains_key("default")
    {
        // A star re-export does not forward the default. Other explicit default
        // re-exports are present in the module's export map.
        MetadataImageMissingDefaultExportIssue { path }
            .resolved_cell()
            .emit();
    }
    Ok(())
}

#[turbo_tasks::value(shared)]
struct MetadataImageMissingDefaultExportIssue {
    path: FileSystemPath,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for MetadataImageMissingDefaultExportIssue {
    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    fn stage(&self) -> IssueStage {
        IssueStage::ProcessModule
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!(
            "Missing default export in metadata image route"
        )))
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.path.clone())
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Text(rcstr!(
            "This file is a metadata image route because of its filename. Export a default \
             function that returns an image. If this is a component, rename the file or move it \
             into a private folder such as \"app/_components\"."
        ))))
    }

    fn documentation_link(&self) -> RcStr {
        rcstr!(
            "https://nextjs.org/docs/app/api-reference/file-conventions/metadata/app-icons#using-icontsx-for-a-shared-component"
        )
    }
}

#[turbo_tasks::value(shared)]
struct StaticMetadataFileSizeIssue {
    img_name: RcStr,
    path: FileSystemPath,
    file_size: usize,
    file_size_limit_mb: usize,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for StaticMetadataFileSizeIssue {
    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!(
            "Static metadata file size exceeded"
        )))
    }

    fn stage(&self) -> IssueStage {
        IssueStage::ProcessModule
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.path.clone())
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        let current_size = (self.file_size as f32) / 1024.0 / 1024.0;
        Ok(Some(StyledString::Text(
            turbofmt!(
                "File size for {} image \"{}\" exceeds {}MB. (Current: {current_size:.1}MB)",
                self.img_name,
                self.path,
                self.file_size_limit_mb,
            )
            .await?,
        )))
    }

    fn documentation_link(&self) -> RcStr {
        rcstr!(
            "https://nextjs.org/docs/app/api-reference/file-conventions/metadata/opengraph-image#image-files-jpg-png-gif"
        )
    }
}
