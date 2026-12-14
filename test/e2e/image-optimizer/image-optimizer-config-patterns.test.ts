import { runImageConfigChecks } from './util'

// Preserve the file-wide deploy exclusion previously imposed by skipDeployment's it.only.
// @force-gate !deploy
describe('Image Optimizer', () => {
  runImageConfigChecks([
    {
      name: 'should error when domains length exceeds 50',
      config: JSON.stringify({
        images: { domains: new Array(51).fill('google.com') },
      }),
      expected: 'Array must contain at most 50 element(s) at "images.domains"',
    },
    {
      name: 'should error when localPatterns length exceeds 25',
      config: JSON.stringify({
        images: {
          localPatterns: Array.from({ length: 26 }).map(() => ({
            pathname: '/foo/**',
          })),
        },
      }),
      expected:
        'Array must contain at most 25 element(s) at "images.localPatterns"',
    },
    {
      name: 'should error when localPatterns has invalid prop',
      config: JSON.stringify({
        images: {
          localPatterns: [{ pathname: '/foo/**', foo: 'bar' }],
        },
      }),
      expected: `Unrecognized key(s) in object: 'foo' at "images.localPatterns[0]"`,
    },
    {
      name: 'should error when remotePatterns length exceeds 50',
      config: JSON.stringify({
        images: {
          remotePatterns: Array.from({ length: 51 }).map(() => ({
            hostname: 'example.com',
          })),
        },
      }),
      expected:
        'Array must contain at most 50 element(s) at "images.remotePatterns"',
    },
    {
      name: 'should error when remotePatterns has invalid prop',
      config: JSON.stringify({
        images: {
          remotePatterns: [{ hostname: 'example.com', foo: 'bar' }],
        },
      }),
      expected: `Unrecognized key(s) in object: 'foo' at "images.remotePatterns[0]"`,
    },
    {
      name: 'should error when remotePatterns is missing hostname',
      config: JSON.stringify({
        images: { remotePatterns: [{ protocol: 'https' }] },
      }),
      expected: `"images.remotePatterns[0].hostname" is missing, expected string`,
    },
    {
      name: 'should error when loader contains invalid value',
      config: JSON.stringify({
        images: { loader: 'notreal' },
      }),
      expected: `Expected 'default' | 'imgix' | 'cloudinary' | 'akamai' | 'custom', received 'notreal' at "images.loader"`,
    },
    {
      name: 'should error when images.loader is assigned but images.path is not',
      config: JSON.stringify({
        images: { loader: 'imgix' },
      }),
      expected:
        'Specified images.loader property (imgix) also requires images.path property to be assigned to a URL prefix.',
    },
    {
      name: 'should error when images.loader and images.loaderFile are both assigned',
      config: JSON.stringify({
        images: {
          loader: 'imgix',
          path: 'https://example.com',
          loaderFile: './dummy.js',
        },
      }),
      expected:
        'Specified images.loader property (imgix) cannot be used with images.loaderFile property. Please set images.loader to "custom".',
    },
    {
      name: 'should error when images.loaderFile does not exist',
      config: JSON.stringify({
        images: { loaderFile: './fakefile.js' },
      }),
      expected: 'Specified images.loaderFile does not exist at',
    },
    {
      name: 'should error when assetPrefix is provided but is invalid',
      config: JSON.stringify({
        assetPrefix: 'httpbad',
        images: { formats: ['image/webp'] },
      }),
      expected: [
        'Invalid assetPrefix provided. Original error:',
        'Invalid URL',
      ],
    },
    {
      name: 'should error when images.remotePatterns is invalid',
      config: JSON.stringify({
        images: { remotePatterns: 'testing' },
      }),
      expected: 'Expected array, received string at "images.remotePatterns"',
    },
    {
      name: 'should error when images.remotePatterns URL has invalid protocol',
      config: `{ images: { remotePatterns: [new URL('file://example.com/**')] } }`,
      expected:
        'Specified images.remotePatterns must have protocol "http" or "https" received "file"',
    },
  ])
})
