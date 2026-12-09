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

## Fix

Make the fallback take the space its content will take.

- Build the fallback from the content's own layout: the same container,
  padding, gap and line height, and the number of rows a typical response
  has. Rendering the real component in a loading state keeps the two from
  drifting apart.
- Size a text placeholder to the line height, not the font size.
- When the content's height is not known ahead of time, reserve it on the
  container with `min-height` or `aspect-ratio`.
- Fix the shared component or `loading.tsx`, not each page that uses it.
- Do not hide, fade or delay the content, and do not remove the boundary. The
  page gets slower and the content still moves.
- For a shift that was decided on, put `data-nextjs-allow-layout-shift` on
  the fallback or an ancestor, with the reason as its value.

## Confirm

Reload at both widths until no shift is reported. To keep it fixed, assert
that `suspenseLayoutShifts()` returns `[]` for the route in a test.

## Not covered

Web fonts, images without dimensions, content that changes size after an
interaction, and client-side navigations are not reported. Say which of these
you did not check.

Report each shift with its route, width, boundary, heights before and after
the fix, and the file changed.
