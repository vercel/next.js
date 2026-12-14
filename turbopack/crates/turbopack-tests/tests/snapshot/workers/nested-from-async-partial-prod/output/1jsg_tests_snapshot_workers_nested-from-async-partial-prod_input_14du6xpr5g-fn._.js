(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["output/1jsg_tests_snapshot_workers_nested-from-async-partial-prod_input_14du6xpr5g-fn._.js","[project]/turbopack/crates/turbopack-tests/tests/snapshot/workers/nested-from-async-partial-prod/input/index.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {

// Two page-spawned workers load the same async chunk, which spawns a nested
// worker. The nested worker uses `w2only.js`, which only the second worker has
// loaded. Created from the first worker, the nested worker must still get it.
__turbopack_context__.r("[project]/turbopack/crates/turbopack-tests/tests/snapshot/workers/nested-from-async-partial-prod/input/w1.js [test] (ecmascript, worker loader)")(__turbopack_context__.r("[turbopack-ecmascript]/worker/browser/createWorker.ts [test] (ecmascript)")["default"], Worker);
__turbopack_context__.r("[project]/turbopack/crates/turbopack-tests/tests/snapshot/workers/nested-from-async-partial-prod/input/w2.js [test] (ecmascript, worker loader)")(__turbopack_context__.r("[turbopack-ecmascript]/worker/browser/createWorker.ts [test] (ecmascript)")["default"], Worker);
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/workers/nested-from-async-partial-prod/input/w1.js [test] (ecmascript, worker loader)",((__turbopack_context__) => {

__turbopack_context__.v((createWorker, WorkerConstructor, workerOptions) => createWorker("output/1bw2_tests_snapshot_workers_nested-from-async-partial-prod_output_0uy0mninb8pht._.js", ["output/1jsg_tests_snapshot_workers_nested-from-async-partial-prod_input_0mm2t_x1f30af._.js","output/1ece_tests_snapshot_workers_nested-from-async-partial-prod_input_w1_1s5gt186tr_7v.js"])(WorkerConstructor, workerOptions));
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/workers/nested-from-async-partial-prod/input/w2.js [test] (ecmascript, worker loader)",((__turbopack_context__) => {

__turbopack_context__.v((createWorker, WorkerConstructor, workerOptions) => createWorker("output/1bw2_tests_snapshot_workers_nested-from-async-partial-prod_output_0uy0mninb8pht._.js", ["output/1jsg_tests_snapshot_workers_nested-from-async-partial-prod_input_11cs56kbb9vm5._.js","output/1ece_tests_snapshot_workers_nested-from-async-partial-prod_input_w2_1_tqjbtqtwwe7.js"])(WorkerConstructor, workerOptions));
})]);

//# sourceMappingURL=1jsg_tests_snapshot_workers_nested-from-async-partial-prod_input_14du6xpr5g-fn._.js.map