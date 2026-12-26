import { redirect } from 'next/navigation'

export function GET() {
  redirect('/base/dashboard?tag=a%20b&tag=c%2Bd;e#new')
}
