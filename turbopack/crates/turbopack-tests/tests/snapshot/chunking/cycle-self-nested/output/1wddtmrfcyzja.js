(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/p.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "p",
    ()=>p
]);
function p() {
    return __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/a.js [test] (ecmascript, async loader)").then(({ a })=>a(1));
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/a.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/1c1opv4-1mj20.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/a.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=18snuv_4hx-re.js.map