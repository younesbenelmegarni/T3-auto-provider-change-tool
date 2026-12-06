import { access, mkdtemp, open, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { T3Client, type T3Connection } from '@/t3-client.ts';
import type { AntigravityWindowConfig, WindowConfig } from '@/policy.ts';
import type { LogEntry, ProviderSnapshot } from '@/protocol.ts';
import {
  DEFAULT_ANTIGRAVITY_WINDOWS,
  activateAntigravityReset,
  antigravityProfile,
  pickAntigravityActivationModel,
  type AntigravityWindowFamily,
} from './antigravity-activation';
import { activateCodexReset, codexProfile } from './codex-activation';
import { Scheduler } from './scheduler';
import { StateStore } from './store';
import { T3WindowSource } from './t3-provider';
import { serveWebhook } from './webhook';

type Settings = T3Connection & {
  usageMaxAgeSeconds: number;
  codexWindows?: WindowConfig | null;
  antigravityWindows?: AntigravityWindowConfig | null;
};

export async function startCodexWindows(config: Settings, stateDir: string, log: (entry: LogEntry) => void) {
  const codexCfg = config.codexWindows ?? null;
  const agyCfg = config.antigravityWindows ?? null;
  if (!codexCfg && !agyCfg) throw new Error('At least one window monitor (codexWindows or antigravityWindows) must be configured.');

  const webhookPort = codexCfg?.webhookPort ?? agyCfg?.webhookPort;
  const webhookTokenFile = codexCfg?.webhookTokenFile ?? agyCfg?.webhookTokenFile;
  const token = webhookTokenFile ? await readWebhookToken(webhookTokenFile) : null;

  const codexBinary = codexCfg?.activateOnReset ? codexCfg.codexBinary ?? Bun.which('codex') : null;
  if (codexCfg?.activateOnReset && !codexBinary) throw new Error('Codex activation requires codexBinary or codex on PATH.');
  if (codexBinary) await access(codexBinary, constants.X_OK);

  const agyActivate = Boolean(agyCfg?.activateOnReset);
  if (agyActivate && agyCfg?.antigravityBinary) await access(agyCfg.antigravityBinary, constants.X_OK);
  const agyFamilies: AntigravityWindowFamily[] = agyCfg?.windows ?? DEFAULT_ANTIGRAVITY_WINDOWS;

  const store = new StateStore(join(stateDir, 'codex-windows.sqlite'));
  let activationCwd: string | undefined;
  try {
    const needsCwd = Boolean(codexBinary || agyActivate);
    const cwd = needsCwd ? await mkdtemp(join(tmpdir(), 't3-window-activation-')) : undefined;
    activationCwd = cwd;
    let stopping = false;
    let activationQueue = Promise.resolve();
    const serialize = <T>(run: () => Promise<T>): Promise<T> => {
      const next = activationQueue.then(run, run);
      activationQueue = next.then(() => undefined, () => undefined);
      return next;
    };

    const activateCodex = codexBinary && cwd
      ? (id: string, accountKey: string, resetAt: number, claim: () => boolean) => serialize(async () => {
          if (stopping || store.hasResetAttempt(accountKey, resetAt, Date.now())) return 'already-attempted' as const;
          const profile = await codexProfile(config.t3Home, id, codexBinary);
          return activateCodexReset(profile, cwd, accountKey, resetAt, claim);
        })
      : undefined;

    const activateAgy = agyActivate && cwd
      ? (
          id: string,
          family: AntigravityWindowFamily,
          provider: ProviderSnapshot | undefined,
          accountKey: string,
          resetAt: number,
          claim: () => boolean,
        ) => serialize(async () => {
          if (stopping || store.hasResetAttempt(accountKey, resetAt, Date.now())) return 'already-attempted' as const;
          const model = pickAntigravityActivationModel(provider?.models, family);
          if (!model) return 'quota-blocked' as const;
          const profile = await antigravityProfile(config.t3Home, id, agyCfg?.antigravityBinary);
          return activateAntigravityReset(profile, cwd, family, model, resetAt, claim);
        })
      : undefined;

    const source = new T3WindowSource(
      () => new T3Client({ t3Home: config.t3Home, t3Command: config.t3Command, writable: false }),
      config.usageMaxAgeSeconds * 1000,
      Date.now,
      activateCodex,
      activateAgy,
    );

    const staticProviders = [
      ...(codexCfg?.providerIds ?? []).map(id => source.provider(id)),
      ...(agyCfg?.providerIds ?? []).flatMap(id => agyFamilies.map(family => source.antigravityProvider(id, family))),
    ];
    const autoDiscoverAgy = Boolean(agyCfg && (!agyCfg.providerIds || agyCfg.providerIds.length === 0));
    const discover = autoDiscoverAgy
      ? async () => {
          const ids = await source.enabledAntigravityIds();
          return ids.flatMap(id => agyFamilies.map(family => source.antigravityProvider(id, family)));
        }
      : undefined;

    const scheduler = new Scheduler(
      staticProviders,
      store,
      (provider, outcome) => {
        const event = provider.includes(':') ? 'antigravity-window' : 'codex-window';
        log({ event, provider, outcome });
      },
      Date.now,
      discover,
    );

    const server = token !== null && webhookPort !== undefined ? serveWebhook(scheduler, token, webhookPort) : undefined;
    scheduler.start();
    log({
      event: 'codex-window-listening',
      port: webhookPort ?? null,
      activateOnReset: Boolean(activateCodex),
      antigravityActivateOnReset: Boolean(activateAgy),
    });
    return async () => {
      stopping = true;
      try {
        await server?.stop(true);
        await scheduler.stop();
        await source.close();
      } finally {
        store.close();
        if (cwd) await rm(cwd, { recursive: true, force: true });
      }
    };
  } catch (error) {
    store.close();
    if (activationCwd) await rm(activationCwd, { recursive: true, force: true });
    throw error;
  }
}

async function readWebhookToken(path: string): Promise<string> {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 1024) {
      throw new Error('The Codex window webhook token must be stored in a private regular file.');
    }
    return (await file.readFile('utf8')).trim();
  } finally {
    await file.close();
  }
}
