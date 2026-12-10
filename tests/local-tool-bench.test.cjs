'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  validateAndRepairArgs,
  extractJsonCandidate,
  extractToolCallFromText,
  extractToolCallsFromText,
  runBenchmark,
  createRepairProxy
} = require('../index.cjs');
const { parseArgs } = require('../bin/local-tool-bench.cjs');

test('validateAndRepairArgs unwraps markdown JSON, removes trailing commas safely, coerces types, and strips unknown keys', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['path', 'startLine', 'note'],
    properties: {
      path: { type: 'string' },
      startLine: { type: 'integer' },
      note: { type: 'string' }
    }
  };

  const noisy =
    'Sure! Here is the call:\n```json\n{\n  "path": "app.js",\n  "startLine": "12.0",\n  "note": "keep, [literal] and , } intact",\n  "hallucinated": true,\n}\n```';
  const res = validateAndRepairArgs(noisy, schema);

  assert.equal(res.ok, true);
  assert.equal(res.repaired, true);
  assert.deepEqual(res.value, {
    path: 'app.js',
    startLine: 12,
    note: 'keep, [literal] and , } intact'
  });
  assert.ok(res.repairs.includes('coerced:startLine->integer'));
  assert.ok(res.repairs.includes('stripped_unknown:hallucinated'));
});

test('extractJsonCandidate ignores <think> blocks with braces, orphan </think>, and double-encoded JSON strings', () => {
  const raw = '<think>Consider {invalid: brace} or {"draft": 1}</think>\n<tool_call>\n{"path":"src/index.js","startLine":1,}\n</tool_call>';
  const res = extractJsonCandidate(raw);
  assert.equal(res.extracted, true);
  assert.deepEqual(res.value, { path: 'src/index.js', startLine: 1 });

  const prefilledThink = 'Step 1: maybe {"wrong": true}\n</think>\n{"path":"ok.js","note":"keep </think> literal"}';
  const res2 = extractJsonCandidate(prefilledThink);
  assert.equal(res2.extracted, true);
  assert.deepEqual(res2.value, { path: 'ok.js', note: 'keep </think> literal' });

  const doubleEncoded = JSON.stringify('{"path":"src/app.js","startLine":"5",}');
  const res3 = extractJsonCandidate(doubleEncoded);
  assert.equal(res3.extracted, true);
  assert.deepEqual(res3.value, { path: 'src/app.js', startLine: '5' });
});

test('validateAndRepairArgs repairs nested objects, stringified arrays, union/anyOf/nullable schemas, and enum casing', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['clientId', 'args', 'env'],
    properties: {
      clientId: { type: 'string', enum: ['claude-code', 'cursor'] },
      args: { type: 'array', items: { type: 'integer' } },
      retries: { type: ['integer', 'null'] },
      limit: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
      mode: { oneOf: [{ type: 'string', enum: ['fast', 'safe'] }, { type: 'null' }] },
      env: {
        type: 'object',
        additionalProperties: false,
        required: ['PORT'],
        properties: {
          PORT: { type: 'integer' },
          DEBUG: { type: 'boolean' }
        }
      }
    }
  };

  const raw = JSON.stringify({
    clientId: 'Claude-Code',
    args: '["1", "2", 3]',
    retries: '4',
    limit: '25',
    mode: 'FAST',
    env: '{"PORT":"3000","DEBUG":"true","UNUSED":"drop"}',
    extraTop: 99
  });

  const res = validateAndRepairArgs(raw, schema);
  assert.equal(res.ok, true);
  assert.equal(res.repaired, true);
  assert.deepEqual(res.value, {
    clientId: 'claude-code',
    args: [1, 2, 3],
    retries: 4,
    limit: 25,
    mode: 'fast',
    env: { PORT: 3000, DEBUG: true }
  });
  assert.ok(res.repairs.includes('normalized_enum:clientId'));
  assert.ok(res.repairs.includes('normalized_enum:mode'));
  assert.ok(res.repairs.includes('coerced:args->array'));
  assert.ok(res.repairs.includes('coerced:limit->integer'));
  assert.ok(res.repairs.includes('coerced:env->object'));
  assert.ok(res.repairs.includes('stripped_unknown:env.UNUSED'));
});

test('validateAndRepairArgs strips prototype-pollution keys (__proto__, constructor, toString) safely', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['path'],
    properties: {
      path: { type: 'string' }
    }
  };

  const payload = '{"path":"ok.js","__proto__":{"polluted":true},"constructor":{"bad":1},"toString":"evil"}';
  const res = validateAndRepairArgs(payload, schema);

  assert.equal(res.ok, true);
  assert.equal(res.repaired, true);
  assert.deepEqual(res.value, { path: 'ok.js' });
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.hasOwn(res.value, '__proto__'), false);
  assert.equal(Object.hasOwn(res.value, 'constructor'), false);
  assert.equal(Object.hasOwn(res.value, 'toString'), false);
  assert.ok(res.repairs.includes('stripped_unsafe:__proto__'));
  assert.ok(res.repairs.includes('stripped_unsafe:constructor'));
  assert.ok(res.repairs.includes('stripped_unknown:toString'));
});

test('validateAndRepairArgs rejects invalid enum values and missing required fields', () => {
  const schema = {
    type: 'object',
    required: ['clientId'],
    properties: { clientId: { type: 'string', enum: ['claude-code', 'cursor'] } }
  };

  const badEnum = validateAndRepairArgs('{"clientId":"unknown"}', schema);
  assert.equal(badEnum.ok, false);
  assert.match(badEnum.errors[0], /not in enum/);

  const missing = validateAndRepairArgs('{}', schema);
  assert.equal(missing.ok, false);
  assert.match(missing.errors[0], /Missing required/);
});

test('extractToolCallFromText and extractToolCallsFromText recover single, parallel, and zero-arg tool calls', () => {
  const text = '<think>Need to read file</think><tool_call>{"name":"read_file_range","arguments":{"path":"a.js","startLine":"1","endLine":5}}</tool_call>';
  const call = extractToolCallFromText(text, ['read_file_range']);
  assert.deepEqual(call, {
    name: 'read_file_range',
    arguments: { path: 'a.js', startLine: '1', endLine: 5 },
    source: 'xml_tool_call'
  });
  assert.equal(extractToolCallFromText(text, ['other_tool']), null);

  const parallel = [
    'Thinking done.</think>',
    '<tool_call>{"name":"ping_service"}</tool_call>',
    '<tool_call>{"name":"read_file_range","arguments":{"path":"b.js","startLine":2,"endLine":8}}</tool_call>'
  ].join('\n');
  const calls = extractToolCallsFromText(parallel, ['ping_service', 'read_file_range']);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { name: 'ping_service', arguments: {}, source: 'xml_tool_call' });
  assert.deepEqual(calls[1], {
    name: 'read_file_range',
    arguments: { path: 'b.js', startLine: 2, endLine: 8 },
    source: 'xml_tool_call'
  });
});

test('runBenchmark evaluates strict vs repaired passes across default suite', async () => {
  const report = await runBenchmark({
    model: 'qwen-local-test',
    runner: async (tc) => {
      if (tc.id === 'fs-read-range') {
        return { function: { name: tc.expectedTool, arguments: '{"path":"a.js","startLine":"1","endLine":"20"}' } };
      }
      if (tc.id === 'mcp-install-scope') {
        return { function: { name: tc.expectedTool, arguments: '{"clientId":"claude-code","serverName":"lume","command":"node"}' } };
      }
      if (tc.id === 'deploy-preview-flags') {
        return { function: { name: tc.expectedTool, arguments: '{"service":"api","dryRun":true,"env":{"PORT":3000}}' } };
      }
      if (tc.id === 'sql-query-limit') {
        return { function: { name: tc.expectedTool, arguments: '{"dialect":"postgres","query":"SELECT 1","limit":10}' } };
      }
      return { function: { name: tc.expectedTool, arguments: '{"branch":"main","path":".wt"}' } };
    }
  });

  assert.equal(report.total, 5);
  assert.equal(report.passed, 5);
  assert.equal(report.strictPassed, 4);
  assert.equal(report.repairedCount, 1);
  assert.equal(report.strictPassRate, 0.8);
  assert.equal(report.passRate, 1);
});

test('createRepairProxy repairs double-encoded tool_calls, recovers parallel text tool calls, forwards auth, and serves /stats', async () => {
  let seenAuth = null;
  let reqCount = 0;

  const mockUpstream = http.createServer((req, res) => {
    seenAuth = req.headers.authorization || null;
    reqCount += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (reqCount === 1) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'read_file_range',
                      arguments: JSON.stringify('{"path":"index.js","startLine":"5","endLine":"25",}')
                    }
                  },
                  {
                    id: 'call_2',
                    type: 'function',
                    function: {
                      name: 'ping_service',
                      arguments: ''
                    }
                  }
                ]
              }
            }
          ]
        })
      );
      return;
    }

    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content:
                '<think>Calling tools</think>' +
                '<tool_call>{"name":"read_file_range","arguments":{"path":"lib.js","startLine":"1","endLine":"10"}}</tool_call>' +
                '<tool_call>{"name":"ping_service"}</tool_call>'
            }
          }
        ]
      })
    );
  });

  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const upPort = mockUpstream.address().port;
  const proxy = createRepairProxy({ targetUrl: `http://127.0.0.1:${upPort}` });
  const proxyAddr = await proxy.listen();

  const requestBody = JSON.stringify({
    model: 'local',
    tools: [
      {
        type: 'function',
        function: {
          name: 'read_file_range',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['path', 'startLine', 'endLine'],
            properties: {
              path: { type: 'string' },
              startLine: { type: 'integer' },
              endLine: { type: 'integer' }
            }
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'ping_service',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {}
          }
        }
      }
    ]
  });

  try {
    const resp1 = await fetch(`http://127.0.0.1:${proxyAddr.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-token' },
      body: requestBody
    });
    const data1 = await resp1.json();
    assert.equal(seenAuth, 'Bearer test-token');
    assert.deepEqual(JSON.parse(data1.choices[0].message.tool_calls[0].function.arguments), {
      path: 'index.js',
      startLine: 5,
      endLine: 25
    });
    assert.deepEqual(JSON.parse(data1.choices[0].message.tool_calls[1].function.arguments), {});

    const resp2 = await fetch(`http://127.0.0.1:${proxyAddr.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: requestBody
    });
    const data2 = await resp2.json();
    assert.equal(data2.choices[0].finish_reason, 'tool_calls');
    assert.equal(data2.choices[0].message.tool_calls.length, 2);
    assert.equal(data2.choices[0].message.tool_calls[0].function.name, 'read_file_range');
    assert.equal(data2.choices[0].message.tool_calls[1].function.name, 'ping_service');
    assert.deepEqual(JSON.parse(data2.choices[0].message.tool_calls[0].function.arguments), {
      path: 'lib.js',
      startLine: 1,
      endLine: 10
    });
    assert.deepEqual(JSON.parse(data2.choices[0].message.tool_calls[1].function.arguments), {});

    const statsResp = await fetch(`http://127.0.0.1:${proxyAddr.port}/stats?verbose=1`);
    const statsData = await statsResp.json();
    assert.equal(statsData.ok, true);
    assert.equal(statsData.stats.requests, 2);
    assert.equal(statsData.stats.toolCallsChecked, 4);
    assert.equal(statsData.stats.repairedCalls, 3);
    assert.equal(statsData.stats.recoveredTextCalls, 2);

    const conflictingProxy = createRepairProxy({ targetUrl: `http://127.0.0.1:${upPort}`, port: proxyAddr.port });
    await assert.rejects(() => conflictingProxy.listen(), (err) => err && err.code === 'EADDRINUSE');
  } finally {
    await proxy.close();
    await new Promise((resolve) => mockUpstream.close(resolve));
  }
});

test('CLI parseArgs handles --port 0 and validates missing or invalid flags', () => {
  const parsed = parseArgs(['--proxy', '--endpoint', 'http://127.0.0.1:8080/', '--port', '0']);
  assert.equal(parsed.mode, 'proxy');
  assert.equal(parsed.port, 0);
  assert.equal(parsed.endpoint, 'http://127.0.0.1:8080');

  assert.throws(() => parseArgs(['--endpoint']), /Missing value for --endpoint/);
  assert.throws(() => parseArgs(['--endpoint', 'ftp://127.0.0.1:8080']), /http or https/);
  assert.throws(() => parseArgs(['--port', '70000']), /Invalid --port/);
});

test('validateAndRepairArgs enforces oneOf exclusivity and branch constraints without mutating candidates', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['val'],
    properties: {
      val: {
        oneOf: [
          { type: 'integer', multipleOf: 3 },
          { type: 'integer', multipleOf: 5 }
        ]
      }
    }
  };

  const okSingle = validateAndRepairArgs({ val: 9 }, schema);
  assert.equal(okSingle.ok, true);
  assert.equal(okSingle.repaired, false);
  assert.equal(okSingle.value.val, 9);

  const okCoerced = validateAndRepairArgs({ val: '10' }, schema);
  assert.equal(okCoerced.ok, true);
  assert.equal(okCoerced.repaired, true);
  assert.equal(okCoerced.value.val, 10);

  const twoMatches = validateAndRepairArgs({ val: 15 }, schema);
  assert.equal(twoMatches.ok, false);
  assert.match(twoMatches.errors[0], /matched 2 oneOf branches/);

  const twoCoercedMatches = validateAndRepairArgs({ val: '15' }, schema);
  assert.equal(twoCoercedMatches.ok, false);
  assert.match(twoCoercedMatches.errors[0], /matched 2 oneOf branches/);

  const zeroMatches = validateAndRepairArgs({ val: 2 }, schema);
  assert.equal(zeroMatches.ok, false);
  assert.match(zeroMatches.errors[0], /matched 0 oneOf branches/);

  const zeroCoercedMatches = validateAndRepairArgs({ val: '2' }, schema);
  assert.equal(zeroCoercedMatches.ok, false);
  assert.match(zeroCoercedMatches.errors[0], /matched 0 oneOf branches/);
});

test('validateAndRepairArgs enforces anyOf branch constraints and keeps isolated branch state', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['item'],
    properties: {
      item: {
        anyOf: [
          { type: 'integer', minimum: 10 },
          { type: 'string', minLength: 5 }
        ]
      }
    }
  };

  assert.equal(validateAndRepairArgs({ item: 12 }, schema).ok, true);
  assert.equal(validateAndRepairArgs({ item: 'hello' }, schema).ok, true);

  const coercedNum = validateAndRepairArgs({ item: '25' }, schema);
  assert.equal(coercedNum.ok, true);
  assert.equal(coercedNum.repaired, true);
  assert.equal(coercedNum.value.item, 25);

  const strictString = validateAndRepairArgs({ item: '10000' }, schema);
  assert.equal(strictString.ok, true);
  assert.equal(strictString.repaired, false);
  assert.equal(strictString.value.item, '10000');

  const tooSmallNum = validateAndRepairArgs({ item: 2 }, schema);
  assert.equal(tooSmallNum.ok, false);

  const tooShortStr = validateAndRepairArgs({ item: 'abc' }, schema);
  assert.equal(tooShortStr.ok, false);

  const objectUnionSchema = {
    type: 'object',
    required: ['target'],
    properties: {
      target: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'port'],
            properties: {
              kind: { const: 'tcp' },
              port: { type: 'integer', minimum: 1, maximum: 65535 }
            }
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'socket'],
            properties: {
              kind: { const: 'unix' },
              socket: { type: 'string', pattern: '^/' }
            }
          }
        ]
      }
    }
  };

  const branch2 = validateAndRepairArgs({ target: { kind: 'unix', socket: '/tmp/app.sock', extra: 1 } }, objectUnionSchema);
  assert.equal(branch2.ok, true);
  assert.equal(branch2.repaired, true);
  assert.deepEqual(branch2.value.target, { kind: 'unix', socket: '/tmp/app.sock' });
  assert.deepEqual(branch2.repairs, ['stripped_unknown:target.extra']);

  const badPattern = validateAndRepairArgs({ target: { kind: 'unix', socket: 'relative/path' } }, objectUnionSchema);
  assert.equal(badPattern.ok, false);
});

test('validateAndRepairArgs supports allOf, not, array bounds/uniqueItems, and required nullable fields', () => {
  const schema = {
    type: 'object',
    required: ['tags', 'note'],
    properties: {
      tags: {
        type: 'array',
        minItems: 2,
        maxItems: 4,
        uniqueItems: true,
        items: { type: 'string', minLength: 2 }
      },
      score: {
        allOf: [{ type: 'number', exclusiveMinimum: 0 }, { maximum: 100 }],
        not: { const: 13 }
      },
      note: {
        oneOf: [{ type: 'string', minLength: 1 }, { type: 'null' }]
      }
    }
  };

  const valid = validateAndRepairArgs({ tags: ['ai', 'mcp'], score: '42.5', note: null }, schema);
  assert.equal(valid.ok, true);
  assert.equal(valid.value.score, 42.5);
  assert.equal(valid.value.note, null);

  assert.equal(validateAndRepairArgs({ tags: ['ai', 'ai'], note: 'ok' }, schema).ok, false);
  assert.equal(validateAndRepairArgs({ tags: ['ai'], note: 'ok' }, schema).ok, false);
  assert.equal(validateAndRepairArgs({ tags: ['ai', 'mcp'], score: 13, note: 'ok' }, schema).ok, false);
  assert.equal(validateAndRepairArgs({ tags: ['ai', 'mcp'], score: 0, note: 'ok' }, schema).ok, false);
});
