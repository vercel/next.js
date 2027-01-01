import { execFileSync } from 'child_process'
import { join } from 'path'

describe('compiled send', () => {
  it('loads without EvalError under --disallow-code-generation-from-strings', () => {
    const compiledRoot = join(
      __dirname,
      '../../packages/next/src/compiled'
    ).replace(/\\/g, '/')
    const sendEntry = `${compiledRoot}/send/index.js`

    const script = `
      const Module = require('module');
      const orig = Module._resolveFilename;
      Module._resolveFilename = function(req, ...rest) {
        if (req.startsWith('next/dist/compiled/')) {
          req = ${JSON.stringify(compiledRoot + '/')} + req.slice('next/dist/compiled/'.length);
        }
        return orig.call(this, req, ...rest);
      };
      const send = require(${JSON.stringify(sendEntry)});
      if (typeof send !== 'function' || typeof send.mime !== 'object') {
        throw new Error('Unexpected send exports');
      }
    `

    const stdout = execFileSync(
      process.execPath,
      ['--disallow-code-generation-from-strings', '-e', script],
      { encoding: 'utf8' }
    )

    expect(stdout).toBe('')
  })
})
