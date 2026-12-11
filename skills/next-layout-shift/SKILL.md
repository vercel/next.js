---
name: next-layout-shift
description: >
  Content that jumps while a Next.js page loads. Use when asked to find or fix
  layout shift, CLS, jumpy or janky loading, or a skeleton that does not match
  its content, and after adding or changing a Suspense boundary, a
  `loading.tsx` file or a fallback.
---

# Next.js layout shift

Next.js reports a streamed `<Suspense>` boundary whose content has a different
height than its fallback and moves what follows it. The report names the
boundary, its file and line, both heights, and the element that moved.

## Measure

Nothing is reported until a real browser loads the page. `curl` and `fetch`
lay nothing out, so they report nothing.

The warning exists in `next dev` only. A browser pointed at `next build` and
`next start` shows nothing unless you use the helper.

1. Run `next dev`.
2. Load each route in a real browser at a phone width (390px) and a desktop
   width (1280px or wider). A stacked phone layout often shifts where a
   desktop grid does not, and the reverse.
3. Load the document itself: open the URL or reload. A boundary revealed by a
   client-side navigation is not observed.
4. Read the result one of two ways:
   - **Warning:** with `experimental.suspenseLayoutShiftWarning: true` in
     `next.config`, each shift is a `Suspense layout shift` warning in the
     browser console and in the dev server output. If the option is off, ask
     before setting it, or use the helper.
   - **Helper:** `suspenseLayoutShifts()` from `@next/playwright` needs no
     option and also runs against `next start`, where the component and file
     are not named.

     ```ts
     import { suspenseLayoutShifts } from '@next/playwright'

     await page.setViewportSize({ width: 390, height: 844 })
     const shifts = await suspenseLayoutShifts(page, async () => {
       await page.goto('http://localhost:3000/dashboard')
     })
     ```

A route with no report at both widths has no Suspense shift on load.

A fast local load can reveal content before you see its fallback. Throttle the
network and disable the cache in the browser when you also want to watch the
page assemble.

## Fix

Make the fallback take the space its content will take.

- Build the fallback from the content's own layout: the same container,
  padding, gap and line height. Rendering the real component in a loading
  state keeps the two from drifting apart.
- Give a list fallback the number of rows a typical response has: the page
  size, or the count from the last visit.
- Include every line a typical item has, such as a description or tags.
- Size a text placeholder to the line height, not the font size.
- When the content's height is not known ahead of time, reserve it on the
  container with `min-height` or `aspect-ratio`.
- Group shifts by cause. Several reports with the same fallback are usually
  one component: fix it or `loading.tsx` once, not each page that uses it.
- When a filter, sort or page change replaces a list with its fallback, keep
  the previous content on screen while the next loads: update inside
  `startTransition` and show a pending state from `useTransition`.
- Do not hide, fade or delay the content, and do not remove the boundary. The
  page gets slower and the content still moves.
- For a shift that was decided on, put `data-nextjs-allow-layout-shift` on
  the fallback or an ancestor, with the reason as its value.

Movement the user asked for, at the moment they asked, is not a shift: an
accordion opening, a row expanding, an item being added. Leave it.

## Confirm

Reload at both widths until no shift is reported. To keep it fixed, assert
that `suspenseLayoutShifts()` returns `[]` for the route in a test.

## Not covered

Only streamed Suspense boundaries are reported. Check these by hand, or say
that you did not:

- **Fonts and images:** use `next/font` and give `next/image` a `width` and
  `height`, or a sized parent with `fill`.
- **After an interaction:** a validation message that pushes the submit button
  down, a button whose label changes width (Save, Saving), a counter or price
  whose digits change width (`font-variant-numeric: tabular-nums`), a hover or
  selected state that adds a border or bold text, a dialog that removes the
  page scrollbar (`scrollbar-gutter: stable`).
- **Client-side navigations:** a boundary revealed after a `<Link>` click.
- **A reveal that moves the page without changing the boundary's height:** for
  example a style on an ancestor that applies once the content is there, such
  as a `:has()` rule that adds padding. Read the browser's own layout shift
  entries for these.

Report each shift with its route, width, boundary, heights before and after
the fix, and the file changed.
