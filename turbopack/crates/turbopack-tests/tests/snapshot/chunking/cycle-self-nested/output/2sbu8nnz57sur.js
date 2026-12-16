(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["object"==typeof document?document.currentScript:void 0,"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/index.js [test] (ecmascript)",((__turbopack_context__, module, exports) => {

// `a` loads itself with `import()`, and is entered through two async parents (`p` and `q`).
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/p.js [test] (ecmascript, async loader)").then(({ p })=>p());
__turbopack_context__.A("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/q.js [test] (ecmascript, async loader)").then(({ q })=>q());
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/p.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/1wddtmrfcyzja.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/p.js [test] (ecmascript)");
    });
});
}),"[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/q.js [test] (ecmascript, async loader)",((__turbopack_context__) => {

__turbopack_context__.v((parentImport) => {
    return Promise.all([
  "output/2845quvr3z_kn.js"
].map((chunk) => __turbopack_context__.l(chunk))).then(() => {
        return parentImport("[project]/turbopack/crates/turbopack-tests/tests/snapshot/chunking/cycle-self-nested/input/q.js [test] (ecmascript)");
    });
});
})]);

//# sourceMappingURL=3ch_8otgmi2z6.js.map