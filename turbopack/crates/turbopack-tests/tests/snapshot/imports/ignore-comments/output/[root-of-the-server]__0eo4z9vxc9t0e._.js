(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["output/[root-of-the-server]__0eo4z9vxc9t0e._.js","[turbopack-ecmascript]/worker/browser/createWorker.ts [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

// Embedded worker-runtime helper. This file is bundled as a regular module and
// `__turbopack_require__`d by the module containing the worker call. That module
// passes this helper's default export to its generated web-worker loader.
//
// The chunk-URL builder, the chunk base path and the asset suffix are read from
// the shared `__turbopack_chunk_relative_url__` / `__turbopack_chunk_base_path__`
// / `__turbopack_chunk_asset_suffix__` runtime primitives. The worker base-path
// override and forwarded-global names are baked into this module at build time by
// `turbopack-ecmascript` replacing the `_TURBOPACK_WORKER_BASE_PATH_` /
// `_TURBOPACK_WORKER_FORWARDED_GLOBALS_` free variables, and the forwarded-global
// values are read from `globalThis`.
__turbopack_context__.s([
    "default",
    ()=>generateCreateWorker
]);
/**
 * Creates a web worker by instantiating the given WorkerConstructor with the
 * appropriate URL and options.
 *
 * The entrypoint is a pre-compiled worker runtime file. The params configure
 * which module chunks to load and which module to run as the entry point.
 *
 * The params are a JSON array of the following structure:
 * `[PRELOAD_CHUNK_URLS, TURBOPACK_NEXT_CHUNK_URLS, ASSET_SUFFIX, WORKER_CHUNK_BASE_PATH, ...workerForwardedGlobals values]`
 *
 * `PRELOAD_CHUNK_URLS` comes first because it is loaded first.
 *
 * @param WorkerConstructor The Worker or SharedWorker constructor
 * @param entrypoint path to the worker entrypoint chunk
 * @param moduleChunks list of module chunk paths to load
 * @param workerOptions options to pass to the Worker constructor (optional)
 */ function createWorker(WorkerConstructor, entrypoint, moduleChunks, workerOptions) {
    const isSharedWorker = WorkerConstructor.name === 'SharedWorker';
    // `WORKER_BASE_PATH` overrides `CHUNK_BASE_PATH` for the entrypoint and the
    // module chunks loaded inside the worker, keeping them same-origin to each
    // other when `CHUNK_BASE_PATH` (= `assetPrefix`) is a cross-origin CDN.
    // `null` falls back; an empty string is treated as a literal empty prefix.
    const workerBasePath = null ?? /*TURBOPACK member replacement*/ __turbopack_context__.b;
    // The worker's own chunks. Kept in their original order (and reversed the
    // same way as before) so the shared runtime chunk — emitted last by
    // `evaluated_chunk_group` — ends up first and the bootstrap can `shift()` it
    // off to load it after everything else.
    const workerChunkPaths = moduleChunks.map((chunk)=>typeof chunk === 'string' ? chunk : chunk.path);
    const workerChunkSet = new Set(workerChunkPaths);
    // Only a dedicated worker created by another worker inherits availability. A
    // worker created by a page has a self-contained chunk group and must not
    // import all the page's JS chunks. Workers have no `document`, including
    // shared workers. Nested workers re-import their parent's JS chunks because
    // module factories cannot be transferred across realms.
    //
    // A SharedWorker never gets a preload list: its instance is identified by its
    // URL (which carries these params), and any creator with the same URL attaches
    // to it, so the URL must not depend on what the creator has loaded. Its chunk
    // group is always self-contained instead.
    //
    // These must be registered *before* the worker's own chunks: the worker's
    // evaluate chunk instantiates the entry module, whose factory may live in one
    // of these chunks.
    //
    // A worker loader has the same module id in every chunk group (its ident
    // excludes availability info) but a different chunk list per group. The
    // runtime keeps the first factory registered for an id, so the preloaded
    // (parent's) copy wins. That is still correct: it was pruned against modules
    // the parent had loaded, and all of those are forwarded again by this list.
    // They travel in their own params slot — first, since they load first.
    const preloadChunkPaths = (!isSharedWorker && typeof importScripts !== 'undefined' ? /*TURBOPACK member replacement*/ __turbopack_context__.G() : []).filter((chunkPath)=>!workerChunkSet.has(chunkPath));
    const chunkUrls = workerChunkPaths.map((chunkPath)=>/*TURBOPACK member replacement*/ __turbopack_context__.h(chunkPath, workerBasePath)).reverse();
    const preloadUrls = preloadChunkPaths.map((chunkPath)=>/*TURBOPACK member replacement*/ __turbopack_context__.h(chunkPath, workerBasePath));
    const params = [
        preloadUrls,
        chunkUrls,
        /*TURBOPACK member replacement*/ __turbopack_context__.X,
        workerBasePath
    ];
    const globals = [];
    for(let i = 0; i < globals.length; i++){
        params.push(globalThis[globals[i]]);
    }
    const url = new URL(/*TURBOPACK member replacement*/ __turbopack_context__.h(entrypoint, workerBasePath), location.origin);
    const paramsJson = JSON.stringify(params);
    if (isSharedWorker) {
        url.searchParams.set('params', paramsJson);
    } else {
        url.hash = '#params=' + encodeURIComponent(paramsJson);
    }
    // Remove type: "module" from options since our worker entrypoint is not a module
    const options = workerOptions ? {
        ...workerOptions,
        type: undefined
    } : undefined;
    return new WorkerConstructor(url, options);
}
function generateCreateWorker(entrypoint, moduleChunks) {
    return (WorkerConstructor, workerOptions)=>createWorker(WorkerConstructor, entrypoint, moduleChunks, workerOptions);
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/ignore-comments/input/ignore-worker.cjs (static in ecmascript)",((__turbopack_context__) => {

__turbopack_context__.q("/static/ignore-worker.3cqstqcuvhq6o.cjs");}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/ignore-comments/input/index.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {

var __TURBOPACK__import$2e$meta__ = {
    get url () {
        return __turbopack_context__.F("turbopack/crates/turbopack-tests/tests/snapshot/imports/ignore-comments/input/index.js");
    },
    env: {
        DEV: true,
        PROD: false,
        MODE: "development",
        BASE_URL: "/",
        SSR: false
    }
};
// Ignore comments on imports and requires are covered by the
// `imports/ignore-comments` execution test. Web workers are only created for
// browser targets, so this case is covered by a snapshot test.
__turbopack_context__.r("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/ignore-comments/input/vercel.cjs [test] (ecmascript, worker loader)")(__turbopack_context__.r("[turbopack-ecmascript]/worker/browser/createWorker.ts [test] (ecmascript)")["default"], Worker);
// Shouldn't cause a worker to be created, but `ignore-worker.cjs` is still
// pulled in by `new URL()`
new Worker(new __turbopack_context__.U(__turbopack_context__.r("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/ignore-comments/input/ignore-worker.cjs (static in ecmascript)")));
new Worker(new __turbopack_context__.U(__turbopack_context__.r("[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/ignore-comments/input/ignore-worker.cjs (static in ecmascript)")));
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/imports/ignore-comments/input/vercel.cjs [test] (ecmascript, worker loader)",((__turbopack_context__) => {

__turbopack_context__.v((createWorker, WorkerConstructor, workerOptions) => createWorker("output/0ce9_turbopack-tests_tests_snapshot_imports_ignore-comments_output_0uy0mninb8pht._.js", ["output/1jsg_tests_snapshot_imports_ignore-comments_input_vercel_cjs_0j-fab5w1df6z._.js","output/1ece_tests_snapshot_imports_ignore-comments_input_vercel_cjs_0_vdt2ki2mlm8._.js"])(WorkerConstructor, workerOptions));
})]);

//# sourceMappingURL=%5Broot-of-the-server%5D__0eo4z9vxc9t0e._.js.map