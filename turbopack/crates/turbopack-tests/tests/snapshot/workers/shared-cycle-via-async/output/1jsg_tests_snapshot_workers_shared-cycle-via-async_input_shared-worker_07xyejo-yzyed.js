(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["output/1jsg_tests_snapshot_workers_shared-cycle-via-async_input_shared-worker_07xyejo-yzyed.js","[project]/turbopack/crates/turbopack-tests/tests/snapshot/workers/shared-cycle-via-async/input/shared-worker.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {

self.onconnect = async (event)=>{
    const { connect } = await __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/workers/shared-cycle-via-async/input/connect.js [test] (ecmascript, async loader)");
    connect();
    event.ports[0].postMessage('connected');
};
})]);

//# sourceMappingURL=1jsg_tests_snapshot_workers_shared-cycle-via-async_input_shared-worker_07xyejo-yzyed.js.map