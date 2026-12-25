# turbopack-tests

An extracted crate to perform snapshot tests on turbopack.

## Testing

It's possible to only run the snapshot tests using [nextest][]'s filter
expressions:

```bash
cargo nextest run -E 'test(snapshot)'
```

The filter supports any substring, and only test names which contain
that substring will run.

## Updating Snapshot

If you've made a change that requires many snapshot updates, you can
automatically update all outputs using the `UPDATE` command line env:

```bash
UPDATE=1 cargo nextest run -E 'test(snapshot)'
```

## Browser execution tests

Execution tests (`tests/execution/`) run in Node.js. To test code built for the browser, such as
web workers, set `"browser": true` in the test's `options.json`. Then `input/page.js` is also built
for the browser, into `output/browser/`, before the test runs. The test (`input/index.js`) loads
that build in an emulated page with `loadPage(import.meta.url)` from
`tests/execution/turbopack/__helpers__/browser.js`, and checks the messages its workers post. The
emulation covers only what the browser runtime and workers need. See the helper for its limits.

Set `"supportModuleFederation": true` when a browser fixture needs the optional federation
runtime state or external script loader. Ordinary chunk loading does not require it.

A test that also sets `"diagnosticsOnly": true` runs nothing. Its browser build must report an
error, and the issues are compared to the test's `issues/` directory. Such a test still needs an
`input/index.js`, so that it is discovered.

[nextest]: https://nexte.st/
