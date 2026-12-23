#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const { compare, asMarkdown } = require('../src/comparison/core');
const args = process.argv.slice(2);
if (!args.length || args.includes('--help') || args.includes('-h')) {
  const help = args.length > 0;
  const usage = 'Usage: node bin/comparelab.js <experiment.json|-> [--format json|md]\n' +
    'Use - to read JSON from stdin. Default output: json. No model requests are made.\n' +
    'Input: { "baseline": {"response": "..."}, "candidate": {"response": "..."} }';
  (help ? console.log : console.error)(usage);
  process.exitCode = help ? 0 : 1;
  return;
}
try {
  let file, format;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--format') {
      if (format) throw new Error('Specify --format only once');
      format = args[++i];
      if (!['json', 'md'].includes(format)) throw new Error('Expected --format json or md');
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new Error('Unknown option: ' + arg + '. Use --help for usage.');
    } else {
      if (file !== undefined) throw new Error('Expected one experiment file or - for stdin');
      file = arg;
    }
  }
  if (!file) throw new Error('Supply an experiment file or - for stdin');
  const raw = fs.readFileSync(file === '-' ? 0 : file);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  let experiment;
  try { experiment = JSON.parse(text); }
  catch { throw new Error('Invalid JSON in ' + (file === '-' ? 'stdin' : file)); }
  for (const side of ['baseline', 'candidate']) {
    const response = experiment?.[side]?.response;
    if (typeof response !== 'string' || !response.trim()) throw new Error('Provide non-empty text in ' + side + '.response');
  }
  const result = compare(experiment);
  process.stdout.write((format === 'md' ? asMarkdown(result) : JSON.stringify(result, null, 2)) + '\n');
} catch (err) {
  console.error('CompareLab:', err.message);
  process.exitCode = 1;
}
