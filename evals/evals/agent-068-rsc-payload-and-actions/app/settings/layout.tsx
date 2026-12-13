import { ThemeProvider } from '@/components/theme'

export default function SettingsLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return <ThemeProvider theme="dark">{children}</ThemeProvider>
}
