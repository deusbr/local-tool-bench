'use strict';

const {
  extractJsonCandidate,
  extractToolCallFromText,
  extractToolCallsFromText,
  validateAndRepairArgs
} = require('./lib/repair.cjs');
const { DEFAULT_CASES, runBenchmark } = require('./lib/bench.cjs');
const { createRepairProxy } = require('./lib/proxy.cjs');

module.exports = {
  extractJsonCandidate,
  extractToolCallFromText,
  extractToolCallsFromText,
  validateAndRepairArgs,
  DEFAULT_CASES,
  runBenchmark,
  createRepairProxy
};
