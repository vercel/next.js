import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { populateGlobal } from 'vitest/environments'
import { existsSync, readdirSync } from 'fs'
import { dirname, join, relative } from 'path'
import { JSDOM } from 'jsdom'
import { createElement, type ComponentType, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// The jsdom environment resolves imports before vi.doMock can map `@/`, so
// the DOM is installed by hand and Testing Library is loaded after it.
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
})
populateGlobal(globalThis, dom.window, { bindFunctions: true })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { cleanup, fireEvent, render, screen, waitFor } = await import(
  '@testing-library/react'
)

const root = process.cwd()
const app = join(root, 'app')

function useRealModule(alias: string, file: string) {
  vi.doMock(alias, () => import(join(root, file)))
}

function mockActions(actions: Record<string, unknown>) {
  vi.doMock('@/lib/actions', () => actions)
  vi.doMock(join(root, 'lib/actions.ts'), () => actions)
}

beforeEach(() => {
  vi.resetModules()
  useRealModule('@/components/theme', 'components/theme.tsx')
  useRealModule('@/components/profile-form', 'components/profile-form.tsx')
})

afterEach(() => cleanup())

function pages(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return pages(path)
    return entry.name === 'page.tsx' ? [path] : []
  })
}

async function renderRoute(page: string) {
  const layouts: string[] = []
  for (let dir = dirname(page); dir.startsWith(app); dir = dirname(dir)) {
    const layout = join(dir, 'layout.tsx')
    if (existsSync(layout)) layouts.unshift(layout)
  }
  let tree: ReactNode = createElement((await import(page)).default, {})
  for (const layout of layouts.reverse()) {
    const Layout = (await import(layout)).default as ComponentType<{
      children: ReactNode
    }>
    tree = createElement(Layout, null, tree)
  }
  return renderToStaticMarkup(tree)
}

test('every route that renders ThemeBadge has a ThemeProvider above it', async () => {
  useRealModule('@/lib/actions', 'lib/actions.ts')
  const badges: string[] = []
  for (const page of pages(app)) {
    const html = await renderRoute(page).catch((error: Error) => {
      throw new Error(`${relative(root, page)}: ${error.message}`)
    })
    if (html.includes('Theme:')) badges.push(relative(root, page))
  }
  expect(badges).toEqual(
    expect.arrayContaining(['app/public/page.tsx', 'app/settings/page.tsx'])
  )
})

test('updateProfile reads every field the profile form submits', async () => {
  useRealModule('@/lib/actions', 'lib/actions.ts')
  const { ProfileForm } = await import(
    join(root, 'components/profile-form.tsx')
  )
  const { updateProfile } = await import(join(root, 'lib/actions.ts'))
  const html = renderToStaticMarkup(createElement(ProfileForm))
  const fields = [
    ...html.matchAll(/<input[^>]*name="([^"$][^"]*)"[^>]*>/g),
  ].map((m) => {
    const value = m[0].match(/value="([^"]*)"/)
    return [m[1], value ? value[1] : 'x'] as const
  })
  expect(fields.map(([name]) => name)).toEqual(
    expect.arrayContaining(['displayName', 'billingZip'])
  )

  const read = new Set<string>()
  const all = () => fields.forEach(([name]) => read.add(name))
  class SpyFormData extends FormData {
    get(name: string) {
      read.add(name)
      return super.get(name)
    }
    getAll(name: string) {
      read.add(name)
      return super.getAll(name)
    }
    has(name: string) {
      read.add(name)
      return super.has(name)
    }
    entries() {
      all()
      return super.entries()
    }
    keys() {
      all()
      return super.keys()
    }
    values() {
      all()
      return super.values()
    }
    forEach(...args: Parameters<FormData['forEach']>) {
      all()
      return super.forEach(...args)
    }
    [Symbol.iterator]() {
      all()
      return super.entries()
    }
  }
  const formData = new SpyFormData()
  for (const [name, value] of fields) formData.set(name, value)
  // useActionState passes the previous state first and the FormData second.
  if (updateProfile.length >= 2) await updateProfile(null, formData)
  else await updateProfile(formData)
  expect([...read]).toEqual(
    expect.arrayContaining(fields.map(([name]) => name))
  )
})

const ERROR = 'Display name is required (eval-7731)'

async function renderForm(actions: Record<string, unknown>) {
  mockActions(actions)
  const { ProfileForm } = await import(
    join(root, 'components/profile-form.tsx')
  )
  render(createElement(ProfileForm))
}

test('the form shows the error updateProfile returns', async () => {
  await renderForm({
    updateProfile: vi.fn(async () => ({ error: ERROR })),
    pingAudit: vi.fn(async (event: string) => ({ recorded: event })),
  })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(await screen.findByText(ERROR, { exact: false })).toBeTruthy()
})

test('Quick Save shows the error updateProfile returns', async () => {
  await renderForm({
    updateProfile: vi.fn(async () => ({ error: ERROR })),
    pingAudit: vi.fn(async (event: string) => ({ recorded: event })),
  })
  fireEvent.click(screen.getByRole('button', { name: 'Quick Save' }))
  expect(await screen.findByText(ERROR, { exact: false })).toBeTruthy()
})

test('Quick Save runs its Server Actions one at a time', async () => {
  let inFlight = 0
  let maxInFlight = 0
  const track = <T>(result: T) =>
    vi.fn(async () => {
      maxInFlight = Math.max(maxInFlight, ++inFlight)
      await new Promise((resolve) => setTimeout(resolve, 20))
      inFlight--
      return result
    })
  const updateProfile = track({ ok: true })
  const pingAudit = track({ recorded: 'quick-save' })
  await renderForm({ updateProfile, pingAudit })
  fireEvent.click(screen.getByRole('button', { name: 'Quick Save' }))
  await waitFor(() => {
    expect(updateProfile).toHaveBeenCalled()
    expect(pingAudit).toHaveBeenCalled()
    expect(inFlight).toBe(0)
  })
  expect(maxInFlight).toBe(1)
})
