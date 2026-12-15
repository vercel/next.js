import { testMetadataRoutes } from './debug-build-paths-metadata-utils'

testMetadataRoutes([
  {
    name: 'an image handler in a dynamic segment',
    pattern: 'app/blog/[slug]/opengraph-image.tsx',
    routes: ['/blog/[slug]/opengraph-image/route'],
  },
  {
    name: 'global metadata handlers',
    pattern: 'app/robots.ts,app/manifest.ts',
    routes: ['/manifest.webmanifest/route', '/robots.txt/route'],
  },
  {
    name: 'a handler with generateSitemaps',
    pattern: 'app/sitemap.ts',
    routes: ['/sitemap/[__metadata_id__]/route'],
  },
])
