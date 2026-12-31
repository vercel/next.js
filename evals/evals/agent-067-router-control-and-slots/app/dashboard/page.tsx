import { loadReportOrRedirect } from '@/lib/guard'

export default async function DashboardPage({
  reportId = process.env.REPORT_ID ?? '',
}: {
  reportId?: string
}) {
  let title = 'Fallback'
  try {
    const report = await loadReportOrRedirect(reportId)
    title = report.title
  } catch {
    title = 'Error loading report'
  }

  return (
    <main>
      <h1>{title}</h1>
    </main>
  )
}
