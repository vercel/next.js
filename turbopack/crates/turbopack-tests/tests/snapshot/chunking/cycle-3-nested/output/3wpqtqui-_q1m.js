(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/a.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "a",
    ()=>a
]);
function a() {
    return Promise.all([
        __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/b.js [test] (ecmascript, async loader)"),
        __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/c.js [test] (ecmascript, async loader)")
    ]);
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/b.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/221wwers04n9v.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/b.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/c.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/2_k9o6w5ihv8a.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/c.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=3caw_08cbg3nr.js.map