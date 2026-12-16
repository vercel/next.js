(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-single/input/b.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "b",
    ()=>b
]);
function b() {
    return __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-single/input/a.js [test] (ecmascript, async loader)").then(({ a })=>a());
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-single/input/a.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/1tdtp5hhl_ov9.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-single/input/a.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-single/input/b.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.resolve().then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-single/input/b.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=0pb6r5f8vrihv.js.map