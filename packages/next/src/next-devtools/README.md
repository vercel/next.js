# Dev Overlay

## Project Structure

- `next-devtools/dev-overlay/` - The UI that Next.js developers can interact with in development.
- `next-devtools/server/` - Code that runs in the Next.js development server.
- `next-devtools/shared/` - Anything that doesn't fit in
- `next-devtools/userspace/` - Code that runs in the user's application.

Modules in `dev-overlay/` are isolated from the rest of the source. Any stateful module will not share state with e.g. `userspace/`. Stateful modules in `shared/` cannot be used to pass data from `dev-overlay/` to `userspace/` or vice versa.

`userspace/` code can send messages to `dev-overlay/` via the `dispatcher` imported from `next/dist/compiled/next-devtools`.

Keep processing in `userspace/` to a minimum and prefer deriving data in `dev-overlay/`.

## Development

The dev overlay leverages [Shadow DOM](https://developer.mozilla.org/en-US/docs/Web/API/Web_components/Using_shadow_DOM) to insert the dev overlay into the client without affecting the user's application through encapsulation from CSS.

### Local Development

Next.js uses [Storybook](https://storybook.js.org) to develop UI components in the dev overlay.

To run the dev overlay locally, you can run the following command:

```bash
pnpm storybook
```

This will start the Storybook server at `http://localhost:6006`.

### Styling

Next.js directly injects CSS into the DOM via `<style>` tag. The styles will not affect the user's application as the [styles are encapsulated](https://developer.mozilla.org/en-US/docs/Web/API/Web_components/Using_shadow_DOM#encapsulation_from_css) from the rest of the application.

> [!TIP]
> While Shadow DOM provides style encapsulation, the root element (i.e., `<nextjs-portal>`) can still inherit styles from parent elements like `<body>` or `<html>`. Direct styling on these parent elements (e.g., `body { contain: layout; }`) will affect the dev overlay.

Write CSS in template literals alongside your components. It is recommended to use the class names that are unique within the dev overlay to avoid conflicts. You can use `data-nextjs-` data attributes to target the elements in the dev overlay.

```tsx
export function Component() {
  return (
    <div className="some-unique-class-name">
      <h1>Hello, Next.js!</h1>
    </div>
  )
}

export const COMPONENT_NAME_STYLES = `
  .some-unique-class-name {
    background-color: red;
  }
`
```

> [!IMPORTANT]
> Use the `css()` util that minifies and removes the comments before injecting to the `<style>` tag.

The exported `COMPONENT_NAME_STYLES` can be used in the styles entrypoint (i.e., `ComponentStyles`) of the dev overlay to inject into the `<style>` tag.

```tsx
import { COMPONENT_NAME_STYLES } from './component'

export function ComponentStyles() {
  return (
    <style>
      {css`
        // ...
        ${COMPONENT_NAME_STYLES}
      `}
    </style>
  )
}
```

### Dark Theme

The dev overlay implements a dark theme automatically by system preferences. Users can manually toggle between light and dark themes via the DevTools Indicator preferences panel.

To make changes to the dark theme, you can edit the [`ui/styles/dark-theme.tsx`](./ui/styles/dark-theme.tsx) file.

## Request Insights live span windows

The dev server keeps up to 2,000 spans per request in delivery order. While a request is active, a new span can evict the oldest one; after completion, late spans that do not fit increment `omittedSpans` without evicting the root or moving the window. Fetches are independently append-only and capped. CLI and MCP snapshots keep their existing shape.

HMR `sync` establishes an authoritative retained window for each row. `spanWindowStart` is the absolute position of the first retained span; live `requestInsightsWindowUpdate` frames carry that position, the absolute position of their first span (`spanOffset`), and the existing append-only `fetchOffset`. Receivers discard evicted prefixes and account for overlap without reordering records. Normal updates are still batched at 128 combined records. A sender behind the retained window starts a bounded replay at the new window start and marks its first frame `reset`, including a fresh fetch cursor. Metadata-only updates convey completion, error, and omitted counts even when no record fits. The live journal applies spans, fetches, and metadata together, or reports a stale update or gap without changing the current row. Once the batch is applied, the live rows match the retained snapshot, including the ending request span and summary counts. React timing loss is request metadata in live updates and snapshots, so its warning survives span eviction without taking up a slot. CLI and MCP project it as a warning span for compatibility.

Clients apply `sync` again on a normal reconnect. The App Router socket owns recovery. If an update has a gap, it pauses only Request Insights deltas. When `sync` advertised `requestInsightsResync`, the socket can request one fresh `requestInsightsSnapshot`; ordinary HMR continues throughout. The server responds only to the eligible socket that requested it, and live updates resume after the overlay applies the valid snapshot. There are no retries if the reply is invalid, and older servers are not sent the new command. A newer overlay can still consume compatible legacy append-only updates when no span omission or windowed state makes their offsets ambiguous.

Request Insights live data is available on the configured HMR route to browser origins allowed by the dev server. The server also accepts browser React timings only on those connections. Use `allowedDevOrigins` for additional development hostnames, and keep the browser `Origin` header intact when proxying HMR. This does not change other HMR messages.
