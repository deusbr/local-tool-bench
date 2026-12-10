#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { runBenchmark, DEFAULT_CASES } = require('../lib/bench.cjs');
const { createRepairProxy } = require('../lib/proxy.cjs');

function readFlagValue(argv, index, flag) {
  if (index + 1 >= argv.length) {
    throw new Error(`Missing value for ${flag}`);
  }
  return argv[index + 1];
}

function validateHttpUrl(rawUrl, flag) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL for ${flag}: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${flag} URL must use http or https protocol.`);
  }
  return parsed.toString().replace(/\/$/, '');
}

function parseArgs(argv) {
  const args = {
    mode: 'mock',
    endpoint: null,
    model: 'local-gguf',
    port: 4318,
    timeoutMs: 30000,
    apiKey: process.env.OPENAI_API_KEY || null,
    casesFile: null,
    help: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--proxy') args.mode = 'proxy';
    else if (a === '--mock') args.mode = 'mock';
    else if (a === '--endpoint') {
      args.endpoint = validateHttpUrl(readFlagValue(argv, i, a), a);
      i += 1;
      if (args.mode === 'mock') args.mode = 'bench';
    } else if (a === '--model') {
      args.model = readFlagValue(argv, i, a);
      i += 1;
    } else if (a === '--port') {
      const rawPort = readFlagValue(argv, i, a);
      i += 1;
      const parsedPort = Number(rawPort);
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new Error(`Invalid --port value: ${rawPort}`);
      }
      args.port = parsedPort;
    } else if (a === '--timeout') {
      const rawTimeout = readFlagValue(argv, i, a);
      i += 1;
      const parsedTimeout = Number(rawTimeout);
      if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
        throw new Error(`Invalid --timeout value: ${rawTimeout}`);
      }
      args.timeoutMs = parsedTimeout;
    } else if (a === '--api-key') {
      args.apiKey = readFlagValue(argv, i, a);
      i += 1;
    } else if (a === '--cases') {
      args.casesFile = readFlagValue(argv, i, a);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return args;
}

function mockRunner(tc) {
  const samples = {
    'fs-read-range': '```json\n{"path":"src/server.js","startLine":"10","endLine":"40",}\n```',
    'mcp-install-scope': '{"clientId":"Claude-Code","serverName":"lume","command":"node","args":"[\\"server.cjs\\"]"}',
    'deploy-preview-flags': '<think>Checking {port} config</think>\n<tool_call>{"service":"api-gw","dryRun":"true","env":"{\\"PORT\\":\\"3000\\",\\"extra\\":1}"}</tool_call>',
    'sql-query-limit': '{"dialect":"POSTGRES","query":"SELECT id, name FROM users","limit":"25","explain":"false"}',
    'git-worktree-create': '{"branch":"feat/repair-proxy","path":".worktrees/repair","createBranch":true}'
  };
  return {
    function: {
      name: tc.expectedTool,
      arguments: samples[tc.id] || '{}'
    }
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: local-tool-bench [--mock | --endpoint <url> --model <name> | --proxy --endpoint <url> --port 4318] [--timeout <ms>] [--cases <path>] [--api-key <token>]'
    );
    process.exit(0);
  }

  if (args.mode === 'proxy') {
    if (!args.endpoint) throw new Error('--endpoint is required in --proxy mode.');
    const proxy = createRepairProxy({
      targetUrl: args.endpoint,
      port: args.port,
      timeoutMs: args.timeoutMs
    });
    const addr = await proxy.listen();
    console.log(`local-tool-bench repair proxy listening on http://127.0.0.1:${addr.port} -> ${args.endpoint}`);
    const shutdown = () => {
      proxy.close().finally(() => process.exit(0));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return;
  }

  const cases = args.casesFile
    ? JSON.parse(fs.readFileSync(args.casesFile, 'utf8'))
    : DEFAULT_CASES;

  const report = await runBenchmark({
    endpoint: args.endpoint,
    model: args.model,
    cases,
    timeoutMs: args.timeoutMs,
    apiKey: args.apiKey,
    runner: args.mode === 'mock' ? async (tc) => mockRunner(tc) : null
  });

  console.log(JSON.stringify(report, null, 2));
  if (report.passed < report.total) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, mockRunner, main };
