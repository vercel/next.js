export const WARNING_MESSAGE = `ERROR: This build is using Turbopack, with a \`webpack\` config and no \`turbopack\` config.`

export const MIGRATION_GUIDE_URL =
  'https://nextjs.org/docs/app/guides/migrating/turbopack'

export const page = {
  'app/layout.js': `
export default function RootLayout({ children }) {
  return <html><body>{children}</body></html>
}
`,
  'app/page.js': `
export default function Page() {
  return <p>hello world</p>
}
`,
}
