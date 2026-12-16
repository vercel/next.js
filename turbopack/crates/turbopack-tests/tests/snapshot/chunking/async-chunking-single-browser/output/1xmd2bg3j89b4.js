(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/a.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "a",
    ()=>a
]);
var __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$chunking$2f$async$2d$chunking$2d$single$2d$browser$2f$input$2f$shared$2e$js__$5b$test$5d$__$28$ecmascript$29$__ = __turbopack_context__.i("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/shared.js [test] (ecmascript)");
;
function a() {
    console.log('a', __TURBOPACK__imported__module__$5b$project$5d2f$turbopack$2f$crates$2f$turbopack$2d$tests$2f$tests$2f$snapshot$2f$chunking$2f$async$2d$chunking$2d$single$2d$browser$2f$input$2f$shared$2e$js__$5b$test$5d$__$28$ecmascript$29$__["shared"]);
    __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/b.js [test] (ecmascript, async loader)").then(({ b })=>b());
    return __turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/target.js [test] (ecmascript, async loader)").then(({ target })=>target());
}
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/shared.js [test] (ecmascript)",((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "shared",
    ()=>shared
]);
const shared = 'shared';
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/a.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.resolve().then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/a.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/b.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/1q2480pinig7n.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/b.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/target.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/4250pdo4fx-bu.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/async-chunking-single-browser/input/target.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=3ih9i8xg96kgf.js.map