// Read the default from the namespace so a missing export reaches this check
// instead of producing a linking error in the generated route entry.
export function getMetadataImageHandler(
  imageModule: { default?: unknown },
  filePath: string
) {
  const handler = imageModule.default
  if (typeof handler !== 'function') {
    throw new Error(
      `"${filePath}" is a metadata image route because of its filename. Export a default function that returns an image. If this is a component, rename the file or move it into a private folder such as "app/_components".`
    )
  }
  return handler
}
