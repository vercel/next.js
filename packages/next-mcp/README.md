# `@next/mcp`

> **Experimental.** The API may change between canary releases.

Turn an ordinary App Router `route.ts` into a secure, stateless [MCP](https://modelcontextprotocol.io) server that Claude Code, ChatGPT, and other MCP clients can connect to.

- **Routing** is a normal `route.ts`. No special file names, no compiler changes.
- **Protocol and transport** come from the reference SDK, [`@modelcontextprotocol/server`](https://www.npmjs.com/package/@modelcontextprotocol/server).
- **Auth is required.** There is no default; public servers say so with `none()`.
- **Tools are explicit.** Import them, or collect a directory with `import.meta.glob` (Turbopack).
- **Tool files are source-compatible with [eve](https://eve.dev)** `agent/tools/*.ts` for tools that only use the core context.

## Quick start

```ts filename="app/mcp/tools/roll_dice.ts"
import { defineTool } from '@next/mcp/tools'
import { z } from 'zod'

export default defineTool({
  description: 'Roll an N-sided die.',
  inputSchema: z.object({ sides: z.number().int().min(2).max(1000) }),
  outputSchema: z.object({ value: z.number().int() }),
  execute: ({ sides }) => ({ value: 1 + Math.floor(Math.random() * sides) }),
})
```

```ts filename="app/mcp/route.ts"
import { mcpRoute } from '@next/mcp'
import { localDev } from '@next/mcp/auth'
import roll_dice from './tools/roll_dice'

export const { GET, POST, DELETE } = mcpRoute({
  name: 'dice',
  version: '0.1.0',
  auth: localDev(),
  tools: { roll_dice },
})
```

Start the dev server with `npx next dev --hostname 127.0.0.1` to listen only on loopback. In another terminal, register the route with Claude Code.

```bash
claude mcp add --transport http dice http://127.0.0.1:3000/mcp
```

`localDev()` checks the request hostname and, when present, the browser origin. Those checks cannot verify the caller's network address. If you share the route over a network or reverse proxy, replace `localDev()` with an [authenticator that verifies credentials](#authentication).

In production, `localDev()` skips. With this as the only auth strategy, the route answers 401. To serve the public on purpose, write `auth: none()`.

Schemas can be Zod 4.2+, any [Standard Schema](https://standardschema.dev) that can produce JSON Schema, or a plain JSON Schema object.

## Collecting a directory of tools

With Turbopack (the default bundler), collect every file in a directory. Each file's default export is a tool named after its file:

```ts filename="app/mcp/route.ts"
import { mcpRoute, toolsFromGlob } from '@next/mcp'
import { localDev } from '@next/mcp/auth'

export const { GET, POST, DELETE } = mcpRoute({
  name: 'assistant',
  version: '1.0.0',
  auth: localDev(),
  tools: toolsFromGlob(import.meta.glob('./tools/*.ts', { eager: true })),
})
```

`./tools/get_weather.ts` becomes the tool `get_weather`. Two files with the same name in different directories are an error. Names inherited from `Object.prototype`, such as `__proto__`, `constructor`, and `toString`, are rejected when the route loads because the current MCP SDK reserves them. With webpack, import tools explicitly.

## Authentication

`auth` takes one `AuthFn` or an ordered list. The first function that returns an identity wins; returning `null` skips to the next one; if all skip, the route answers 401.

```ts
type AuthFn = (
  request: Request
) =>
  | SessionAuthContext
  | null
  | undefined
  | Promise<SessionAuthContext | null | undefined>

interface SessionAuthContext {
  readonly principalId: string
  readonly principalType: string // "user", "service", ...
  readonly authenticator: string // "authjs", "jwt", ...
  readonly issuer?: string
  readonly subject?: string
  readonly attributes: Readonly<Record<string, string | readonly string[]>>
}
```

| Export                                   | Behavior                                                                                                 |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `localDev()`                             | Accepts requests addressed to loopback under `next dev`. Skips in every production build.                |
| `none()`                                 | Accepts everyone anonymously (`current: null`). Logs a warning when the route loads.                     |
| `extractBearerToken(header)`             | Parses `Authorization: Bearer <token>`. Throws a 401 on empty, malformed, or repeated headers.           |
| `UnauthenticatedError`, `ForbiddenError` | Throw from an `AuthFn` to answer 401 / 403. Pass `{ error: "invalid_token" }` for an RFC 6750 challenge. |

A custom `AuthFn` can verify JWTs from an identity provider:

```ts filename="lib/mcp-jwt.ts"
import { createRemoteJWKSet, jwtVerify } from 'jose'
import {
  extractBearerToken,
  UnauthenticatedError,
  type AuthFn,
} from '@next/mcp/auth'

const ISSUER = 'https://auth.example.com'
const JWKS = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks.json`))

export function idpJwt(audience: string): AuthFn {
  return async (request) => {
    const header = request.headers.get('authorization')
    if (!header) return null // no credential: let the next strategy try
    const token = extractBearerToken(header) // throws on malformed headers
    try {
      const { payload } = await jwtVerify(token, JWKS, {
        issuer: ISSUER,
        audience,
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'sub'],
      })
      return {
        principalId: payload.sub!,
        principalType: 'user',
        authenticator: 'jwt',
        issuer: ISSUER,
        subject: payload.sub,
        attributes: {},
      }
    } catch {
      throw new UnauthenticatedError({ error: 'invalid_token' })
    }
  }
}
```

## Tools

`defineTool` has the same shape as eve's. Fields that only make sense for agents (`label`, `endsTurn`, `deferred`, `availableInSubagents`, `toModelOutput`) are accepted and ignored, so eve tool files load unchanged apart from the import.

| Field                 | Notes                                                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `description`         | Required.                                                                                                                               |
| `inputSchema`         | Required. Must describe an object; use `z.object({})` for no input.                                                                     |
| `outputSchema`        | Optional. When set, results carry `structuredContent`.                                                                                  |
| `execute(input, ctx)` | Sync, async, or an async generator (only the final yielded value is returned; the generator's `return` value is ignored).               |
| `approval`            | Optional policy. A denial returns `denied`; a policy that needs a person returns `approval_required`. Either way the tool does not run. |

The context is a strict subset of eve's `ToolContext`:

```ts
interface ToolContext {
  readonly abortSignal: AbortSignal // aborted when the client cancels or the request ends
  readonly callId: string // JSON-RPC request id, stringified
  readonly toolName: string
  readonly session: {
    readonly auth: { readonly current: SessionAuthContext | null } // null only under none()
  }
}
```

The caller's raw credential is never in `ctx`: tools must not forward the caller's token to other services.

Tools run inside the route's request context, so `after()`, `revalidatePath()`, and `revalidateTag()` work. **Do not call `cookies()` in a tool**: it reads whatever browser session accompanies the request, which can be a different identity than the authenticated caller. Use `ctx.session.auth.current`. The `@next/next/no-cookies-in-mcp-tools` ESLint rule enforces this.

### Cold start

The route loads every tool module when it starts, because `tools/list` needs each tool's description and schema. So whatever a tool file does at the top level runs on every cold start, for every tool. Keep only what `tools/list` needs at the top level, and load the rest inside `execute()`:

```ts
export default defineTool({
  description: 'Create a calendar event.',
  inputSchema: z.object({ title: z.string() }),
  async execute({ title }, ctx) {
    const { db } = await import('@/lib/db') // loaded when the tool is called
    return db.event.create({
      data: { title, owner: ctx.session.auth.current!.principalId },
    })
  },
})
```

Construct clients in a shared module (`lib/s3.ts` exporting `new S3Client({})`) rather than at the top of a tool file, and avoid top-level `await`. The `@next/next/defer-mcp-tool-imports` and `@next/next/no-top-level-await-in-mcp` ESLint rules warn about both.

### Errors

Unexpected execution and schema-validator errors are sanitized. Output that does not match its declared schema is also an internal error. Clients get a stable code and an `errorId` that matches the server log; validation details stay on the server:

```json
{
  "content": [
    {
      "type": "text",
      "text": "The server could not complete this tool call. (errorId: 01JC9X3Q8T)"
    }
  ],
  "isError": true,
  "structuredContent": {
    "error": {
      "code": "internal",
      "errorId": "01JC9X3Q8T",
      "message": "The server could not complete this tool call.",
      "retryable": false
    }
  }
}
```

| Code                | When                                                            |
| ------------------- | --------------------------------------------------------------- |
| `invalid_input`     | Arguments failed the input schema.                              |
| `denied`            | An approval policy denied the call.                             |
| `approval_required` | The policy needs a person; MCP cannot ask.                      |
| `internal`          | The tool or a validator threw, or the output failed its schema. |

## Skills

Serve a folder of [Agent Skills](https://agentskills.io) next to your tools, using the MCP Skills extension ([SEP-2640](https://modelcontextprotocol.io/seps/2640-skills-extension)):

```
skills/
  roll-dice/
    SKILL.md              # frontmatter `name: roll-dice` must match the folder
    references/ODDS.md
    scripts/roll.py
    assets/d20.png
```

```ts filename="app/mcp/route.ts"
import path from 'node:path'
import { mcpRoute } from '@next/mcp'
import { localDev } from '@next/mcp/auth'
import { skillsFromDirectory } from '@next/mcp/skills'

export const { GET, POST, DELETE } = mcpRoute({
  name: 'dice',
  version: '0.1.0',
  auth: localDev(),
  tools: { roll_dice },
  skills: skillsFromDirectory(path.join(process.cwd(), 'skills')),
})
```

Supported regular files in a skill, text or binary, are resources at `skill://<skill>/<file>`. The SDK skips dot-prefixed files and directories within the skills root. Clients find skills with `skills/list` and `skills/get`, read files with `resources/read` (binary files come back base64-encoded), and browse folders with `resources/directory/read`. Each listing carries a SHA-256 digest and size for each included file, so clients can verify what they read. Skills sit behind the route's `auth`, like tools.

- **Pass an absolute path for stable runtime resolution.** Relative paths are rejected. Keep a static expression such as `path.join(process.cwd(), 'skills')` in the route so Next.js output file tracing can discover the directory. An absolute path alone does not guarantee deployment inclusion; verify that the deployed output contains the files.
- **No skill files are read until a client asks for skills.** A cold start that only lists or calls tools does not scan or hash the skill files. In production the catalog is then kept for the life of the process; under `next dev` it is rebuilt on every skills request, so edits show up immediately.
- **Skills over the spec's limits are skipped:** more than 512 files, or more than 16 MiB in total. Each skipped skill is logged once with the reason.
- Invalid skills, such as one whose `name` does not match its folder, are skipped with a warning.

If tracing does not include the skills directory, add an explicit include:

```ts filename="next.config.ts"
export default {
  outputFileTracingIncludes: {
    '/mcp': ['./skills/**/*'],
  },
}
```

The keys are route paths (here, `/mcp` for `app/mcp/route.ts`), not source file paths. Include patterns are relative to the Next.js project root, not the route's directory. Adjust both for your route and skills location.

### `skillsFromDirectory(root, options)`

| Option        | Type     | Default | Behavior                                                                                    |
| ------------- | -------- | ------- | ------------------------------------------------------------------------------------------- |
| `prefix`      | `string` | none    | Slash-separated namespace for skill URIs; does not change the file layout.                  |
| `maxFileSize` | `number` | unset   | Positive, finite size in bytes. Skips a whole skill if any included file exceeds this size. |

`prefix` removes empty and `.` components: `'my team/support/'` normalizes to `'my team/support'`. The SDK percent-encodes URI components, returning `skill://my%20team/support/roll-dice/SKILL.md` for the example skill. Files still live at `<root>/roll-dice/...`, without prefix directories. When provided, a prefix with a `..` component, an empty normalized value, a nonstring value, or malformed Unicode is rejected when `skillsFromDirectory` is called, before any skills request.

`maxFileSize` filters served skills **after the SDK reads and hashes the catalog**; it is not an I/O or memory cap. Skills skipped by this filter are logged once with the reason. A `resources/read` response carries the whole file. Size it for the response limits of your deployment platform, leaving room for protocol overhead: binary base64 encoding adds roughly 33%, and JSON escaping can add overhead for text. Streaming does not guarantee that a host accepts the response size. Check the limits of your deployment host and test representative responses; small-file deployment demos do not establish larger response limits.

`skillsFromDirectory` returns an opaque `McpSkills` handle for `mcpRoute`'s `skills` option. Use the helper rather than constructing an object yourself. It lives in its own entry point, `@next/mcp/skills`, so routes without skills never load it.

## Request pipeline

Every request passes these checks in order; the first failure answers.

1. **Host** must be the canonical host or one of `allowedHosts`.
2. **Origin**, when present, must exactly match an allowed origin (default: the canonical origin; loopback is added under `next dev`). `null` and unparseable values are rejected. Non-browser clients send no `Origin` and pass.
3. **Auth** walks the `auth` list.
4. A fresh MCP server is built for the caller and the SDK dispatches the request. POST bodies over `maxRequestBodySize` (default 1 MiB) are rejected with 413.

The route reads the request first, so it is always dynamic and never prerendered.

## Canonical URL

The public URL is resolved when the module loads, never from request headers:

1. The `url` option.
2. Under `next dev`, `http://localhost:$PORT`.
3. On Vercel, the preview branch URL for previews and `VERCEL_PROJECT_PRODUCTION_URL` for production. Vercel's own deployment URL hostnames are also accepted.
4. Otherwise, loading the route throws, which fails `next build`. Pass `url` when self-hosting.

## `mcpRoute` options

| Option               | Type                       | Default          |
| -------------------- | -------------------------- | ---------------- |
| `name`               | `string`                   | required         |
| `version`            | `string`                   | required         |
| `auth`               | `AuthFn \| AuthFn[]`       | required         |
| `tools`              | `Record<string, Tool>`     | required         |
| `instructions`       | `string`                   | none             |
| `url`                | `string`                   | resolved         |
| `allowedOrigins`     | `string[]`                 | canonical origin |
| `allowedHosts`       | `string[]`                 | canonical host   |
| `maxRequestBodySize` | `number`                   | `1_048_576`      |
| `skills`             | `skillsFromDirectory(...)` | none             |

Invalid options, invalid tool names, values that are not `defineTool` results, and schemas that cannot produce JSON Schema all throw when the module loads.

## Not in this version

- OAuth protected-resource metadata (RFC 9728) and shared OIDC strategies.
- Per-tool authorization and `tools/list` filtering.
- Stateful sessions, subscriptions, prompts, and resources other than skills.

## Maintaining the eve adaptation

The files in `src/vendor/eve/` are adapted from vercel/eve. Each file header pins the upstream commit, names its source files, and describes intentional differences. The upstream license is shipped at `vendor-licenses/eve-LICENSE`.

When updating these files:

1. Compare each pinned upstream source with the proposed upstream revision. Do not overwrite the adaptation wholesale.
2. Preserve the shared tool brand and compatible public names and shapes. Keep Next.js-specific development detection, the reduced tool context, and MCP approval behavior explicit.
3. Update the commit pins and lists of intentional differences, and verify that `NOTICE` and the bundled license still match the adapted sources.
4. Build and type-check `@next/mcp`, then run the `next-mcp-core` e2e suite in development and production. Include coverage for any changed auth, approval, or schema behavior.

## License

MIT. Includes code adapted from [eve](https://github.com/vercel/eve) under the Apache License 2.0; see `NOTICE`.
