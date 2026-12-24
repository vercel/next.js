import { cookies } from 'next/headers'

export async function getCaller() {
  return (await cookies()).get('caller')?.value ?? 'none'
}

export async function Caller() {
  const caller = await getCaller()
  return <p id="caller">{'Caller: ' + caller}</p>
}
