import type { MetadataRoute } from 'next'

const cfg = { revalidate: 60 }

export const { revalidate } = cfg

export default function sitemap(): MetadataRoute.Sitemap {
  return [{ url: 'https://example.com' }]
}
