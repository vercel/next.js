import useTest from 'hooks/useTest'

jest.mock('hooks/useTest')

it('keeps the original bare specifier for manual mocks', () => {
  expect(useTest()).toBe('mocked')
})
