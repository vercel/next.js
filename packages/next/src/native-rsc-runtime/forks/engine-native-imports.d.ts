// `#engine-native-imports`: the engine's native imports, for core/native-imports.ts. Its
// own fork set, apart from `#engine-config`, so that only the native-imports bundle
// loads the engine's addon. This is the view of the forks
// (`engine-native-imports.<engine>.ts`) that core/native-imports.ts is typed against; the
// precompile resolves the alias to one fork per bundle type, and fails to link if that
// fork lacks an export core/native-imports.ts imports.

// Calls function `id` of the native library at `library` (an absolute path)
// synchronously with the encoded arguments, and returns the encoded result. A function
// that fails throws.
export function callNativeSync(
  library: string,
  id: number,
  args: Uint8Array
): Uint8Array

// Calls async function `id` of the native library at `library` (an absolute path) with
// the encoded arguments, and resolves to the encoded result. The function runs off the
// JS thread. A function that fails, or a call that can't start, rejects.
export function callNativeAsync(
  library: string,
  id: number,
  args: Uint8Array
): Promise<Uint8Array>
