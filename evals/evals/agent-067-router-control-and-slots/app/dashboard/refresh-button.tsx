'use client'

export function RefreshButton() {
  async function handleClick() {
    await fetch('/api/v1/reports')
  }
  return <button onClick={handleClick}>Refresh</button>
}
