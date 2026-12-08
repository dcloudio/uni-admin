'use strict';

const path = require('node:path');
const zstd = require('./zstd/cli');

const usage = '用法：node build-wgt-diff-cli.js <基准全量.wgt> <目标全量.wgt> [输出.wgt]';

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return;
  }
  const [base, target, output = 'diff.wgt'] = args;
  if (!base || !target || !output || args.length > 3) throw new Error(usage);

  const { createWgtDiff } = require('./build-wgt-diff');
  const outputPath = path.resolve(output);
  const result = await createWgtDiff(base, target, outputPath, { zstd });
  console.log(JSON.stringify({ output: outputPath, ...result }, null, 2));
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
