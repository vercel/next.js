import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Next.js emits a function and an RSC variant for each App Router page/route.
const pages = Number(process.env.BENCHMARK_PAGES ?? 1149)
const isrPages = Number(process.env.BENCHMARK_ISR_PAGES ?? 1149)
const routes = Number(process.env.BENCHMARK_ROUTES ?? 37)
const edgeRoutes = Number(process.env.BENCHMARK_EDGE_ROUTES ?? 2377)
// Extra files traced into every function; the reference workload traces ~400.
const tracedFiles = Number(process.env.BENCHMARK_TRACED_FILES ?? 280)
for (const [name, count] of Object.entries({
  BENCHMARK_PAGES: pages,
  BENCHMARK_ISR_PAGES: isrPages,
  BENCHMARK_ROUTES: routes,
  BENCHMARK_EDGE_ROUTES: edgeRoutes,
  BENCHMARK_TRACED_FILES: tracedFiles,
})) {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`${name} must be a non-negative integer`)
  }
}

const generatedDir = fileURLToPath(
  new URL('../app/[variant]/items/generated/', import.meta.url)
)
const edgeDir = fileURLToPath(
  new URL('../pages/api/generated/', import.meta.url)
)
const isrDir = fileURLToPath(
  new URL('../pages/isr/generated/', import.meta.url)
)
const tracedDir = fileURLToPath(new URL('../traced/', import.meta.url))
await fs.rm(generatedDir, { recursive: true, force: true })
await fs.rm(edgeDir, { recursive: true, force: true })
await fs.rm(isrDir, { recursive: true, force: true })
await fs.rm(tracedDir, { recursive: true, force: true })

// Page depth below `items/` follows the reference app: ~10% one level, ~46%
// two, ~36% three and ~8% four levels deep.
function pageSegments(index) {
  const name = `page-${String(index).padStart(5, '0')}`
  const bucketName = `bucket-${String(index % 30).padStart(2, '0')}`
  const section = `section-${String(Math.floor(index / 30) % 12).padStart(2, '0')}`
  const group = `group-${String(Math.floor(index / 360) % 4).padStart(2, '0')}`
  const bucket = index % 100
  if (bucket < 10) return [name]
  if (bucket < 56) return [bucketName, name]
  if (bucket < 92) return [bucketName, section, name]
  return [bucketName, section, group, name]
}

for (let index = 0; index < pages; index++) {
  const segments = pageSegments(index)
  const pageDir = path.join(generatedDir, ...segments)
  const contentImport = `${'../'.repeat(segments.length + 1)}content`
  await fs.mkdir(pageDir, { recursive: true })
  await fs.writeFile(
    path.join(pageDir, 'page.jsx'),
    `import ItemPage from '${contentImport}';\nexport default function Page({ params }) { return <ItemPage params={params} title="${segments.at(-1)}" />; }\n`
  )
}

for (let index = 0; index < routes; index++) {
  const routeDir = path.join(
    generatedDir,
    `api-${String(index).padStart(5, '0')}`
  )
  await fs.mkdir(routeDir, { recursive: true })
  await fs.writeFile(
    path.join(routeDir, 'route.js'),
    `export function GET(request) { return Response.json({ route: ${index}, url: request.url }); }\n`
  )
}

// App Router rejects `runtime` with cacheComponents, so edge functions are
// Pages Router API routes.
await fs.mkdir(edgeDir, { recursive: true })
for (let index = 0; index < edgeRoutes; index++) {
  await fs.writeFile(
    path.join(edgeDir, `edge-${String(index).padStart(5, '0')}.js`),
    `export const config = { runtime: 'edge' };\nexport default function handler(request) { return Response.json({ edge: ${index}, url: request.url }); }\n`
  )
}

// Pages Router ISR emits real file-backed HTML/data fallbacks without the
// postponed state intentionally used by the existing App Router workload.
if (isrPages > 0) {
  await fs.mkdir(isrDir, { recursive: true })
  await fs.writeFile(
    path.join(isrDir, '[id].jsx'),
    `export async function getStaticPaths() {
  return {
    paths: Array.from({ length: ${isrPages} }, (_, index) => ({ params: { id: 'page-' + String(index).padStart(5, '0') } })),
    fallback: 'blocking',
  };
}
export async function getStaticProps({ params }) {
  return { props: { id: params.id }, revalidate: 60 };
}
export default function ISRPage({ id }) {
  return <main><h1>ISR {id}</h1><p>File-backed fallback without postponed state.</p></main>;
}
`
  )
}

for (let index = 0; index < tracedFiles; index++) {
  const dir = path.join(tracedDir, `pkg-${String(index % 20).padStart(2, '0')}`)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    path.join(dir, `module-${String(index).padStart(4, '0')}.js`),
    `module.exports = ${JSON.stringify('x'.repeat(2000 + (index % 7) * 500))};\n`
  )
}

console.log(
  `Generated ${pages} PPR pages, ${isrPages} ISR pages, ${routes} route handlers, ${edgeRoutes} edge route handlers and ${tracedFiles} traced files`
)
