use std::io::Write;

use anyhow::Result;
use indoc::writedoc;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, ValueToString, Vc};
use turbo_tasks_fs::{File, FileContent, FileSystemPath};
use turbo_tasks_hash::hash_xxh3_hash64;
use turbopack_core::{
    asset::{Asset, AssetContent},
    chunk::ChunkingContext,
    code_builder::{Code, CodeBuilder},
    ident::AssetIdent,
    output::{OutputAsset, OutputAssetsReference, OutputAssetsWithReferenced},
    source_map::{GenerateSourceMap, SourceMapAsset, SourceMapGenerationOptions, SourceMapType},
};
use turbopack_ecmascript::{emit_options::EcmascriptEmitOptions, minify::minify};

use crate::BrowserChunkingContext;

/// A pre-compiled worker entrypoint that bootstraps workers by reading config from URL params.
///
/// The worker receives a JSON array via URL params of the following structure:
/// `[PRELOAD_CHUNK_URLS, TURBOPACK_NEXT_CHUNK_URLS, ASSET_SUFFIX, WORKER_CHUNK_BASE_PATH,
/// ...forwarded_global_values]`
#[turbo_tasks::value(shared)]
#[derive(ValueToString)]
#[value_to_string("Ecmascript Browser Worker Entrypoint")]
pub struct EcmascriptBrowserWorkerEntrypoint {
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    /// Global variable names to forward from main thread to worker.
    /// These are assigned to `self` in the worker scope before loading chunks.
    /// Values are passed via URL params at indices 2+.
    forwarded_globals: ResolvedVc<Vec<RcStr>>,
}

#[turbo_tasks::value_impl]
impl EcmascriptBrowserWorkerEntrypoint {
    #[turbo_tasks::function]
    pub async fn new(
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
        forwarded_globals: Vc<Vec<RcStr>>,
    ) -> Result<Vc<Self>> {
        Ok(EcmascriptBrowserWorkerEntrypoint {
            chunking_context,
            forwarded_globals: forwarded_globals.to_resolved().await?,
        }
        .cell())
    }

    #[turbo_tasks::function]
    async fn code(self: Vc<Self>) -> Result<Vc<Code>> {
        let this = self.await?;

        let forwarded_globals = this.forwarded_globals.await?;
        // The shared-runtime worker bootstrap loads a dedicated last `runtime.js`; without it the
        // runtime is inlined into the module/evaluate chunks, so load the chunk list as-is.
        let shared_runtime =
            match ResolvedVc::try_downcast_type::<BrowserChunkingContext>(this.chunking_context) {
                Some(browser_chunking_context) => {
                    *browser_chunking_context.shared_runtime().await?
                }
                None => false,
            };
        let mut code = generate_worker_bootstrap_code(&forwarded_globals, shared_runtime)?;

        let ecma_opts = EcmascriptEmitOptions::get_or_default(*this.chunking_context).await?;
        if let Some(ref swc_opts) = ecma_opts.standalone_minify_options {
            code = minify(
                code,
                this.chunking_context
                    .emitted_source_map_type()
                    .await?
                    .is_some(),
                swc_opts,
            )?;
        }

        Ok(code.cell())
    }

    #[turbo_tasks::function]
    async fn ident_for_path(&self) -> Result<Vc<AssetIdent>> {
        let chunk_root_path = self.chunking_context.chunk_root_path().owned().await?;
        let forwarded_globals = self.forwarded_globals.await?;
        let globals_hash = hash_xxh3_hash64(&*forwarded_globals);
        let ident = AssetIdent::from_path(chunk_root_path)
            .with_modifier(rcstr!("turbopack worker entrypoint"))
            .with_modifier(format!("{globals_hash:08x}").into());
        Ok(ident.into_vc())
    }

    #[turbo_tasks::function]
    async fn source_map(self: Vc<Self>) -> Result<Vc<SourceMapAsset>> {
        let this = self.await?;
        Ok(SourceMapAsset::new(
            *this.chunking_context,
            self.ident_for_path(),
            Vc::upcast(self),
            rcstr!(".js"),
        ))
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for EcmascriptBrowserWorkerEntrypoint {
    #[turbo_tasks::function]
    async fn references(self: Vc<Self>) -> Result<Vc<OutputAssetsWithReferenced>> {
        let this = self.await?;
        let mut references = Vec::new();
        if *this
            .chunking_context
            .reference_chunk_source_maps(Vc::upcast(self))
            .await?
        {
            references.push(ResolvedVc::upcast(self.source_map().to_resolved().await?));
        }
        Ok(OutputAssetsWithReferenced::from_assets(Vc::cell(
            references,
        )))
    }
}

#[turbo_tasks::value_impl]
impl OutputAsset for EcmascriptBrowserWorkerEntrypoint {
    #[turbo_tasks::function]
    async fn path(self: Vc<Self>) -> Result<Vc<FileSystemPath>> {
        let this = self.await?;
        let ident = self.ident_for_path();
        Ok(this.chunking_context.chunk_path(
            Some(Vc::upcast(self)),
            ident,
            Some(rcstr!("turbopack-worker")),
            rcstr!(".js"),
        ))
    }
}

#[turbo_tasks::value_impl]
impl Asset for EcmascriptBrowserWorkerEntrypoint {
    #[turbo_tasks::function]
    async fn content(self: Vc<Self>) -> Result<Vc<AssetContent>> {
        Ok(AssetContent::file(
            FileContent::Content(File::from(
                self.code()
                    .to_rope_with_magic_comments(
                        *self
                            .await?
                            .chunking_context
                            .emitted_source_map_type()
                            .await?,
                        || self.source_map(),
                    )
                    .await?,
            ))
            .cell(),
        ))
    }
}

#[turbo_tasks::value_impl]
impl GenerateSourceMap for EcmascriptBrowserWorkerEntrypoint {
    #[turbo_tasks::function]
    fn generate_source_map(self: Vc<Self>, ty: SourceMapType) -> Vc<FileContent> {
        self.code().generate_source_map(ty)
    }
}

/// Generates the worker bootstrap code as inline JavaScript.
///
/// The worker receives a JSON array via URL params of the following structure:
/// `[PRELOAD_CHUNK_URLS, TURBOPACK_NEXT_CHUNK_URLS, ASSET_SUFFIX, WORKER_CHUNK_BASE_PATH,
/// ...forwarded_global_values]`
fn generate_worker_bootstrap_code(
    forwarded_globals: &[RcStr],
    shared_runtime: bool,
) -> Result<Code> {
    let mut code: CodeBuilder = CodeBuilder::new(false, SourceMapGenerationOptions::NONE);

    // Generate the Object.assign properties for forwarded globals
    // params[0] = preload chunk URLs, params[1] = chunk URLs,
    // params[2] = ASSET_SUFFIX, params[3] = WORKER_CHUNK_BASE_PATH,
    // params[4+] = forwarded globals
    let mut global_assignments = vec![
        "TURBOPACK_NEXT_CHUNK_URLS: nextChunkUrls".to_string(),
        "TURBOPACK_ASSET_SUFFIX: param(2)".to_string(),
        "TURBOPACK_CHUNK_BASE_PATH: param(3)".to_string(),
    ];
    for (i, name) in forwarded_globals.iter().enumerate() {
        // Forwarded globals start at params[4]
        global_assignments.push(format!("{name}: param({n})", n = i + 4));
    }
    let globals_js = global_assignments.join(",\n    ");

    // This code is slightly paranoid to avoid being useful as an XSS gadget.
    //
    // First, it verifies that it is running in a worker environment, which
    // guarantees that the requestor shares the same origin as the script
    // itself.
    //
    // Additionally, the code only allows loading scripts from the same origin,
    // mitigating the risk that the worker could be exploited to fetch or run
    // scripts from cross-origin sources.
    //
    // The snippet also validates types for all parameters to prevent unexpected
    // usage.

    // Common preamble: validate the worker context and parse the URL params.
    //
    // `preloadUrls` (params[0]) are the chunks already loaded in the runtime that created this
    // worker. They carry module factories this worker's own chunk group omitted (because the
    // creating runtime already had them), so they must be registered before the worker's
    // evaluate chunk instantiates the entry module, which is why they come first in the params.
    writedoc!(
        code,
        r##"
        (function() {{
        function abort(message) {{
            console.error(message);
            throw new Error(message);
        }}
        if (
            typeof self["WorkerGlobalScope"] === "undefined" ||
            !(self instanceof self["WorkerGlobalScope"])
        ) {{
            abort("Worker entrypoint must be loaded in a worker context");
        }}

        // Try querystring first (SharedWorker), then hash (legacy Worker URLs).
        // Dedicated workers created by `createWorker` send params via
        // postMessage instead so Cache Storage responses cannot strip or
        // substitute the fragment via `location.href`.
        var url = new URL(location.href);
        var paramsString = url.searchParams.get("params");
        if (!paramsString && url.hash.startsWith("#params=")) {{
            paramsString = decodeURIComponent(url.hash.slice("#params=".length));
        }}

        // Chunks are relative to the origin; only allow loading same-origin scripts.
        function sameOriginUrl(chunk) {{
            var chunkUrl = new URL(chunk, location.origin);
            if (chunkUrl.origin !== location.origin) {{
                abort("Refusing to load script from foreign origin: " + chunkUrl.origin);
            }}
            return chunkUrl.toString();
        }}

        function bootstrap(rawParams) {{
            if (!rawParams) abort("Missing worker bootstrap config");

            var params = JSON.parse(rawParams);
            var param = (n) => typeof params[n] === 'string' ? params[n] : '';
            var preloadUrls = Array.isArray(params[0]) ? params[0] : [];
            var chunkUrls = Array.isArray(params[1]) ? params[1] : [];
        "##,
    )?;

    if shared_runtime {
        // With a shared runtime the runtime is a separate last chunk. Pull it off the front (the
        // list is reversed by `createWorker`) so we can load it after the module chunks below.
        writedoc!(
            code,
            r##"

            // The Turbopack runtime is the last asset emitted by (see
            // `BrowserChunkingContext::evaluated_chunk_group`). `createWorker`
            // reverses the chunk list, so it is the first item in `chunkUrls`.
            var runtimeUrl = chunkUrls.length > 0 ? chunkUrls.shift() : undefined;
            "##,
        )?;
    }

    // Build the actual load order and the matching `TURBOPACK_NEXT_CHUNK_URLS`
    // bookkeeping array. `chunkUrls` arrives reversed (see `createWorker`), so
    // reversing it back yields the worker's own chunks in load order. Preloaded
    // chunks go first so their factories are registered before the worker's
    // evaluate chunk runs the entry module. The runtime reads the current chunk
    // for each registration by `pop()`ing `TURBOPACK_NEXT_CHUNK_URLS`, so that
    // array must be exactly the reverse of the load order.
    writedoc!(
        code,
        r##"

        var loadOrder = preloadUrls.concat(chunkUrls.slice().reverse());
        var nextChunkUrls = loadOrder.slice().reverse();
        "##,
    )?;

    if shared_runtime {
        // Appended only after `nextChunkUrls` is built: the runtime chunk doesn't register through
        // `TURBOPACK_NEXT_CHUNK_URLS`.
        writedoc!(
            code,
            r##"

            // Load the runtime last so it drains the registrations of the chunks loaded before it.
            if (runtimeUrl) loadOrder.push(runtimeUrl);
            "##,
        )?;
    }

    writedoc!(
        code,
        r##"

        Object.assign(self, {{
            {0}
        }});
        "##,
        globals_js
    )?;

    writedoc!(
        code,
        r##"

        if (loadOrder.length > 0) {{
            var scriptsToLoad = [];
            for (var i = 0; i < loadOrder.length; i++) {{
                scriptsToLoad.push(sameOriginUrl(loadOrder[i]));
            }}
            importScripts.apply(self, scriptsToLoad);
        }}
        }}

        if (paramsString) {{
            bootstrap(paramsString);
        }} else {{
            function onBootstrapMessage(event) {{
                if (
                    event.data &&
                    typeof event.data === "object" &&
                    typeof event.data.__turbopack_worker_params__ === "string"
                ) {{
                    self.removeEventListener("message", onBootstrapMessage);
                    bootstrap(event.data.__turbopack_worker_params__);
                }}
            }}
            self.addEventListener("message", onBootstrapMessage);
        }}
        }})();
        "##,
    )?;

    Ok(code.build())
}
