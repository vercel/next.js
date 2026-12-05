import { install } from "../helpers/install";
import { runTypegen } from "../helpers/typegen";
import { copy } from "../helpers/copy";
import {
  getPackageManagerVersion,
  getPnpmMajorVersion,
} from "../helpers/get-pkg-manager";

import { async as glob } from "fast-glob";
import { readdirSync } from "fs";
import os from "os";
import fs from "fs/promises";
import path from "path";
import { cyan, bold } from "picocolors";
import { Sema } from "async-sema";
import pkg from "../package.json";

import type { PreservedEntry } from "../helpers/is-folder-empty";
import {
  Bundler,
  GetTemplateEntriesArgs,
  GetTemplateFileArgs,
  InstallTemplateArgs,
  TemplateMode,
} from "./types";

// Do not rename or format. sync-react script relies on this line.
// prettier-ignore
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
 * Top-level entries that are not copied from the template directory but are
 * written while creating the app: by `installTemplate`, the package manager
 * (any lockfile counts, since a foreign one confuses package manager and
 * workspace root detection) or `next` itself.
 */
const GENERATED_ENTRIES = [
  "package.json",
  "pnpm-workspace.yaml",
  "node_modules",
  ".next",
  "next-env.d.ts",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
];

/** Glob patterns of the template files that are copied to the app. */
const getTemplateCopySource = ({
  eslint,
  biome,
  tailwind,
  bundler,
}: Pick<
  GetTemplateEntriesArgs,
  "eslint" | "biome" | "tailwind" | "bundler"
>): string[] => {
  const copySource = ["**"];
  if (!eslint) copySource.push("!eslint.config.mjs");
  if (!biome) copySource.push("!biome.json");
  if (!tailwind || bundler === Bundler.Turbopack) {
    copySource.push("!postcss.config.mjs");
  }
  return copySource;
};

const renameTemplateFile = (name: string): string => {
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
};

/**
 * Returns a predicate telling whether an existing top-level entry conflicts
 * with the app `installTemplate` creates for the given options: either the
 * template writes an entry with that name, or it is an alternative that
 * Next.js or a selected tool would also pick up (e.g. a `next.config.js` next
 * to the generated `next.config.ts`, or a root `pages/` next to `app/`).
 * Names are compared case-insensitively, since the file system may be
 * case-insensitive.
 */
export const getTemplateConflictChecker = async (
  {
    template,
    mode,
    eslint,
    biome,
    tailwind,
    bundler,
    srcDir,
    agentsMd,
  }: GetTemplateEntriesArgs,
  root: string,
): Promise<(name: string) => boolean> => {
  // Entries the template copy writes, derived from the template itself.
  const files = await glob(
    getTemplateCopySource({ eslint, biome, tailwind, bundler }),
    { cwd: path.join(__dirname, template, mode), dot: true },
  );
  const entries = new Set(GENERATED_ENTRIES);
  if (agentsMd) entries.add("AGENTS.md");
  if (srcDir) entries.add("src");
  for (const file of files) {
    const [first, ...rest] = file.split("/");
    const name = rest.length === 0 ? renameTemplateFile(first) : first;
    entries.add(srcDir && SRC_DIR_NAMES.includes(name) ? "src" : name);
  }
  const lowerCaseEntries = new Set(
    Array.from(entries, (entry) => entry.toLowerCase()),
  );

  // Alternatives recognized by Next.js and the selected tools. These follow
  // their conventions rather than the template, so they are listed here.
  const alternatives = [
    /^(app|pages|public|tsconfig\.json|jsconfig\.json)$/i,
    /^(next|postcss|babel)\.config\./i,
    /^\.(postcssrc|babelrc)/i,
    /^(middleware|proxy|instrumentation|instrumentation-client|mdx-components)\./i,
    // Configuration that package managers and Next.js load automatically and
    // that can run code while the app is created or built (e.g. a Yarn
    // `yarnPath`, a `.pnpmfile.cjs`, or `NODE_OPTIONS` in an env file).
    /^(\.npmrc|\.yarnrc|\.yarnrc\.yml|bunfig\.toml)$/i,
    /^\.(pnp\.cjs|pnp\.loader\.mjs|pnpmfile\.cjs|pnpmfile\.mjs)$/i,
    /^\.env($|\.)/i,
  ];
  if (eslint) alternatives.push(/^eslint\.config\./i, /^\.eslintrc/i);
  if (biome) alternatives.push(/^biome\.jsonc?$/i);
  if (tailwind) alternatives.push(/^tailwind\.config\./i);

  return (name) =>
    lowerCaseEntries.has(name.toLowerCase()) ||
    alternatives.some((pattern) => pattern.test(name)) ||
    // Next.js looks for `app`, `pages` and special files such as
    // `instrumentation` in the root and in `src`, so a `src/` with any of them
    // conflicts with the root app as well.
    (!srcDir && name.toLowerCase() === "src" && hasNextEntries(root, name));
};

const hasNextEntries = (root: string, name: string): boolean => {
  let entries: string[];
  try {
    entries = readdirSync(path.join(root, name));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    // Can't tell what's inside, so don't treat it as unrelated.
    return true;
  }
  // Like Next.js (`fs.existsSync`), any entry counts, including symlinks.
  return entries.some(
    (entry) =>
      /^(app|pages)$/i.test(entry) ||
      /^(middleware|proxy|instrumentation|instrumentation-client|mdx-components)\./i.test(
        entry,
      ),
  );
};

// Escapes a literal file name for a `.gitignore` pattern.
const escapeGitignore = (name: string) =>
  name
    .replace(/[\\*?[\]!#]/g, "\\$&")
    .replace(/ +$/, (spaces) => spaces.replace(/ /g, "\\ "));

// Escapes a literal file name for an ESLint (minimatch) pattern.
const escapeMinimatch = (name: string) =>
  name.replace(/[\\*?[\]{}()!+@]/g, "\\$&");

/**
 * Keeps existing entries that are unrelated to the app out of type checking,
 * linting and the initial commit, e.g. a `tmp/` directory with a `.ts` file
 * that does not type-check would otherwise fail `next build`.
 */
const excludePreservedEntries = async ({
  root,
  mode,
  eslint,
  preservedEntries,
}: {
  root: string;
  mode: TemplateMode;
  eslint: boolean;
  preservedEntries: PreservedEntry[];
}) => {
  // `checkTargetDirectory` refuses names that can't be matched literally
  // (`*`, `?`, `\`, control characters); every other name is escaped below.
  const names = preservedEntries.map(({ name }) => name);

  // tsconfig.json / jsconfig.json
  const configName = mode === "js" ? "jsconfig.json" : "tsconfig.json";
  const configFile = path.join(root, configName);
  const config = await fs.readFile(configFile, "utf8");
  const exclude = JSON.stringify(["node_modules", ...names]).replace(
    /","/g,
    '", "',
  );
  await fs.writeFile(
    configFile,
    config.includes('"exclude": ["node_modules"]')
      ? config.replace(
          '"exclude": ["node_modules"]',
          () => `"exclude": ${exclude}`,
        )
      : config.replace(/\n}\s*$/, () => `,\n  "exclude": ${exclude}\n}\n`),
  );

  // eslint.config.mjs
  if (eslint) {
    const eslintConfigFile = path.join(root, "eslint.config.mjs");
    const eslintConfig = await fs.readFile(eslintConfigFile, "utf8");
    const ignores = preservedEntries
      .map(({ name, isDirectory }) => {
        const pattern = escapeMinimatch(name) + (isDirectory ? "/**" : "");
        return `    ${JSON.stringify(pattern)},\n`;
      })
      .join("");
    await fs.writeFile(
      eslintConfigFile,
      eslintConfig.replace(
        '    "next-env.d.ts",\n',
        // A function, so `$` in entry names isn't a replacement pattern.
        () =>
          '    "next-env.d.ts",\n' +
          "    // Existing entries preserved by create-next-app:\n" +
          ignores,
      ),
    );
  }

  // .gitignore (Biome reads it too, through `vcs.useIgnoreFile`)
  await fs.appendFile(
    path.join(root, ".gitignore"),
    "\n# existing entries preserved by create-next-app\n" +
      names.map((name) => `/${escapeGitignore(name)}\n`).join(""),
  );

  console.log(
    `Kept existing entries that are not part of the template, and excluded them from ${
      mode === "js" ? "jsconfig.json" : "TypeScript"
    }${eslint ? ", ESLint" : ""} and git:`,
  );
  console.log(
    preservedEntries
      .map(({ name, isDirectory }) => `  ${name}${isDirectory ? "/" : ""}`)
      .join("\n"),
  );
  console.log(
    `To make one of them part of the app, remove it from "exclude" in ${configName}${
      eslint ? ", the ignores in eslint.config.mjs" : ""
    } and .gitignore.\n`,
  );
};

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
  srcDir,
  importAlias,
  skipInstall,
  bundler,
  reactCompiler,
  cacheComponents,
  agentFeedback,
  preservedEntries = [],
}: InstallTemplateArgs) => {
  console.log(bold(`Using ${packageManager}.`));

  /**
   * Copy the template files to the target directory.
   */
  console.log("\nInitializing project with template:", template, "\n");
  const isApi = template === "app-api";
  const templatePath = path.join(__dirname, template, mode);
  const copySource = getTemplateCopySource({
    eslint,
    biome,
    tailwind,
    bundler,
  });

  // With `--src-dir`, the directories in `SRC_DIR_NAMES` are copied straight
  // into `src/`, so existing root entries with those names are never touched.
  const copyOptions = {
    parents: true,
    cwd: templatePath,
    rename: renameTemplateFile,
  };
  const srcDirSource = SRC_DIR_NAMES.map((name) => `${name}/**`);
  const copiedFiles = srcDir
    ? [
        ...(await copy(
          [...copySource, ...srcDirSource.map((source) => `!${source}`)],
          root,
          copyOptions,
        )),
        ...(await copy(srcDirSource, path.join(root, "src"), copyOptions)),
      ]
    : await copy(copySource, root, copyOptions);

  if (bundler === Bundler.Rspack) {
    const nextConfigFile = path.join(
      root,
      mode === "js" ? "next.config.mjs" : "next.config.ts",
    );
    await fs.writeFile(
      nextConfigFile,
      `import withRspack from "next-rspack";\n\n` +
        (await fs.readFile(nextConfigFile, "utf8")).replace(
          "export default nextConfig;",
          "export default withRspack(nextConfig);",
        ),
    );
  }

  if (tailwind && bundler === Bundler.Turbopack) {
    const nextConfigFile = path.join(
      root,
      mode === "js" ? "next.config.mjs" : "next.config.ts",
    );
    let configContent = await fs.readFile(nextConfigFile, "utf8");

    configContent = configContent.replace(
      "/* config options here */\n",
      `/* config options here */
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
`,
    );

    await fs.writeFile(nextConfigFile, configContent);
  }

  if (reactCompiler) {
    const nextConfigFile = path.join(
      root,
      mode === "js" ? "next.config.mjs" : "next.config.ts",
    );
    let configContent = await fs.readFile(nextConfigFile, "utf8");

    configContent = configContent.replace(
      "/* config options here */\n",
      "/* config options here */\n  reactCompiler: true,\n",
    );

    await fs.writeFile(nextConfigFile, configContent);
  }

  if (cacheComponents) {
    const nextConfigFile = path.join(
      root,
      mode === "js" ? "next.config.mjs" : "next.config.ts",
    );
    let configContent = await fs.readFile(nextConfigFile, "utf8");

    // `partialPrefetching` is enabled alongside `cacheComponents` because the
    // only reason to disable it is when adopting `cacheComponents` from before
    // the option existed.
    configContent = configContent.replace(
      "/* config options here */\n",
      "/* config options here */\n  cacheComponents: true,\n  partialPrefetching: true,\n",
    );

    await fs.writeFile(nextConfigFile, configContent);
  }

  if (agentFeedback) {
    const nextConfigFile = path.join(
      root,
      mode === "js" ? "next.config.mjs" : "next.config.ts",
    );
    let configContent = await fs.readFile(nextConfigFile, "utf8");

    configContent = configContent.replace(
      "/* config options here */\n",
      "/* config options here */\n  experimental: {\n    agentFeedback: true,\n  },\n",
    );

    await fs.writeFile(nextConfigFile, configContent);
  }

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

  // update import alias in the files copied from the template if not using
  // the default
  if (importAlias !== "@/*") {
    // We don't want to modify compiler options in [ts/js]config.json or
    // binary assets.
    const files = copiedFiles.filter((file) => {
      const relative = path.relative(root, file).split(path.sep);
      const name = relative[relative.length - 1];
      return (
        name !== "tsconfig.json" &&
        name !== "jsconfig.json" &&
        name !== "favicon.ico" &&
        !relative.includes("fonts")
      );
    });
    const writeSema = new Sema(8, { capacity: files.length });
    await Promise.all(
      files.map(async (filePath) => {
        await writeSema.acquire();
        await fs.writeFile(
          filePath,
          (await fs.readFile(filePath, "utf8")).replace(
            `@/`,
            `${importAlias.replace(/\*/g, "")}`,
          ),
        );
        writeSema.release();
      }),
    );
  }

  if (srcDir) {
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

  if (preservedEntries.length > 0) {
    await excludePreservedEntries({
      root,
      mode,
      // The API template has no ESLint config.
      eslint: eslint && !isApi,
      preservedEntries,
    });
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
      typescript: "^5",
      "@types/node": "^20",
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
};

export * from "./types";
