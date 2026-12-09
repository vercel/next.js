import { SettingsClient } from './settings-client'

export const dynamic = 'force-dynamic'

export default function SettingsPage() {
  return (
    <main>
      <h1 id="settings-heading">Settings</h1>
      <SettingsClient />
    </main>
  )
}
