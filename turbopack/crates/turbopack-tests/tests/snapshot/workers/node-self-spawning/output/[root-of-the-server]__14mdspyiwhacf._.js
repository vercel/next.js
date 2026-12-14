module.exports=["[turbopack-ecmascript]/worker/node/createWorker.ts [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

// Embedded worker-runtime helper. This file is bundled as a regular module and
// `__turbopack_require__`d by the module containing the worker call. That module
// passes this helper's default export to its generated Node.js worker-thread loader.
//
// The list of globals to forward is baked into this module at build time by
// `turbopack-ecmascript` replacing the `_TURBOPACK_WORKER_FORWARDED_GLOBALS_`
// free variable; the forwarded-global values are read from `globalThis`.
__turbopack_context__.s([
    "default",
    ()=>generateCreateWorker
]);
/**
 * Creates a Node.js worker thread by instantiating the given WorkerConstructor
 * with the appropriate path and options, including forwarded globals.
 *
 * @param WorkerConstructor The Worker constructor from worker_threads
 * @param workerPath Path to the worker entry chunk
 * @param workerOptions options to pass to the Worker constructor (optional)
 */ function createWorker(WorkerConstructor, workerPath, workerOptions) {
    // Build the forwarded globals object
    const forwardedGlobals = {};
    const globals = [];
    for(let i = 0; i < globals.length; i++){
        forwardedGlobals[globals[i]] = globalThis[globals[i]];
    }
    // Merge workerData with forwarded globals
    const existingWorkerData = workerOptions?.workerData || {};
    const options = {
        ...workerOptions,
        workerData: {
            ...typeof existingWorkerData === 'object' ? existingWorkerData : {},
            __turbopack_globals__: forwardedGlobals
        }
    };
    return new WorkerConstructor(workerPath, options);
}
function generateCreateWorker(entrypoint) {
    return (WorkerConstructor, workerOptions)=>createWorker(WorkerConstructor, entrypoint, workerOptions);
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/workers/node-self-spawning/input/index.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {

const { Worker } = (()=>{
    const e = new Error("Cannot find module 'node:worker_threads': Unsupported external type Url for commonjs reference");
    e.code = 'MODULE_NOT_FOUND';
    throw e;
})();
const path = (()=>{
    const e = new Error("Cannot find module 'node:path': Unsupported external type Url for commonjs reference");
    e.code = 'MODULE_NOT_FOUND';
    throw e;
})();
__turbopack_context__.r("[project]/turbopack/crates/turbopack-tests/tests/snapshot/workers/node-self-spawning/input/worker.js [test] (ecmascript, node worker thread loader)")(__turbopack_context__.r("[turbopack-ecmascript]/worker/node/createWorker.ts [test] (ecmascript)")["default"], Worker);
})];

//# sourceMappingURL=%5Broot-of-the-server%5D__14mdspyiwhacf._.js.map