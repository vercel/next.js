import { Controls } from './controls'

export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>
        <Controls />
        {children}
      </body>
    </html>
  )
}
