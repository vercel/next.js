import path from 'path'
import { pathToFileURL } from 'url'

/**
 * Returns the specifier to `import()` a WASM bindings package with.
 *
 * Without a `directory`, this is the bare package name, so that Node.js resolves
 * an installed package from `node_modules`. With a `directory`, it's the exact
 * entry file as a file URL, as Windows can't import absolute paths.
 */
export function getWasmImportSpecifier(
  pkg: string,
  directory?: string
): string {
  return directory
    ? pathToFileURL(path.join(directory, pkg, 'wasm.js')).toString()
    : pkg
}
