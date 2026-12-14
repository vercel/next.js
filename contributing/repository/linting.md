# Linting

The Next.js repository runs [ESLint](https://eslint.org), [oxfmt](https://oxc.rs/docs/guide/usage/formatter.html) and [alex](https://alexjs.com) to lint and format code and documentation.

To lint all code you can run:

```sh
pnpm lint
```

To fix formatting and ESLint errors, run:

```sh
pnpm lint-fix
```

Not all rules can be auto-fixed, some require manual changes.

If you get a warning by alex, follow the instructions to correct the language.

## ESLint

We recommend installing the [ESLint plugin for VS Code](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint).

You can find the enabled rules in the [ESLint config](../../eslint.config.mjs).

## Formatting

Run `pnpm format-check` to check formatting or `pnpm format-fix` to fix it. Pass a file or directory to either command to limit its scope. For VS Code, install the [Oxc extension](https://marketplace.visualstudio.com/items?itemName=oxc.oxc-vscode).

In the [oxfmt config](../../.oxfmtrc.jsonc), `ignorePatterns` lists files that oxfmt would reformat or cannot parse. The [format script](../../scripts/format.mjs) and pre-commit hook use [Prettier](https://prettier.io) for those files. Use [.prettierignore](../../.prettierignore) for files both formatters should skip.

When upgrading oxfmt, remove a file from `ignorePatterns` and run `pnpm exec oxfmt --check <file>`. Keep the entry removed if oxfmt checks the file without changes.

## alex

We recommend installing the [AlexJS Linter extension for VSCode](https://marketplace.visualstudio.com/items?itemName=TLahmann.alex-linter)

You can find the configuration in the [alex config](../../.alexrc).
