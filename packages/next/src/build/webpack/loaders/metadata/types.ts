// TODO-APP: check if this can be narrowed.
export type ModuleGetter = () => any

export type ModuleTuple = [getModule: ModuleGetter, filePath: string]

// Contain the collecting image module paths
export type CollectingMetadata = {
  icon: string[]
  apple: string[]
  twitter: string[]
  openGraphImage: string[]
  openGraphVideo: string[]
  manifest?: string
}

// Contain the collecting evaluated image module
export type CollectedMetadata = {
  icon: ModuleGetter[]
  apple: ModuleGetter[]
  twitter: ModuleGetter[] | null
  openGraphImage: ModuleGetter[] | null
  openGraphVideo: ModuleGetter[] | null
  manifest?: string
}

export type MetadataImageModule = {
  url: string
  type?: string
  alt?: string
} & (
  | { sizes?: string }
  | {
      width?: number
      height?: number
    }
)

export type PossibleImageFileNameConvention =
  | 'icon'
  | 'apple'
  | 'favicon'
  | 'twitter'
  | 'openGraphImage'

export type PossibleVideoFileNameConvention = 'openGraphVideo'

export type PossibleStaticMetadataFileNameConvention =
  | PossibleImageFileNameConvention
  | PossibleVideoFileNameConvention
  | 'manifest'
