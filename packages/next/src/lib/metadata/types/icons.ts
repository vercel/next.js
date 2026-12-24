import type { MetadataImageModule } from '../../../build/webpack/loaders/metadata/types'

export type StaticMetadata = {
  icon: MetadataImageModule[] | undefined
  apple: MetadataImageModule[] | undefined
  openGraphImage: (MetadataImageModule | string)[] | undefined
  twitter: (MetadataImageModule | string)[] | undefined
  openGraphVideo: (MetadataImageModule | string)[] | undefined
  manifest: string | undefined
} | null
