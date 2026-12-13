'use client'

import { updateProfile, pingAudit } from '@/lib/actions'

export function ProfileForm() {
  async function handleQuickSave() {
    const fd = new FormData()
    fd.set('displayName', 'Ada')
    await Promise.all([updateProfile(fd), pingAudit('quick-save')])
  }

  return (
    <div>
      <form action={updateProfile}>
        <input name="displayName" defaultValue="Ada" />
        <input name="billingZip" defaultValue="94107" />
        <button type="submit">Save</button>
      </form>
      <button type="button" onClick={handleQuickSave}>
        Quick Save
      </button>
    </div>
  )
}
