import { install } from "../helpers/install";
import { runFormat } from "../helpers/format";
import { runTypegen } from "../helpers/typegen";
import { copy } from "../helpers/copy";
import {
  getPackageManagerVersion,
  getPnpmMajorVersion,
} from "../helpers/get-pkg-manager";

import { async as glob } from "fast-glob";
import os from "os";
import fs from "fs/promises";
import path from "path";
import { cyan, bold } from "picocolors";
import { Sema } from "async-sema";
import pkg from "../package.json";

import { Bundler, GetTemplateFileArgs, InstallTemplateArgs } from "./types";

// Updated by scripts/sync-react.js.
const nextjsReactPeerVersion = "19.3.1";

function sorted(obj: Record<string, string>) {
  return Object.keys(obj)
    .sort()
    .reduce((acc: Record<string, string>, key) => {
      acc[key] = obj[key];

      return acc;
    }, {});
}

/**
 * Get the file path for a given file in a template, e.g. "next.config.js".
 */
export const getTemplateFile = ({
  template,
  mode,
  file,
}: GetTemplateFileArgs): string => {
  return path.join(__dirname, template, mode, file);
};

export const SRC_DIR_NAMES = ["app", "pages", "styles"];

/**
 * Install a Next.js internal template to a given `root` directory.
 */
export const installTemplate = async ({
  appName,
  root,
  packageManager,
  isOnline,
  template,
  mode,
  tailwind,
  eslint,
  biome,
  ultracite,
  srcDir,
  importAlias,
  skipInstall,
  bundler,
  reactCompiler,
  cacheComponents,
  agentFeedback,
}: InstallTemplateArgs) => {
  console.log(bold(`Using ${packageManager}.`));

  /**
   * Copy the template files to the target directory.
   */
  console.log("\nInitializing project with template:", template, "\n");
  const isApi = template === "app-api";
  const templatePath = path.join(__dirname, template, mode);
  const copySource = ["**"];
  if (!eslint) copySource.push("!eslint.config.mjs");
  if (!biome || ultracite) copySource.push("!biome.json");
  if (!tailwind || bundler === Bundler.Turbopack) {
    copySource.push("!postcss.config.mjs");
  }

  await copy(copySource, root, {
    parents: true,
    cwd: templatePath,
    rename(name) {
      switch (name) {
        case "gitignore": {
          return `.${name}`;
        }
        // README.md is ignored by webpack-asset-relocator-loader used by ncc:
        // https://github.com/vercel/webpack-asset-relocator-loader/blob/e9308683d47ff507253e37c9bcbb99474603192b/src/asset-relocator.js#L227
        case "README-template.md": {
          return "README.md";
        }
        default: {
          return name;
        }
      }
    },
  });

  // The starter files don't follow every Ultracite rule. Allow only what they
  // need, so new apps pass linting and the rules still apply to new code.
  const hasStarterFiles = !isApi && !template.endsWith("-empty");

  if (ultracite && eslint) {
    const isAppRouter = template.startsWith("app");
    const isJavaScript = mode === "js";
    const overrides: string[] = [];

    if (hasStarterFiles) {
      overrides.push(`  {
    // \`next/font\` has to be called at the top level of a module.
    files: ["${isAppRouter ? "**/app/layout.*" : "**/pages/index.*"}"],
    rules: {${isJavaScript ? '\n      camelcase: "off",' : ""}
      "unicorn/no-top-level-side-effects": "off",
    },
  },
`);
    }
    if (hasStarterFiles && !isAppRouter && isJavaScript) {
      overrides.push(`  {
    files: ["**/pages/api/hello.js"],
    rules: {
      "no-magic-numbers": "off",
    },
  },
`);
    }

    if (bundler === Bundler.Rspack) {
      overrides.push(`  {
    // \`withRspack\` wraps the exported config.
    files: ["next.config.*"],
    rules: {
      "unicorn/no-top-level-side-effects": "off",
    },
  },
`);
    }

    const eslintConfigFile = path.join(root, "eslint.config.mjs");
    await fs.writeFile(
      eslintConfigFile,
      (await fs.readFile(eslintConfigFile, "utf8"))
        .replace(
          "\nconst eslintConfig",
          'import core from "ultracite/eslint/core";\n\nconst eslintConfig',
        )
        .replace(
          "  // Override default ignores",
          `  ...core,\n${overrides.join("")}  // Override default ignores`,
        ),
    );
  }

  if (ultracite && biome) {
    const overrides: object[] = [];

    if (hasStarterFiles) {
      // The images in `public` get their alt text where they're used.
      overrides.push({
        includes: ["**/*.svg"],
        linter: { rules: { a11y: { noSvgWithoutTitle: "off" } } },
      });
    }
    if (hasStarterFiles && template.startsWith("default")) {
      overrides.push({
        includes: ["**/pages/api/hello.*"],
        linter: {
          rules: {
            correctness: { noUnusedFunctionParameters: "off" },
            style: { useConsistentTypeDefinitions: "off" },
          },
        },
      });
    }

    const biomeConfig = {
      $schema: "./node_modules/@biomejs/biome/configuration_schema.json",
      extends: [
        "ultracite/biome/core",
        "ultracite/biome/react",
        "ultracite/biome/next",
      ],
      // The starter CSS modules use `text-wrap: balance`.
      ...(hasStarterFiles &&
        !tailwind && {
          linter: {
            rules: {
              suspicious: {
                useBaseline: {
                  level: "error",
                  options: { allowProperties: ["text-wrap"] },
                },
              },
            },
          },
        }),
      ...(overrides.length > 0 && { overrides }),
    };
    await fs.writeFile(
      path.join(root, "biome.json"),
      JSON.stringify(biomeConfig, null, 2) + os.EOL,
    );
  }

  const nextConfigFile = path.join(
    root,
    mode === "js" ? "next.config.mjs" : "next.config.ts",
  );
  // oxfmt puts the placeholder inline in an otherwise empty object. Keep it
  // on its own line in generated apps and for the option insertions below.
  let configContent = (await fs.readFile(nextConfigFile, "utf8")).replace(
    /\{\s*\/\* config options here \*\/\s*\}/,
    "{\n  /* config options here */\n}",
  );

  if (bundler === Bundler.Rspack) {
    configContent =
      `import withRspack from "next-rspack";\n\n` +
      configContent.replace(
        "export default nextConfig;",
        "export default withRspack(nextConfig);",
      );
  }

  if (tailwind && bundler === Bundler.Turbopack) {
    configContent = configContent.replace(
      "/* config options here */\n",
      `/* config options here */
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
      },
    },
  },
`,
    );
  }

  if (reactCompiler) {
    configContent = configContent.replace(
      "/* config options here */\n",
      "/* config options here */\n  reactCompiler: true,\n",
    );
  }

  if (cacheComponents) {
    // `partialPrefetching` is enabled alongside `cacheComponents` because the
    // only reason to disable it is when adopting `cacheComponents` from before
    // the option existed.
    configContent = configContent.replace(
      "/* config options here */\n",
      "/* config options here */\n  cacheComponents: true,\n  partialPrefetching: true,\n",
    );
  }

  if (agentFeedback) {
    configContent = configContent.replace(
      "/* config options here */\n",
      "/* config options here */\n  agentFeedback: true,\n",
    );
  }

  await fs.writeFile(nextConfigFile, configContent);

  const tsconfigFile = path.join(
    root,
    mode === "js" ? "jsconfig.json" : "tsconfig.json",
  );
  await fs.writeFile(
    tsconfigFile,
    (await fs.readFile(tsconfigFile, "utf8"))
      .replace(
        `"@/*": ["./*"]`,
        srcDir ? `"@/*": ["./src/*"]` : `"@/*": ["./*"]`,
      )
      .replace(`"@/*":`, `"${importAlias}":`),
  );

  // update import alias in any files if not using the default
  if (importAlias !== "@/*") {
    const files = await glob("**/*", {
      cwd: root,
      dot: true,
      stats: false,
      // We don't want to modify compiler options in [ts/js]config.json
      // and none of the files in the .git folder
      // TODO: Refactor this to be an allowlist, rather than a denylist,
      // to avoid corrupting files that weren't intended to be replaced

      ignore: [
        "tsconfig.json",
        "jsconfig.json",
        ".git/**/*",
        "**/fonts/**",
        "**/favicon.ico",
      ],
    });
    const writeSema = new Sema(8, { capacity: files.length });
    await Promise.all(
      files.map(async (file) => {
        await writeSema.acquire();
        const filePath = path.join(root, file);
        if ((await fs.stat(filePath)).isFile()) {
          await fs.writeFile(
            filePath,
            (await fs.readFile(filePath, "utf8")).replace(
              `@/`,
              `${importAlias.replace(/\*/g, "")}`,
            ),
          );
        }
        writeSema.release();
      }),
    );
  }

  if (srcDir) {
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await Promise.all(
      SRC_DIR_NAMES.map(async (file) => {
        await fs
          .rename(path.join(root, file), path.join(root, "src", file))
          .catch((err) => {
            if (err.code !== "ENOENT") {
              throw err;
            }
          });
      }),
    );

    if (!isApi) {
      const isAppTemplate = template.startsWith("app");

      // Change the `Get started by editing pages/index` / `app/page` to include `src`
      const indexPageFile = path.join(
        "src",
        isAppTemplate ? "app" : "pages",
        `${isAppTemplate ? "page" : "index"}.${mode === "ts" ? "tsx" : "js"}`,
      );

      await fs.writeFile(
        indexPageFile,
        (await fs.readFile(indexPageFile, "utf8")).replace(
          isAppTemplate ? "app/page" : "pages/index",
          isAppTemplate ? "src/app/page" : "src/pages/index",
        ),
      );
    }
  }

  /** Copy the version from package.json or override for tests. */
  const version = process.env.NEXT_PRIVATE_TEST_VERSION ?? pkg.version;

  // When isolated tests pack workspace packages and pass their tarball
  // paths via `NEXT_TEST_PKG_PATHS` (set by `run-tests.js`), prefer those
  // paths over `version` so siblings like `next-rspack` and
  // `eslint-config-next` install from their own tarball — not from the
  // `next` tarball, which would cause npm to extract `next`'s contents
  // into the sibling's `node_modules/` entry. Their packed workspace
  // companions are added as overrides below.
  const testPkgPaths: Map<string, string> | null = (() => {
    const env = process.env.NEXT_TEST_PKG_PATHS;
    if (!env) return null;
    try {
      return new Map<string, string>(JSON.parse(env));
    } catch {
      return null;
    }
  })();
  const resolvePkgVersion = (name: string): string =>
    testPkgPaths?.get(name) ?? version;

  /** Create a package.json for the new project and write it to disk. */
  const packageJson: any = {
    name: appName,
    version: "0.1.0",
    private: true,
    scripts: {
      dev: "next dev",
      build: "next build",
      start: "next start",
      ...(eslint && { lint: "eslint" }),
      ...(biome && { lint: "biome check", format: "biome format --write" }),
      ...(ultracite && eslint && { "lint:fix": "eslint --fix" }),
      ...(ultracite &&
        biome && { lint: "ultracite check", format: "ultracite fix" }),
    },
    /**
     * Default dependencies.
     */
    dependencies: {
      react: nextjsReactPeerVersion,
      "react-dom": nextjsReactPeerVersion,
      next: resolvePkgVersion("next"),
    },
    devDependencies: {},
  };

  if (bundler === Bundler.Rspack) {
    packageJson.dependencies["next-rspack"] = resolvePkgVersion("next-rspack");
  }

  if (reactCompiler) {
    packageJson.devDependencies["babel-plugin-react-compiler"] = "1.0.0";
  }

  /**
   * TypeScript projects will have type definitions and other devDependencies.
   */
  if (mode === "ts") {
    packageJson.devDependencies = {
      ...packageJson.devDependencies,
      // typescript-eslint still requires the TypeScript 6 compiler API.
      typescript: eslint ? "^6" : "^7",
      "@types/node": "^22",
      "@types/react": "^19",
      "@types/react-dom": "^19",
    };
  }

  /* Add Tailwind CSS dependencies. */
  if (tailwind) {
    const tailwindPlugin =
      bundler === Bundler.Turbopack
        ? "@tailwindcss/turbopack"
        : "@tailwindcss/postcss";
    // TODO: Restore "^4" once Tailwind fixes 4.3.4, whose CommonJS build
    // require()s the ESM-only magic-string 1.x. That fails on Node.js versions
    // without require(esm) support (before 20.19 and 22.12).
    packageJson.devDependencies = {
      ...packageJson.devDependencies,
      [tailwindPlugin]: "4.3.3",
      tailwindcss: "4.3.3",
    };
  }

  /* Default ESLint dependencies. */
  if (eslint) {
    packageJson.devDependencies = {
      ...packageJson.devDependencies,
      eslint: "^10",
      "eslint-config-next": resolvePkgVersion("eslint-config-next"),
    };
  }

  /* Biome dependencies. */
  if (biome) {
    packageJson.devDependencies = {
      ...packageJson.devDependencies,
      "@biomejs/biome": "2.4.2",
    };
  }

  /* Ultracite, with the plugins its core ESLint preset imports. */
  if (ultracite && eslint) {
    packageJson.devDependencies = {
      ...packageJson.devDependencies,
      ultracite: "8.4.2",
      // It also imports typescript-eslint's plugin and parser. Those come with
      // eslint-config-next, and ESLint rejects a second copy of a plugin.
      "@eslint/js": "^10.0.1",
      "eslint-config-prettier": "^10.2.0",
      "eslint-import-resolver-typescript": "^4.4.6",
      "eslint-plugin-compat": "^7.0.2",
      "eslint-plugin-github": "^6.1.2",
      "eslint-plugin-html": "^8.2.1",
      "eslint-plugin-import-x": "^4.20.4",
      "eslint-plugin-jsdoc": "^65.10.3",
      "eslint-plugin-n": "^18.6.0",
      "eslint-plugin-promise": "^7.3.0",
      "eslint-plugin-unicorn": "^81.0.2",
      "eslint-plugin-unused-imports": "^4.4.1",
      globals: "^17.15.1",
    };
  }

  /* Ultracite, with the Biome version its presets are written for. */
  if (ultracite && biome) {
    packageJson.devDependencies = {
      ...packageJson.devDependencies,
      "@biomejs/biome": "2.6.12",
      ultracite: "8.4.2",
    };
  }

  if (isApi) {
    delete packageJson.dependencies.react;
    delete packageJson.dependencies["react-dom"];
    // We cannot delete `@types/react` now since it is used in
    // route type definitions e.g. `.next/types/app/page.ts`.
    // TODO(jiwon): Implement this when we added logic to
    // auto-install `react` and `react-dom` if page.tsx was used.
    // We can achieve this during verify-typescript stage and see
    // if a type error was thrown at `distDir/types/app/page.ts`.
    delete packageJson.devDependencies["@types/react-dom"];

    // Remove linting scripts for API-only templates
    delete packageJson.scripts.lint;
    delete packageJson.scripts["lint:fix"];
    delete packageJson.scripts.format;
  }

  const devDeps = Object.keys(packageJson.devDependencies).length;
  if (!devDeps) delete packageJson.devDependencies;

  // Sort dependencies and devDependencies alphabetically
  if (packageJson.dependencies) {
    packageJson.dependencies = sorted(packageJson.dependencies);
  }

  if (packageJson.devDependencies) {
    packageJson.devDependencies = sorted(packageJson.devDependencies);
  }

  // Direct dependencies above install from their packed tarballs, but their
  // workspace companions (e.g. `@next/env` from `next`) would otherwise
  // resolve from the registry, where a freshly bumped release version may not
  // be published yet. Point them at their local tarballs too. Only override
  // companions of direct dependencies: Yarn Classic resolves every
  // `resolutions` entry, even ones nothing depends on.
  const testPkgCompanions: Record<string, string> = {
    next: "@next/env",
    "eslint-config-next": "@next/eslint-plugin-next",
  };
  const testPkgOverrides: Record<string, string> = {};
  if (testPkgPaths) {
    const isDirectDependency = (name: string) =>
      Boolean(
        packageJson.dependencies[name] || packageJson.devDependencies?.[name],
      );
    for (const [parent, companion] of Object.entries(testPkgCompanions)) {
      const tarballPath = testPkgPaths.get(companion);
      if (
        tarballPath &&
        isDirectDependency(parent) &&
        !isDirectDependency(companion)
      ) {
        testPkgOverrides[companion] = tarballPath;
      }
    }
  }
  const hasTestPkgOverrides = Object.keys(testPkgOverrides).length > 0;
  if (hasTestPkgOverrides) {
    // npm and bun read `overrides`; yarn and bun read `resolutions`.
    packageJson.overrides = sorted(testPkgOverrides);
    packageJson.resolutions = sorted(testPkgOverrides);
  }
  // pnpm v10+ reads overrides from the `pnpm-workspace.yaml` written below.
  // JSON strings are valid YAML double-quoted scalars, including Windows paths.
  const pnpmWorkspaceOverrides = hasTestPkgOverrides
    ? [
        "overrides:",
        ...Object.entries(sorted(testPkgOverrides)).map(
          ([name, tarballPath]) =>
            `  ${JSON.stringify(name)}: ${JSON.stringify(tarballPath)}`,
        ),
      ]
    : [];

  if (packageManager === "pnpm") {
    // Only create pnpm-workspace.yaml for pnpm v10+.
    // In v9, having a pnpm-workspace.yaml (even with packages: []) causes
    // ERR_PNPM_ADDING_TO_ROOT errors when running `pnpm add`.
    // In v10, the packages field can be omitted entirely.
    // If we can't determine the version, assume latest (v10+) since we already
    // know pnpm is being used at this point.
    const pnpmMajorVersion = getPnpmMajorVersion();
    if (pnpmMajorVersion === null || pnpmMajorVersion >= 11) {
      // In pnpm v11, `ignoredBuiltDependencies` (and the other build-script
      // settings) were removed in favor of a single `allowBuilds` map where
      // `false` denies a package from running build scripts. See
      // https://pnpm.io/blog/releases/11.0
      const pnpmWorkspaceYaml = [
        "allowBuilds:",
        // Sharp has prebuilt binaries for the platforms next-swc has binaries.
        // If it needs to build binaries from source, next-swc wouldn't work either.
        // See https://sharp.pixelplumbing.com/install/#:~:text=When%20using%20pnpm%2C%20add%20sharp%20to%20ignoredBuiltDependencies%20to%20silence%20warnings
        "  sharp: false",
        // Not needed for pnpm: https://github.com/unrs/unrs-resolver/issues/193#issuecomment-3295510146
        "  unrs-resolver: false",
        ...pnpmWorkspaceOverrides,
        "",
      ].join(os.EOL);
      await fs.writeFile(
        path.join(root, "pnpm-workspace.yaml"),
        pnpmWorkspaceYaml,
      );
    } else if (pnpmMajorVersion >= 10) {
      const pnpmWorkspaceYaml = [
        "ignoredBuiltDependencies:",
        // Sharp has prebuilt binaries for the platforms next-swc has binaries.
        // If it needs to build binaries from source, next-swc wouldn't work either.
        // See https://sharp.pixelplumbing.com/install/#:~:text=When%20using%20pnpm%2C%20add%20sharp%20to%20ignoredBuiltDependencies%20to%20silence%20warnings
        "  - sharp",
        // Not needed for pnpm: https://github.com/unrs/unrs-resolver/issues/193#issuecomment-3295510146
        "  - unrs-resolver",
        ...pnpmWorkspaceOverrides,
        "",
      ].join(os.EOL);
      await fs.writeFile(
        path.join(root, "pnpm-workspace.yaml"),
        pnpmWorkspaceYaml,
      );
    } else if (hasTestPkgOverrides) {
      // pnpm v9 gets no `pnpm-workspace.yaml`, so use package.json instead.
      packageJson.pnpm = { overrides: sorted(testPkgOverrides) };
    }
  }

  // Pin the package manager version via corepack so the project always uses the
  // same version the project was created with. This avoids subtle differences
  // between the pnpm/yarn/bun version on a contributor's PATH and the one used
  // to scaffold the project (e.g. a pnpm-workspace.yaml written for pnpm v10+
  // but installed with pnpm v9 on PATH).
  // See: https://nodejs.org/api/packages.html#packagemanager
  if (packageManager !== "npm") {
    const packageManagerVersion = getPackageManagerVersion(packageManager);
    if (packageManagerVersion) {
      packageJson.packageManager = `${packageManager}@${packageManagerVersion}`;
    }
  }

  if (packageManager === "bun") {
    // Equivalent to pnpm's `ignoredBuiltDependencies`, added in bun 1.3.2.
    // - https://bun.com/blog/bun-v1.3.2#faster-bun-install
    // - https://github.com/oven-sh/bun/pull/24283
    // Bun ignores `sharp` by default, but does not ignore `unrs-resolver`
    // unless configured.
    packageJson.ignoreScripts = ["sharp", "unrs-resolver"];
    // The script must be in *both* `ignoreScripts` and `trustedDependencies` to
    // suppress the warning. This could change in future versions of Bun.
    // https://vercel.slack.com/archives/C06DNAH5LSG/p1763582930218709?thread_ts=1763580178.004169&cid=C06DNAH5LSG
    packageJson.trustedDependencies = ["sharp", "unrs-resolver"];
  }

  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify(packageJson, null, 2) + os.EOL,
  );

  if (skipInstall) return;

  console.log("\nInstalling dependencies:");
  for (const dependency in packageJson.dependencies)
    console.log(`- ${cyan(dependency)}`);

  if (devDeps) {
    console.log("\nInstalling devDependencies:");
    for (const dependency in packageJson.devDependencies)
      console.log(`- ${cyan(dependency)}`);
  }

  console.log();

  await install(packageManager, isOnline);
  try {
    console.log();
    await runTypegen(packageManager);
    console.log();
  } catch (err) {
    console.error("Error running typegen:", err);
    // Best effort: do not fail app creation if typegen fails
  }

  // The templates follow the default style, so apply Ultracite's.
  if (ultracite && !isApi) {
    try {
      await runFormat(packageManager, biome ? "format" : "lint:fix");
      console.log();
    } catch (err) {
      console.error("Error applying Ultracite:", err);
      // Best effort: do not fail app creation if formatting fails
    }
  }
};

export * from "./types";
