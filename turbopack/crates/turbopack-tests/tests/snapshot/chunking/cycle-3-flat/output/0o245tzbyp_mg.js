(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-flat/input/a.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "a",
    ()=>a
]);
function a() {
    return Promise.all([
        __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-flat/input/b.js [test] (ecmascript, async loader)"),
        __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-flat/input/c.js [test] (ecmascript, async loader)")
    ]);
}
})]);

//# sourceMappingURL=1vzid0mz5v1to.js.map