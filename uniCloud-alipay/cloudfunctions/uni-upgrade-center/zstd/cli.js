'use strict';

const { execFile } = require('node:child_process');
const { delimiter } = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

async function run(args) {
  try {
    // HBuilderX started from Finder may not inherit Homebrew's PATH.
    const options = process.platform === 'darwin' ? {
      env: {
        ...process.env,
        PATH: [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(delimiter),
      },
    } : {};
    await execFileAsync('zstd', args, options);
  } catch (error) {
    if (error.code === 'ENOENT' && error.path === 'zstd') {
      throw new Error('找不到 zstd，请安装 zstd CLI 并将它加入 PATH。', { cause: error });
    }
    throw error;
  }
}

module.exports = {
  decompressFile(input, output) {
    return run(['-d', '-q', input, '-o', output]);
  },
  compressFile(input, output, { level }) {
    return run([`-${level}`, '-q', input, '-o', output]);
  },
};
