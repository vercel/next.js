import { testMetadataRoutes } from './debug-build-paths-metadata-utils'

testMetadataRoutes([
  {
    name: 'a handler with generateImageMetadata in a route group',
    pattern: 'app/(group)/nested/twitter-image.tsx',
    routes: [
      expect.stringMatching(
        /^\/\(group\)\/nested\/twitter-image-[a-z0-9]+\/\[__metadata_id__\]\/route$/
      ),
    ],
  },
  {
    name: 'static metadata files',
    pattern: 'app/static/icon1.svg,app/static/sitemap.xml',
    routes: ['/static/icon1.svg/route', '/static/sitemap.xml/route'],
  },
  {
    name: 'image handlers selected by a glob and negation',
    pattern: 'app/**/opengraph-image.tsx,!app/blog/**',
    routes: ['/opengraph-image/route'],
  },
])
