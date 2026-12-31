#!/usr/bin/env node
// Fork PRs do not receive repository secrets. Fail closed with the documented
// manual-review message before app credential validation or token minting.
import fs from 'node:fs';
import { forkManualExceptionOutcome } from './lib/policy.mjs';

const eventPath = process.env.GITHUB_EVENT_PATH;
if (!eventPath || !fs.existsSync(eventPath)) process.exit(0);

let event;
try {
  event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
} catch (error) {
  console.error(`[peer-review] Could not parse event payload for fork gate: ${error.message}`);
  process.exit(1);
}

const pr = event?.pull_request;
if (!pr) process.exit(0);

const headRepo = pr.head?.repo?.full_name ?? null;
const baseRepo = pr.base?.repo?.full_name ?? null;
if (!headRepo || headRepo !== baseRepo) {
  const outcome = forkManualExceptionOutcome();
  console.error(`::error::${outcome.title}: ${outcome.summary}`);
  process.exit(1);
}
