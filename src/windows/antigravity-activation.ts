import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { ProviderSnapshot } from '@/protocol.ts';
import { ProviderFailure, WINDOW_SAMPLE_INTERVAL_MS, showsFullWindow, type ResetActivationResult } from './provider';

export type AntigravityWindowFamily = 'gemini' | '3p';
export const DEFAULT_ANTIGRAVITY_WINDOWS: AntigravityWindowFamily[] = ['gemini', '3p'];

type JsonObject = Record<string, unknown>;

function record(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

export type AntigravityProfile = { binary: string; usageHome: string };

export function antigravityWindowId(family: AntigravityWindowFamily): string {
  return family === 'gemini' ? 'gemini-5h' : '3p-5h';
}

export function antigravityWeeklyWindowId(family: AntigravityWindowFamily): string {
  return family === 'gemini' ? 'gemini-weekly' : '3p-weekly';
}

export function antigravityAccountKey(provider: Pick<ProviderSnapshot, 'instanceId' | 'usageLimits'>, family: AntigravityWindowFamily): string {
  const identity = provider.usageLimits?.credentialFingerprint || provider.instanceId;
  return createHash('sha256').update(JSON.stringify(['antigravity', identity, family])).digest('hex');
}

export function pickAntigravityActivationModel(
  models: ProviderSnapshot['models'] | undefined,
  family: AntigravityWindowFamily,
): { slug: string; useLowEffort: boolean } | null {
  const list = (models ?? []).filter(m => typeof m.slug === 'string' && m.slug.length > 0);
  if (!list.length) return null;
  const pick = (patterns: RegExp[]) => {
    for (const pattern of patterns) {
      const found = list.find(m => pattern.test(m.slug.toLowerCase()));
      if (found) return found;
    }
    return undefined;
  };
  const chosen = family === 'gemini'
    ? pick([
        /^gemini-.*(?:hydrogen|flash|lite|mini)/,
        /^gemini-.*carbon/,
        /^gemini-(?!.*orchestrator)/,
        /^gemini-/,
      ])
    : pick([
        /^claude-.*haiku/,
        /^claude-.*sonnet/,
        /^gpt-.*mini/,
        /^gpt-/,
        /^claude-/,
      ]);
  if (!chosen) return null;
  const thought = chosen.capabilities?.optionDescriptors?.find(d => d.id === 'thought_level');
  const useLowEffort = Boolean(
    thought?.type === 'select' && thought.options?.some(o => o.id === 'low'),
  );
  return { slug: chosen.slug, useLowEffort };
}

export async function resolveAntigravityBinary(t3Home: string, configuredBinary?: string): Promise<string> {
  if (configuredBinary) {
    if (!isAbsolute(configuredBinary)) throw new ProviderFailure('unavailable');
    await access(configuredBinary, constants.X_OK).catch(() => { throw new ProviderFailure('unavailable'); });
    return configuredBinary;
  }
  const baseDir = join(t3Home, 'tools/antigravity-acp', `${process.platform}-${process.arch}`);
  let active: JsonObject | undefined;
  try {
    active = record(JSON.parse(await readFile(join(baseDir, 'active.json'), 'utf8')));
  } catch {
    throw new ProviderFailure('unavailable');
  }
  const releaseId = typeof active?.releaseId === 'string' ? active.releaseId.trim() : '';
  if (!releaseId || !/^[A-Za-z0-9._-]+$/.test(releaseId)) throw new ProviderFailure('unavailable');
  const executable = process.platform === 'win32' ? 'antigravity.exe' : 'antigravity';
  const binary = join(baseDir, 'versions', releaseId, executable);
  await access(binary, constants.X_OK).catch(() => { throw new ProviderFailure('unavailable'); });
  return binary;
}

export async function antigravityProfile(
  t3Home: string,
  providerId: string,
  configuredBinary?: string,
): Promise<AntigravityProfile> {
  let settings: JsonObject | undefined;
  try {
    settings = record(await Bun.file(join(t3Home, 'userdata/settings.json')).json());
  } catch {
    throw new ProviderFailure('unavailable');
  }
  const provider = record(record(settings?.providerInstances)?.[providerId]);
  if (provider?.driver !== 'antigravity' || provider.enabled === false) throw new ProviderFailure('unavailable');

  const profileHash = createHash('sha256').update(providerId).digest('hex');
  const usageHome = join(t3Home, 'userdata/providers/antigravity', profileHash, 'usage-home');
  if (!isAbsolute(usageHome)) throw new ProviderFailure('unavailable');
  await access(join(usageHome, '.gemini'), constants.R_OK).catch(() => { throw new ProviderFailure('unavailable'); });
  const binary = await resolveAntigravityBinary(t3Home, configuredBinary);
  return { binary, usageHome };
}

function antigravityEnvironment(usageHome: string): Record<string, string> {
  const env: Record<string, string> = { HOME: usageHome };
  for (const key of ['USER', 'PATH', 'LANG', 'TMPDIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY',
    'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function classifyCliError(output: string): ProviderFailure {
  if (/\b401\b|unauthenticated|unauthorized|not logged in|login required/i.test(output)) {
    return new ProviderFailure('authentication');
  }
  if (/\b429\b|resource_exhausted|too many requests|quota|rate limit/i.test(output)) {
    return new ProviderFailure('rate-limit');
  }
  return new ProviderFailure('unavailable');
}

type AntigravityQuotaCheck =
  | { kind: 'eligible' | 'countdown-already-active' | 'quota-blocked' }
  | { kind: 'full-window'; resetsAt: number };

export function parseAntigravityUsage(
  payload: unknown,
  family: AntigravityWindowFamily,
  checkedAt: number,
): AntigravityQuotaCheck {
  const root = record(payload);
  if (root?.status !== 'SUCCESS') return { kind: 'quota-blocked' };
  const groups = record(record(root.command)?.data)?.groups;
  if (!Array.isArray(groups)) return { kind: 'quota-blocked' };
  const buckets: JsonObject[] = [];
  for (const group of groups) {
    const list = record(group)?.buckets;
    if (Array.isArray(list)) {
      for (const item of list) {
        const b = record(item);
        if (b) buckets.push(b);
      }
    }
  }
  const session = buckets.find(b => b.id === antigravityWindowId(family));
  const weekly = buckets.find(b => b.id === antigravityWeeklyWindowId(family));
  if (!session || !weekly) return { kind: 'quota-blocked' };

  const sessionRem = session.remaining_fraction;
  const weeklyRem = weekly.remaining_fraction;
  if (typeof sessionRem !== 'number' || !Number.isFinite(sessionRem) || sessionRem < 0 || sessionRem > 1 ||
      typeof weeklyRem !== 'number' || !Number.isFinite(weeklyRem) || weeklyRem <= 0 || weeklyRem > 1) {
    return { kind: 'quota-blocked' };
  }

  const rawReset = session.reset_time;
  const parsedReset = typeof rawReset === 'string' && rawReset.length > 0 ? Date.parse(rawReset) : NaN;
  const resetsAt = Number.isFinite(parsedReset) && parsedReset > 0 ? parsedReset : undefined;
  const hasFutureReset = resetsAt !== undefined && resetsAt > checkedAt;

  if (hasFutureReset && (sessionRem < 1 || !showsFullWindow(resetsAt, checkedAt))) {
    return { kind: 'countdown-already-active' };
  }
  if (sessionRem < 1) return { kind: 'quota-blocked' };
  return hasFutureReset ? { kind: 'full-window', resetsAt } : { kind: 'eligible' };
}

async function runAntigravityCli(
  binary: string,
  args: string[],
  cwd: string,
  usageHome: string,
  timeoutMs = 60_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([binary, ...args], {
    cwd,
    env: antigravityEnvironment(usageHome),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (timedOut) throw new ProviderFailure('unavailable');
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

function parseJsonLine(text: string): JsonObject | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return record(JSON.parse(trimmed));
  } catch {
    for (const line of trimmed.split('\n').reverse()) {
      const candidate = line.trim();
      if (!candidate.startsWith('{')) continue;
      try {
        const parsed = record(JSON.parse(candidate));
        if (parsed) return parsed;
      } catch {
        continue;
      }
    }
    return undefined;
  }
}

export async function activateAntigravityReset(
  profile: AntigravityProfile,
  cwd: string,
  family: AntigravityWindowFamily,
  model: { slug: string; useLowEffort: boolean },
  resetAt: number,
  claim: () => boolean,
  now = Date.now,
  wait = (ms: number) => Bun.sleep(ms),
): Promise<ResetActivationResult> {
  async function readQuota() {
    const startedAt = now();
    const res = await runAntigravityCli(profile.binary, ['usage', '--json'], cwd, profile.usageHome, 30_000);
    if (res.exitCode !== 0) throw classifyCliError(`${res.stdout}\n${res.stderr}`);
    const parsed = parseJsonLine(res.stdout);
    if (!parsed) throw new ProviderFailure('unavailable');
    if (parsed.status !== 'SUCCESS') throw classifyCliError(JSON.stringify(parsed));
    const checkedAt = now();
    return { startedAt, checkedAt, quota: parseAntigravityUsage(parsed, family, checkedAt) };
  }

  const first = await readQuota();
  if (first.quota.kind === 'quota-blocked' || first.quota.kind === 'countdown-already-active') return first.quota.kind;
  let checkedAt = first.checkedAt;
  if (first.quota.kind === 'full-window') {
    await wait(WINDOW_SAMPLE_INTERVAL_MS);
    const next = await readQuota();
    if (next.quota.kind === 'quota-blocked') return 'quota-blocked';
    checkedAt = next.checkedAt;
    const elapsed = checkedAt - first.checkedAt;
    const delta = next.quota.kind === 'full-window' ? next.quota.resetsAt - first.quota.resetsAt : 0;
    const minDelta = Math.max(2000, next.startedAt - first.checkedAt - 2000);
    const maxDelta = next.checkedAt - first.startedAt + 2000;
    if (next.quota.kind !== 'full-window' || delta <= 0 ||
        elapsed < WINDOW_SAMPLE_INTERVAL_MS ||
        delta < minDelta || delta > maxDelta) {
      return 'countdown-already-active';
    }
  }
  if (checkedAt < resetAt) return 'quota-blocked';
  if (!claim()) return 'already-attempted';

  const args = [
    '--print', 'Hello',
    '--model', model.slug,
    ...(model.useLowEffort ? ['--effort', 'low'] : []),
    '--disable-slash-commands',
    '--sandbox',
    '--output-format', 'json',
  ];
  const res = await runAntigravityCli(profile.binary, args, cwd, profile.usageHome, 60_000);
  if (res.exitCode !== 0) throw classifyCliError(`${res.stdout}\n${res.stderr}`);
  const parsed = parseJsonLine(res.stdout);
  if (parsed?.status === 'SUCCESS') return 'submitted';
  throw classifyCliError(`${res.stdout}\n${res.stderr}`);
}
