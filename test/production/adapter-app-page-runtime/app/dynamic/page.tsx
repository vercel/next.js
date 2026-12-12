import { cookies } from 'next/headers'

export default async function Page() {
  const value = (await cookies()).get('x')?.value
  return <p>cookie x = {value}</p>
}
