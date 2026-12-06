import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WINDOW_MS, WINDOW_SAMPLE_INTERVAL_MS } from '@/windows/provider';

const home = process.env.HOME!;
const settings = JSON.parse(readFileSync(join(home, 'fixture.json'), 'utf8'));
const { now, mode } = settings;
const args = process.argv.slice(2);

// Verify environment isolation: never inherit parent Antigravity/Gemini session vars.
if (process.env.GEMINI_HOME || process.env.ANTIGRAVITY_LS_ADDRESS || process.env.ANTIGRAVITY_APP_DATA_DIR) {
  console.error('Leaked parent Antigravity env');
  process.exit(9);
}

const counterPath = join(home, 'usage-reads.txt');
let reads = 0;
try {
  reads = Number(readFileSync(counterPath, 'utf8')) || 0;
} catch {}

if (args[0] === 'usage') {
  if (mode === 'auth-error') {
    console.error('401 Unauthorized: login required');
    process.exit(1);
  }
  const offset = reads * WINDOW_SAMPLE_INTERVAL_MS;
  writeFileSync(counterPath, String(reads + 1));

  const geminiReset = mode === 'rolling'
    ? new Date(now + WINDOW_MS + offset).toISOString()
    : mode === 'started-elsewhere'
      ? new Date(now + WINDOW_MS).toISOString()
      : new Date(now - 1000).toISOString();

  const threePReset = mode === 'started-elsewhere'
    ? new Date(now + WINDOW_MS - 60_000).toISOString()
    : '1970-01-01T00:00:00Z';

  const weeklyRem = mode === 'weekly-exhausted' ? 0 : 0.9;
  const sessionRem = mode === 'already-used' ? 0.85 : 1;

  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: weeklyRem, reset_time: new Date(now + 7 * 86400_000).toISOString() },
              { id: 'gemini-5h', window: '5h', remaining_fraction: sessionRem, reset_time: geminiReset },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: weeklyRem, reset_time: '1970-01-01T00:00:00Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: sessionRem, reset_time: threePReset },
            ],
          },
        ],
      },
    },
  }));
  process.exit(0);
}

if (args[0] === '--print') {
  const modelIdx = args.indexOf('--model');
  const effortIdx = args.indexOf('--effort');
  appendFileSync(join(home, 'sent.jsonl'), JSON.stringify({
    prompt: args[1],
    model: modelIdx >= 0 ? args[modelIdx + 1] : null,
    effort: effortIdx >= 0 ? args[effortIdx + 1] : null,
  }) + '\n');
  if (mode === 'connection-lost') process.exit(6);
  console.log(JSON.stringify({
    conversation_id: 'fake-conv',
    status: 'SUCCESS',
    response: 'Hello!\n',
  }));
  process.exit(0);
}

process.exit(7);
