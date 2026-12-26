#!/usr/bin/env node
// Offline GGUF inference qualification: a pinned llama.cpp build generates text from a pinned GGUF file
// with greedy sampling, twice, and the two outputs must be identical. No network call is made here.
// Usage: LLAMA_CLI=<path> GGUF_MODEL=<path.gguf> [GGUF_SHA256=<hex>] node scripts/qualification/gguf.mjs [report.json]
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cli = process.env.LLAMA_CLI;
const model = process.env.GGUF_MODEL;
const expected = process.env.GGUF_SHA256;
if (!cli || !model) { console.error('LLAMA_CLI and GGUF_MODEL are required'); process.exit(2); }

const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const digest = sha256(model);
if (expected && digest !== expected) { console.error(`Model digest mismatch: expected ${expected}, got ${digest}`); process.exit(1); }

const prompt = 'The capital of France is';
const args = ['-m', model, '-p', prompt, '-n', '24', '--seed', '42', '--temp', '0', '-st', '-t', '1', '--no-display-prompt'];

async function generate() {
  const started = Date.now();
  const { stdout } = await exec(cli, args, { timeout: 240000, maxBuffer: 8 * 1024 * 1024 });
  const cleaned = stdout.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '\n');
  const lines = cleaned.split('\n');
  const start = lines.findIndex(line => line.startsWith('> '));
  const end = lines.findIndex(line => line.startsWith('[ Prompt:'));
  if (start === -1 || end === -1 || end <= start) throw Error('Unexpected llama-cli output shape');
  const text = lines.slice(start + 1, end).join('\n').trim();
  const perf = /\[ Prompt: ([\d.]+) t\/s \| Generation: ([\d.]+) t\/s \]/.exec(cleaned);
  return { text, tokensPerSecond: perf ? Number(perf[2]) : null, wallMs: Date.now() - started };
}

const first = await generate();
const second = await generate();
if (!first.text) throw Error('The model produced no text');
if (first.text !== second.text) throw Error('Greedy generation was not deterministic: ' + JSON.stringify([first.text, second.text]));
if (!/Paris/i.test(first.text)) throw Error('Unexpected answer: ' + first.text);

const report = {
  schema: 'hackasandbox.gguf-qualification.v1',
  model: { file: model.split('/').pop(), bytes: statSync(model).size, sha256: digest, pinned: Boolean(expected) },
  prompt, output: first.text, deterministic: true,
  tokensPerSecond: first.tokensPerSecond, wallMs: [first.wallMs, second.wallMs],
  threads: 1, sampling: 'greedy, seed 42',
};
const out = process.argv[2];
if (out) writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report));
