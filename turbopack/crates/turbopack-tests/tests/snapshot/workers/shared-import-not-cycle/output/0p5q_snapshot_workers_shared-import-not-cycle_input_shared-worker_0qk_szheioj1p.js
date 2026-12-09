(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["output/0p5q_snapshot_workers_shared-import-not-cycle_input_shared-worker_0qk_szheioj1p.js","[project]/turbopack/crates/turbopack-tests/tests/snapshot/workers/shared-import-not-cycle/input/shared-worker.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "greeting",
    ()=>greeting
]);
const greeting = 'hello';
self.onconnect = (event)=>event.ports[0].postMessage(greeting);
})]);

//# sourceMappingURL=0p5q_snapshot_workers_shared-import-not-cycle_input_shared-worker_0qk_szheioj1p.js.map