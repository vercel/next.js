(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/c.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "c",
    ()=>c
]);
function c() {
    return Promise.all([
        __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/a.js [test] (ecmascript, async loader)"),
        __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/b.js [test] (ecmascript, async loader)")
    ]);
}
})]);

//# sourceMappingURL=03zecjuhzmv9i.js.map