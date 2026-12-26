# Linting

The Next.js repository runs [Oxlint](https://oxc.rs/docs/guide/usage/linter.html) for JavaScript and TypeScript, [ESLint](https://eslint.org) for MDX, [oxfmt](https://oxc.rs/docs/guide/usage/formatter.html) and [alex](https://alexjs.com) to lint and format code and documentation.

To lint all code you can run:

```sh
pnpm lint
```

To fix formatting and lint errors, run:

```sh
pnpm lint-fix
```

Not all rules can be auto-fixed, some require manual changes.

If you get a warning by alex, follow the instructions to correct the language.

## JavaScript, TypeScript and MDX

Run `pnpm lint-oxlint` for JavaScript and TypeScript, or pass individual files or directories (for example, `pnpm lint-oxlint packages/next/src/server`). The [Oxlint config](../../.oxlintrc.jsonc) lists the rules explicitly. The CLI runs type-aware checks on repository code; lint-staged skips these checks. In VS Code, use the [Oxc extension](https://marketplace.visualstudio.com/items?itemName=oxc.oxc-vscode).

Run `pnpm lint-mdx` for MDX. The [ESLint config](../../eslint.config.mjs) retains the MDX parser and remark processor. Install the [ESLint extension](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) for MDX diagnostics.

## Formatting

Run `pnpm format-check` to check formatting or `pnpm format-fix` to fix it. Pass a file or directory to either command to limit its scope. For VS Code, install the [Oxc extension](https://marketplace.visualstudio.com/items?itemName=oxc.oxc-vscode).

The [oxfmt config](../../.oxfmtrc.jsonc) defines the formatting rules and the `ignorePatterns` for generated files and syntax-sensitive fixtures. Use Node.js 20.19.x or later in the 20.x line, or Node.js 22.12.0 or later, to run oxfmt.

## alex

We recommend installing the [AlexJS Linter extension for VSCode](https://marketplace.visualstudio.com/items?itemName=TLahmann.alex-linter)

You can find the configuration in the [alex config](../../.alexrc).
