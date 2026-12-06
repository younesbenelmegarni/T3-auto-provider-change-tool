import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '@/policy.ts';
import {
  activateAntigravityReset,
  pickAntigravityActivationModel,
  type AntigravityWindowFamily,
} from '@/windows/antigravity-activation';
import { WINDOW_MS } from '@/windows/provider';
import { Scheduler } from '@/windows/scheduler';
import { StateStore } from '@/windows/store';
import { readAntigravityWindow, T3WindowSource, type T3Provider } from '@/windows/t3-provider';

let directory: string;
let binary: string;
let state: StateStore;
let clock: number;
let outcomeLog: string[];
const startClock = 1_800_000_000_000;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 't3-agy-reset-test-'));
  binary = join(directory, 'antigravity');
  const fixture = fileURLToPath(new URL('fake-antigravity.ts', import.meta.url));
  writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o700 });
  state = new StateStore(join(directory, 'state.sqlite'));
  clock = startClock;
  outcomeLog = [];
});

afterEach(() => {
  state.close();
  rmSync(directory, { recursive: true, force: true });
});

function setMode(value: string) {
  writeFileSync(join(directory, 'fixture.json'), JSON.stringify({ mode: value, now: clock }));
  rmSync(join(directory, 'usage-reads.txt'), { force: true });
}

function sent(): { prompt: string; model: string | null; effort: string | null }[] {
  try {
    return readFileSync(join(directory, 'sent.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

const sampleModels: NonNullable<T3Provider['models']> = [
  { slug: 'gemini-4-neon', capabilities: { optionDescriptors: [{ id: 'thought_level', type: 'select', options: [{ id: 'low' }, { id: 'high' }] }] } },
  { slug: 'gemini-4-hydrogen', capabilities: { optionDescriptors: [{ id: 'thought_level', type: 'select', options: [{ id: 'low' }, { id: 'medium' }] }] } },
  { slug: 'claude-opus-5-5', capabilities: { optionDescriptors: [{ id: 'thought_level', type: 'select', options: [{ id: 'low' }, { id: 'high' }] }] } },
  { slug: 'claude-sonnet-5-5', capabilities: { optionDescriptors: [{ id: 'thought_level', type: 'select', options: [{ id: 'low' }, { id: 'high' }] }] } },
];

function harness() {
  const stateSnap = {
    geminiUsed: 0,
    geminiReset: () => clock + WINDOW_MS as number | undefined,
    threePUsed: 0,
    threePReset: () => undefined as number | undefined,
    weeklyUsed: 0,
    checkedAt: () => clock,
    extraAccount: false,
  };
  const makeProvider = (instanceId: string): T3Provider => ({
    instanceId,
    driver: 'antigravity',
    enabled: true,
    installed: true,
    status: 'ready',
    auth: { status: 'authenticated', type: 'oauth-personal' },
    models: sampleModels,
    usageLimits: {
      checkedAt: new Date(stateSnap.checkedAt()).toISOString(),
      windows: [
        { id: '3p-5h', usedPercent: stateSnap.threePUsed, ...(stateSnap.threePReset() !== undefined ? { resetsAt: new Date(stateSnap.threePReset()!).toISOString() } : {}) },
        { id: 'gemini-5h', usedPercent: stateSnap.geminiUsed, ...(stateSnap.geminiReset() !== undefined ? { resetsAt: new Date(stateSnap.geminiReset()!).toISOString() } : {}) },
        { id: '3p-weekly', usedPercent: stateSnap.weeklyUsed },
        { id: 'gemini-weekly', usedPercent: stateSnap.weeklyUsed },
      ],
    },
  });
  const read = (): T3Provider[] => [
    makeProvider('antigravity_2'),
    ...(stateSnap.extraAccount ? [makeProvider('antigravity_3')] : []),
  ];
  const client = {
    connected: true,
    connect: async () => {},
    close: async () => {},
    runtimeUnchanged: async () => true,
    refreshProviders: async () => {},
    getConfig: async () => ({ providers: read() }),
  };
  let queue = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.then(() => undefined, () => undefined);
    return next;
  };
  const source = new T3WindowSource(
    () => client,
    600_000,
    () => clock,
    undefined,
    (_id, family, provider, _accountKey, resetAt, claim) => serialize(() => {
      const model = pickAntigravityActivationModel(provider?.models, family)!;
      let probeClock = clock;
      rmSync(join(directory, 'usage-reads.txt'), { force: true });
      return activateAntigravityReset(
        { binary, usageHome: directory },
        directory,
        family,
        model,
        resetAt,
        claim,
        () => probeClock,
        async delay => { probeClock += delay; },
      );
    }),
  );
  const families: AntigravityWindowFamily[] = ['gemini', '3p'];
  const scheduler = () => new Scheduler(
    [],
    state,
    (id, outcome) => outcomeLog.push(`${id}:${outcome}`),
    () => clock,
    async () => (await source.enabledAntigravityIds()).flatMap(id => families.map(f => source.antigravityProvider(id, f))),
  );
  return { stateSnap, scheduler };
}

test('picks lightest Antigravity models per window family and detects low effort support', () => {
  expect(pickAntigravityActivationModel(sampleModels, 'gemini')).toEqual({ slug: 'gemini-4-hydrogen', useLowEffort: true });
  expect(pickAntigravityActivationModel(sampleModels, '3p')).toEqual({ slug: 'claude-sonnet-5-5', useLowEffort: true });
  expect(pickAntigravityActivationModel([{ slug: 'gemini-5-flash' }], 'gemini')).toEqual({ slug: 'gemini-5-flash', useLowEffort: false });
  expect(pickAntigravityActivationModel([{ slug: 'gemini-5-flash' }], '3p')).toBeNull();
});

test('reads Antigravity gemini-5h and 3p-5h windows from T3 provider snapshots', () => {
  const provider: T3Provider = {
    instanceId: 'antigravity_2',
    driver: 'antigravity',
    enabled: true,
    installed: true,
    status: 'ready',
    auth: { status: 'authenticated' },
    usageLimits: {
      checkedAt: new Date(clock).toISOString(),
      windows: [
        { id: '3p-5h', usedPercent: 0 },
        { id: 'gemini-5h', usedPercent: 0, resetsAt: new Date(clock + WINDOW_MS).toISOString() },
        { id: '3p-weekly', usedPercent: 10 },
        { id: 'gemini-weekly', usedPercent: 10 },
      ],
    },
  };
  expect(readAntigravityWindow(provider, '3p', clock, 600_000, true)).toMatchObject({
    kind: 'reset-candidate',
    allowInitialActivation: true,
  });
  expect(readAntigravityWindow(provider, 'gemini', clock, 600_000, true)).toMatchObject({
    kind: 'active',
    account: { usageObserved: false, probeFullWindow: true, allowInitialActivation: true },
  });
  expect(readAntigravityWindow({ ...provider, enabled: false }, 'gemini', clock, 600_000, true)).toEqual({
    kind: 'unknown',
    reason: 'provider-disabled',
  });
});

test('auto-discovers Antigravity accounts, activates both gemini-5h and 3p-5h on first boot, verifies, and activates next cycle', async () => {
  const { stateSnap, scheduler } = harness();
  setMode('rolling');
  const instance = scheduler();

  // First boot with no prior observed_resets: activates both gemini and 3p using lightest models.
  await instance.check();
  expect(instance.hasProvider('antigravity_2')).toBe(true);
  expect(sent().sort((a, b) => String(a.model).localeCompare(String(b.model)))).toEqual([
    { prompt: 'Hello', model: 'claude-sonnet-5-5', effort: 'low' },
    { prompt: 'Hello', model: 'gemini-4-hydrogen', effort: 'low' },
  ]);

  // Duplicate checks before T3 refreshes must not resend.
  await instance.check('antigravity_2');
  expect(sent()).toHaveLength(2);

  // T3 refreshes 3 minutes later showing active countdowns with ~1% usage.
  const firstReset = clock + WINDOW_MS;
  clock += 3 * 60_000;
  stateSnap.geminiUsed = 1;
  stateSnap.geminiReset = () => firstReset;
  stateSnap.threePUsed = 1.5;
  stateSnap.threePReset = () => firstReset;
  await instance.check();
  expect(outcomeLog).toContain('antigravity_2:gemini:countdown-verified');
  expect(outcomeLog).toContain('antigravity_2:3p:countdown-verified');
  expect(sent()).toHaveLength(2);

  // Five hours later both windows reset: activates the next cycle, and a newly enabled account auto-discovers.
  clock = firstReset + 60_000;
  stateSnap.geminiUsed = 0;
  stateSnap.geminiReset = () => clock + WINDOW_MS;
  stateSnap.threePUsed = 0;
  stateSnap.threePReset = () => undefined;
  stateSnap.extraAccount = true;
  setMode('rolling');
  await instance.check();
  expect(sent()).toHaveLength(4);
  // Next tick discovers antigravity_3 from the catalog refreshed on the prior tick and activates it too.
  await instance.check();
  expect(instance.hasProvider('antigravity_3')).toBe(true);
  expect(sent()).toHaveLength(6);
  await instance.stop();
});

test('direct Antigravity preflight isolates env and blocks already-active, exhausted, and unauthenticated accounts before claiming', async () => {
  const prevGeminiHome = process.env.GEMINI_HOME;
  const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.GEMINI_HOME = '/should/not/leak';
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:99999';
  try {
    const claim = mock(() => true);
    const run = (family: AntigravityWindowFamily) => {
      let probeClock = clock;
      return activateAntigravityReset(
        { binary, usageHome: directory },
        directory,
        family,
        { slug: family === 'gemini' ? 'gemini-4-hydrogen' : 'claude-sonnet-5-5', useLowEffort: true },
        0,
        claim,
        () => probeClock,
        async delay => { probeClock += delay; },
      );
    };
    for (const [modeName, family, expected] of [
      ['started-elsewhere', 'gemini', 'countdown-already-active'],
      ['started-elsewhere', '3p', 'countdown-already-active'],
      ['weekly-exhausted', 'gemini', 'quota-blocked'],
      ['already-used', '3p', 'quota-blocked'],
    ] as const) {
      setMode(modeName);
      expect(await run(family)).toBe(expected);
    }
    setMode('auth-error');
    await expect(run('gemini')).rejects.toMatchObject({ kind: 'authentication' });
    expect(claim).not.toHaveBeenCalled();
    expect(sent()).toEqual([]);
  } finally {
    if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = prevGeminiHome;
    if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
  }
});

test('validates antigravityWindows configuration cleanly', () => {
  expect(validateConfig({}).antigravityWindows).toBeNull();
  expect(validateConfig({ antigravityWindows: { activateOnReset: true } }).antigravityWindows).toEqual({
    activateOnReset: true,
  });
  expect(validateConfig({
    antigravityWindows: { providerIds: ['antigravity_2'], windows: ['gemini', '3p'], activateOnReset: true },
  }).antigravityWindows).toEqual({
    providerIds: ['antigravity_2'], windows: ['gemini', '3p'], activateOnReset: true,
  });
  expect(() => validateConfig({ antigravityWindows: { windows: ['invalid'] } })).toThrow('antigravityWindows.windows');
  expect(() => validateConfig({ antigravityWindows: { antigravityBinary: 'relative/bin' } })).toThrow('absolute');
  expect(() => validateConfig({ antigravityWindows: { webhookPort: 3030 } })).toThrow('webhookTokenFile');
});
