'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const example = require('../examples/experiment.json');

function cli(args, input = JSON.stringify(example)) {
  return spawnSync(process.execPath, [require.resolve('../bin/comparelab.js'), ...args], { input, encoding: 'utf8' });
}

test('offline CLI accepts piped JSON and file input with options in either order', () => {
  const piped = cli(['-'], '\uFEFF' + JSON.stringify(example));
  assert.equal(piped.status, 0, piped.stderr);
  assert.equal(JSON.parse(piped.stdout).candidate.response, example.candidate.response);
  const file = require.resolve('../examples/experiment.json');
  const markdown = cli(['--format', 'md', file]);
  assert.equal(markdown.status, 0, markdown.stderr);
  assert.match(markdown.stdout, /^# CompareLab report/);
  assert.equal(markdown.stdout, cli([file, '--format', 'md']).stdout);
});

test('offline CLI rejects ambiguous arguments and incomplete experiments without emitting a report', () => {
  for (const [args, input, error] of [
    [['-', '--typo'], undefined, /Unknown option/],
    [['-', '-'], undefined, /one experiment/],
    [['', '-'], undefined, /one experiment/],
    [['-'], Buffer.from('{"baseline":{"response":"\xff"},"candidate":{"response":"ok"}}', 'latin1'), /UTF-8/i],
    [['-'], '{', /Invalid JSON in stdin/],
    [['-'], '{"baseline":{"response":"answer"}}', /candidate.response/]
  ]) {
    const result = cli(args, input);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, error);
  }
});
