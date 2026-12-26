#!/usr/bin/env node
const { request } = require('node:http');
const { join } = require('node:path');

async function run() {
  const args = process.argv.slice(2);
  const parts = [];
  let bytes = 0;
  if (!process.stdin.isTTY && args.some(arg => arg === '-p' || arg.startsWith('--prompt'))) {
    for await (const part of process.stdin) {
      bytes += part.length;
      if (bytes > 8 * 1024 * 1024) throw new Error('Input exceeds 8 MiB. Send a smaller selection.');
      parts.push(part);
    }
  }
  const req = request({ socketPath: join(__dirname, 'socket'), method: 'POST', agent: false });
  req.on('response', res => {
    const ok = res.statusCode === 200;
    if (!ok) process.exitCode = 1;
    res.on('error', fail);
    res.pipe(ok ? process.stdout : process.stderr, { end: false });
  });
  req.on('error', fail);
  req.end(JSON.stringify({ args, input: Buffer.concat(parts).toString() }));
}
function fail(error) {
  process.stderr.write(`subagents: ${error.message}\n`);
  process.exitCode = 1;
}
process.stdout.on('error', error => { if (error.code !== 'EPIPE') fail(error); });
run().catch(fail);
