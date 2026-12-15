/* eslint-env jest */
import { getSharp } from 'next/dist/server/image-optimizer'
import { readFile } from 'fs-extra'
import { join } from 'path'

describe('getSharp', () => {
  it('blocks tiff loading in sharp', async () => {
    const sharp = getSharp(null)
    const source = await readFile(join(__dirname, './images/test.tiff'))
    await expect(sharp(source).metadata()).rejects.toThrow()
  })
})
