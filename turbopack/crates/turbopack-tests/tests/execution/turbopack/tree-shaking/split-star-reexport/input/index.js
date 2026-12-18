it('supports export * from a split module alongside named consumers', async () => {
  const onlyGet = await import('./only-get')
  expect(onlyGet.GET()).toBe('handled:GET')

  const onlyPost = await import('./only-post')
  expect(onlyPost.POST()).toBe('handled:POST')

  const star = await import('./star-reexport')
  expect(star.GET()).toBe('handled:GET')
  expect(star.POST()).toBe('handled:POST')
  expect(star.PUT()).toBe('handled:PUT')
  expect(star.DELETE()).toBe('handled:DELETE')
  expect(star.PATCH()).toBe('handled:PATCH')
  expect(Object.keys(star).sort()).toEqual([
    'DELETE',
    'GET',
    'PATCH',
    'POST',
    'PUT',
  ])
})

it('supports escaping namespace with direct member accesses on a split module', async () => {
  const nsMod = await import('./ns-member-and-escape')
  expect(nsMod.run()).toEqual({
    get: 'handled:GET',
    post: 'handled:POST',
    keys: ['DELETE', 'GET', 'PATCH', 'POST', 'PUT'],
  })
})
