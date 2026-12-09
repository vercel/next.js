export function getMetadataImageHandlerError(filePath: string) {
  return new Error(
    `"${filePath}" is a metadata image route because of its filename. Export a default function that returns an image. If this is a component, rename the file or move it into a private folder such as "app/_components".\nRead more: https://nextjs.org/docs/app/api-reference/file-conventions/metadata/app-icons#using-icontsx-for-a-shared-component`
  )
}

// Check the value at runtime even when the bundler finds a default export.
export function getMetadataImageHandler(
  imageModule: { default?: unknown },
  filePath: string
) {
  const handler = imageModule.default
  if (typeof handler !== 'function') {
    throw getMetadataImageHandlerError(filePath)
  }
  return handler
}
