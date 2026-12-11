import { RuleTester } from 'eslint'
import { rules } from '@next/eslint-plugin-next'

const ruleName = 'no-navigation-in-try-catch'
const imports =
  "import { redirect, notFound as missing, unstable_rethrow } from 'next/navigation';"
const error = (name: string) => ({ messageId: 'caught', data: { name } })

new RuleTester().run(ruleName, rules[ruleName], {
  valid: [
    `${imports} async function save() { try { await write() } catch (e) { return { error: 'x' } } redirect('/') }`,
    `${imports} async function page() { try { missing() } catch (e) { unstable_rethrow(e); log(e) } }`,
    `${imports} async function page() { try { redirect('/') } catch (e) { if (isRedirect(e)) throw e; log(e) } }`,
    `${imports} async function page() { try { redirect('/') } finally { done() } }`,
    `${imports} async function page() { try { await write() } catch (e) { redirect('/error') } }`,
    `${imports} function page() { try { return () => redirect('/') } catch (e) {} }`,
    `import { redirect } from './navigation'; function page() { try { redirect('/') } catch (e) {} }`,
    `${imports} function page(redirect) { try { redirect('/') } catch (e) {} }`,
  ],
  invalid: [
    {
      code: `${imports} async function save() { try { await write(); redirect('/') } catch (e) { return { error: 'x' } } }`,
      errors: [error('redirect')],
    },
    {
      code: `${imports} async function page() { try { const post = await load(); if (!post) missing() } catch {} }`,
      errors: [error('notFound')],
    },
    {
      code: `${imports} async function page() { try { redirect('/') } catch (e) { setTimeout(() => { throw e }) } }`,
      errors: [error('redirect')],
    },
    {
      code: `${imports} async function page() { try { try { redirect('/') } catch (e) { throw e } } catch (e) { log(e) } }`,
      errors: [error('redirect')],
    },
    {
      code: `import * as navigation from 'next/navigation'; function page() { try { navigation.forbidden() } catch (e) { console.error(e) } }`,
      errors: [error('forbidden')],
    },
  ],
})
