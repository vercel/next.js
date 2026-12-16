(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-nested/input/p.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "p",
    ()=>p
]);
function p() {
    return __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-nested/input/a.js [test] (ecmascript, async loader)").then(({ a })=>a());
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-nested/input/a.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/0e16v0j2bhezq.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-2-nested/input/a.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=2npqk6mkg3c8m.js.map