import { redirect } from 'next/navigation'

export async function loadReportOrRedirect(id: string) {
  if (!id || id === 'missing') {
    redirect('/login')
  }
  return { id, title: 'Q4 Report' }
}
