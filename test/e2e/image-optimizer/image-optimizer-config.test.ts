import { runImageConfigChecks } from './util'

// Preserve the file-wide deploy exclusion previously imposed by skipDeployment's it.only.
// @force-gate !deploy
describe('Image Optimizer', () => {
  runImageConfigChecks([
    {
      name: 'should error when sizes length exceeds 25',
      config: JSON.stringify({
        images: { deviceSizes: new Array(51).fill(1024) },
      }),
      expected:
        'Array must contain at most 25 element(s) at "images.deviceSizes"',
    },
    {
      name: 'should error when deviceSizes contains invalid widths',
      config: JSON.stringify({
        images: { deviceSizes: [0, 12000, 64, 128, 256] },
      }),
      expected: [
        'Number must be greater than or equal to 1 at "images.deviceSizes[0]"',
        'Number must be less than or equal to 10000 at "images.deviceSizes[1]"',
      ],
    },
    {
      name: 'should error when imageSizes contains invalid widths',
      config: JSON.stringify({
        images: { imageSizes: [0, 16, 64, 12000] },
      }),
      expected: [
        'Number must be greater than or equal to 1 at "images.imageSizes[0]"',
        'Number must be less than or equal to 10000 at "images.imageSizes[3]"',
      ],
    },
    {
      name: 'should error when qualities length exceeds 20',
      config: JSON.stringify({
        images: {
          qualities: [
            1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
            20, 21,
          ],
        },
      }),
      expected:
        'Array must contain at most 20 element(s) at "images.qualities"',
    },
    {
      name: 'should error when qualities array has a value thats not an integer',
      config: JSON.stringify({
        images: { qualities: [1, 2, 3, 9.9] },
      }),
      expected: 'Expected integer, received float at "images.qualities[3]"',
    },
    {
      name: 'should error when qualities array is empty',
      config: JSON.stringify({
        images: { qualities: [] },
      }),
      expected:
        'Array must contain at least 1 element(s) at "images.qualities"',
    },
    {
      name: 'should error when images.formats contains invalid values',
      config: JSON.stringify({
        images: { formats: ['image/avif', 'jpeg'] },
      }),
      expected: `Expected 'image/avif' | 'image/webp', received 'jpeg' at "images.formats[1]"`,
    },
    {
      name: 'should error when images.dangerouslyAllowSVG is not a boolean',
      config: JSON.stringify({
        images: { dangerouslyAllowSVG: 'foo' },
      }),
      expected:
        'Expected boolean, received string at "images.dangerouslyAllowSVG"',
    },
    {
      name: 'should error when images.contentSecurityPolicy is not a string',
      config: JSON.stringify({
        images: { contentSecurityPolicy: 1 },
      }),
      expected:
        'Expected string, received number at "images.contentSecurityPolicy"',
    },
    {
      name: 'should error when images.contentDispositionType is not valid',
      config: JSON.stringify({
        images: { contentDispositionType: 'nope' },
      }),
      expected: `Expected 'inline' | 'attachment', received 'nope' at "images.contentDispositionType"`,
    },
    {
      name: 'should error when images.minimumCacheTTL is not valid',
      config: JSON.stringify({
        images: { minimumCacheTTL: -1 },
      }),
      expected:
        'Number must be greater than or equal to 0 at "images.minimumCacheTTL"',
    },
    {
      name: 'should error when images.unoptimized is not a boolean',
      config: JSON.stringify({
        images: { unoptimized: 'yup' },
      }),
      expected: 'Expected boolean, received string at "images.unoptimized"',
    },
  ])
})
