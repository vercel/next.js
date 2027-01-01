/**
 * MCP tool for how the dev server last rendered the paths it has served.
 *
 * `next build` prints this for every route in its route table. The dev server
 * knows it for the paths that were requested: a path's entry is from its most
 * recent render that could be classified.
 */
import type { McpServer } from 'next/dist/compiled/@modelcontextprotocol/sdk/server/mcp'
import { mcpTelemetryTracker } from '../mcp-telemetry-tracker'
import { getCookieReads, getRouteRenderings } from './route-rendering-state'

export function registerGetRouteInfoTool(server: McpServer) {
  server.registerTool(
    'get_route_info',
    {
      description:
        'Get how the dev server last rendered each path it has served, in the terms of the `next build` route table. With Cache Components: "static" (the whole page is prerendered), "partial-prerender" (a static shell with content that streams in at request time) or "dynamic" (no static shell, on a page that allows it with `instant = false`). Without Cache Components: "static" or "dynamic" (the page read request data, fetched without caching, opted out with route segment config, or has a dynamic segment without `generateStaticParams`). `cookiesReadAt` is when its route last called `cookies()`: what it renders can depend on who asks. Request a path first: a path that was never requested, or whose render could not be classified, has no entry.',
      inputSchema: {},
    },
    async () => {
      mcpTelemetryTracker.recordToolCall('mcp/get_route_info')

      const routes = [...getRouteRenderings().values()].map((entry) => {
        const read = getCookieReads().get(entry.route ?? '')
        return {
          pathname: entry.pathname,
          route: entry.route,
          rendering: entry.rendering,
          timestamp: new Date(entry.timestamp).toISOString(),
          ...(read && { cookiesReadAt: new Date(read).toISOString() }),
        }
      })

      return {
        content: [{ type: 'text', text: JSON.stringify({ routes }, null, 2) }],
      }
    }
  )
}
