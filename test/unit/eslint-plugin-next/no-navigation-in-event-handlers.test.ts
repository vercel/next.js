import { RuleTester } from 'eslint'
import { rules } from '@next/eslint-plugin-next'

const ruleName = 'no-navigation-in-event-handlers'
const imports = "import { redirect, notFound } from 'next/navigation';"
const error = (name: string) => ({ messageId: 'eventHandler', data: { name } })

new RuleTester({
  languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
}).run(ruleName, rules[ruleName], {
  valid: [
    `${imports} export default function Page({ user }) { if (!user) redirect('/login'); return <p /> }`,
    `${imports} export default function Page() { async function save() { 'use server'; redirect('/') } return <form action={save} /> }`,
    `${imports} export default function Page() { return <Editor onSave={async () => { 'use server'; redirect('/') }} /> }`,
    `${imports} export default function Page() { async function save() { 'use server'; redirect('/') } return <Editor onSave={save} /> }`,
    `${imports} export default function Page() { const go = () => redirect('/'); return <Button action={go} /> }`,
    `import { redirect } from './navigation'; export default function Page() { return <button onClick={() => redirect('/')} /> }`,
    `${imports} function load() { notFound() } export default function Page() { load(); return <p /> }`,
  ],
  invalid: [
    {
      code: `${imports} export default function Page() { return <button onClick={() => redirect('/')} /> }`,
      errors: [error('redirect')],
    },
    {
      code: `${imports} export default function Page() { function leave() { redirect('/') } return <button onClick={leave} /> }`,
      errors: [error('redirect')],
    },
    {
      code: `${imports} export default function Page() { const leave = async () => { await save(); redirect('/') }; return <Button onPress={leave} /> }`,
      errors: [error('redirect')],
    },
    {
      code: `${imports} export default function Page() { useEffect(() => { setTimeout(() => notFound(), 100) }, []); return <p /> }`,
      errors: [error('notFound')],
    },
    {
      code: `${imports} export default function Page() { useEffect(() => { window.addEventListener('message', function () { redirect('/') }) }, []); return <p /> }`,
      errors: [error('redirect')],
    },
  ],
})
