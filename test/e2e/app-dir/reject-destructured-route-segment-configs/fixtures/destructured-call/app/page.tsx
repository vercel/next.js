const makeConfig = () => ({ dynamic: 'force-dynamic' })

export const { dynamic } = makeConfig()

export default function Page() {
  return <p>Hello</p>
}
