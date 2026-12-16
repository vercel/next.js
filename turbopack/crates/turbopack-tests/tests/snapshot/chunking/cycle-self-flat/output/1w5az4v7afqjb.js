(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-flat/input/index.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {

// `a` loads itself with `import()`, and is entered through two async parents (`p` and `q`).
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-flat/input/p.js [test] (ecmascript, async loader)").then(({ p })=>p());
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-flat/input/q.js [test] (ecmascript, async loader)").then(({ q })=>q());
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-flat/input/p.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/2z78_761e4b8g.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-flat/input/p.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-flat/input/q.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/3gkk9zhxnrmu8.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-flat/input/q.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=1qu41_--6x2j4.js.map