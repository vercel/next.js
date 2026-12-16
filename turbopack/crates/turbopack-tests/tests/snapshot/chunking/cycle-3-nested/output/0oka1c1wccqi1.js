(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/r.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "r",
    ()=>r
]);
function r() {
    return __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/c.js [test] (ecmascript, async loader)").then(({ c })=>c());
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/c.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/1hq69mvcvwo-i.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-3-nested/input/c.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=3e5kjmmdgpy53.js.map