import { render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import Home from '@/pages/index'

describe('manual mocks for tsconfig path aliases', () => {
  it('uses the root manual mock for an @/ alias', () => {
    render(<Home />)

    expect(screen.getByRole('heading', { name: 'mocked' })).toBeInTheDocument()
  })
})
