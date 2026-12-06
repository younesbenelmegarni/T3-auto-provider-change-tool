import { ProviderFailure, WINDOW_MS, WINDOW_SAMPLE_INTERVAL_MS, showsFullWindow, type ActiveWindow, type InactiveWindow, type Provider, type ResetCandidate, type ResetActivationResult, type WindowStatus } from "./provider";
import type { StateStore } from "./store";

const CHECK_INTERVAL_MS = 60_000;
const MAX_BACKOFF_MS = 10 * 60_000;

export type SchedulerLog = (provider: string, outcome: string) => void;

export class Scheduler {
  private readonly providers: Map<string, Provider>;
  private readonly zeroUsageSamples = new Map<string, { resetsAt: number; checkedAt: number }>();
  private readonly inFlightChecks = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(
    providers: Provider[],
    private readonly store: StateStore,
    private readonly log: SchedulerLog,
    private readonly now = Date.now,
    private readonly discoverProviders?: () => Promise<Provider[]>,
  ) {
    this.providers = new Map(providers.map((provider) => [provider.id, provider]));
    if (this.providers.size !== providers.length) throw new Error("Duplicate provider ID");
  }

  hasProvider(id: string): boolean {
    if (this.providers.has(id)) return true;
    const prefix = `${id}:`;
    for (const key of this.providers.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  start(intervalMs = CHECK_INTERVAL_MS): void {
    if (this.stopped || this.timer !== undefined) return;
    this.timer = setInterval(() => void this.check(), intervalMs);
    void this.check();
  }

  async check(id?: string): Promise<void> {
    if (this.stopped) return;
    if (this.discoverProviders) {
      try {
        for (const discovered of await this.discoverProviders()) {
          if (!this.providers.has(discovered.id)) this.providers.set(discovered.id, discovered);
        }
      } catch {
        // Discovery errors do not stop checks of already-known providers.
      }
    }
    const providers = id === undefined
      ? [...this.providers.values()]
      : [...this.providers.values()].filter((p) => p.id === id || p.id.startsWith(`${id}:`));
    const checks: Promise<void>[] = [];
    for (const provider of providers) {
      if (provider?.enabled) checks.push(this.checkProvider(provider));
    }
    await Promise.all(checks);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await Promise.all(this.inFlightChecks.values());
  }

  private checkProvider(provider: Provider): Promise<void> {
    const { id } = provider;
    const inFlight = this.inFlightChecks.get(id);
    if (inFlight) return inFlight;

    const check = Promise.resolve()
      .then(() => this.checkWindow(provider))
      .catch(() => { this.log(id, "scheduler-error"); })
      .finally(() => this.inFlightChecks.delete(id));
    this.inFlightChecks.set(id, check);
    return check;
  }

  private async checkWindow(provider: Provider): Promise<void> {
    const { id } = provider;
    if ((this.store.readCheck(id)?.retryAt ?? 0) > this.now()) return;

    const status = await this.readWindow(provider);
    if (!status) return;

    switch (status.kind) {
      case "active":
        if (status.resetsAt > this.now()) {
          if (this.recordCountdown(id, status)) return;
          const account = status.account;
          if (account?.probeFullWindow) {
            await this.activateAfterReset(provider, {
              kind: "reset-candidate",
              accountKey: account.key,
              checkedAt: account.checkedAt,
              allowInitialActivation: account.allowInitialActivation,
            });
            return;
          }
        }
        this.recordOutcome(id, "inactive-state-unavailable");
        return;
      case "unknown":
        this.recordOutcome(id, status.reason);
        return;
      case "inactive":
        await this.activateWindow(provider, status);
        return;
      case "reset-candidate":
        await this.activateAfterReset(provider, status);
    }
  }

  private async activateWindow(provider: Provider, status: InactiveWindow): Promise<void> {
    const { id } = provider;
    const { cycleId, durationMs, quotaAllowsActivation } = status;
    if (durationMs !== WINDOW_MS || !cycleId) {
      this.recordOutcome(id, "inactive-state-unavailable");
      return;
    }
    if (quotaAllowsActivation !== true || !provider.activate) {
      this.recordOutcome(id, quotaAllowsActivation ? "activation-unavailable" : "quota-blocked");
      return;
    }
    if (this.stopped) return;
    if (!this.store.claim(id, cycleId)) {
      this.recordOutcome(id, "awaiting-countdown");
      return;
    }

    let result;
    try {
      result = await provider.activate(cycleId, "Hello");
    } catch (error) {
      this.log(id, "submission-unconfirmed");
      this.defer(id, error);
      return;
    }
    if (result.kind === "rejected") {
      this.defer(id, result.failure, cycleId);
      return;
    }

    this.recordOutcome(id, "awaiting-countdown");
    const updated = await this.readWindow(provider);
    if (updated?.kind === "active" && updated.resetsAt > this.now()) {
      this.recordCountdown(id, updated);
    }
  }

  private async activateAfterReset(provider: Provider, candidate: ResetCandidate): Promise<void> {
    const { id } = provider;
    const { accountKey, checkedAt, allowInitialActivation = false } = candidate;
    const observed = this.store.lastObservedReset(accountKey);
    const resetAt = observed ?? (allowInitialActivation ? 0 : undefined);
    if (resetAt === undefined || resetAt > checkedAt || !provider.activateAfterReset) {
      this.recordOutcome(id, "inactive-state-unavailable");
      return;
    }
    if (this.store.hasResetAttempt(accountKey, resetAt, checkedAt)) {
      this.recordOutcome(id, "awaiting-countdown");
      return;
    }
    if (this.stopped) return;

    let claimed = false;
    let result: ResetActivationResult;
    try {
      result = await provider.activateAfterReset(accountKey, resetAt, () => {
        if (this.stopped) return false;
        claimed = this.store.claimReset(accountKey, resetAt, this.now(), checkedAt, allowInitialActivation);
        return claimed;
      });
    } catch (error) {
      if (claimed) this.log(id, "submission-unconfirmed");
      this.defer(id, error);
      return;
    }
    if (result !== "submitted") {
      this.recordOutcome(id, result === "already-attempted" ? "awaiting-countdown" : result);
      return;
    }

    this.store.markResetSubmitted(accountKey, resetAt);
    this.recordOutcome(id, "awaiting-countdown");
    const updated = await this.readWindow(provider);
    if (updated?.kind === "active" && updated.resetsAt > this.now()) this.recordCountdown(id, updated);
  }

  private async readWindow(provider: Provider): Promise<WindowStatus | undefined> {
    try {
      return await provider.readWindow();
    } catch (error) {
      this.defer(provider.id, error);
    }
  }

  private recordCountdown(id: string, status: ActiveWindow): boolean {
    if (status.cycleId && this.store.verify(id, status.cycleId)) {
      this.log(id, "countdown-verified");
    }
    if (status.account) {
      const { key, checkedAt, usageObserved, probeFullWindow } = status.account;
      let confirmedFixed = false;
      if (usageObserved) this.zeroUsageSamples.delete(key);
      else {
        // A zero-usage timer must hold still across fresh readings before it can verify a send.
        const previous = this.zeroUsageSamples.get(key);
        const elapsed = previous ? checkedAt - previous.checkedAt : -1;
        const delta = previous ? Math.abs(status.resetsAt - previous.resetsAt) : Infinity;
        const maxJitter = elapsed >= WINDOW_SAMPLE_INTERVAL_MS
          ? Math.min(2000, Math.floor(elapsed / 3))
          : 1000;
        if (!previous || elapsed < 0 || delta > maxJitter) {
          this.zeroUsageSamples.set(key, { resetsAt: status.resetsAt, checkedAt });
          return false;
        }
        if (elapsed < WINDOW_SAMPLE_INTERVAL_MS) return false;
        confirmedFixed = !probeFullWindow && !showsFullWindow(status.resetsAt, checkedAt);
      }
      const countdown = this.store.observeActiveReset(key, status.resetsAt, checkedAt, usageObserved, confirmedFixed);
      if (countdown === "verified") this.log(id, "countdown-verified");
      if (countdown === "unconfirmed") return false;
    }
    this.recordOutcome(id, "active");
    return true;
  }

  private recordOutcome(id: string, outcome: string): void {
    const prior = this.store.readCheck(id);
    if (prior?.outcome === outcome && prior.failures === 0) return;
    this.store.recordCheck(id, { outcome, failures: 0, retryAt: 0 });
    if (prior?.outcome !== outcome) this.log(id, outcome);
  }

  private defer(id: string, error: unknown, rejectedCycle?: string): void {
    const failure = error instanceof ProviderFailure ? error : new ProviderFailure("unavailable");
    const failures = Math.min((this.store.readCheck(id)?.failures ?? 0) + 1, 7);
    const delay = Math.min(MAX_BACKOFF_MS, CHECK_INTERVAL_MS * 2 ** (failures - 1));
    const outcome = failure.kind;
    const retryAt = this.now() + Math.max(delay, failure.retryAfterMs);
    const check = { outcome, failures, retryAt };
    if (rejectedCycle === undefined) this.store.recordCheck(id, check);
    else this.store.retryRejected(id, rejectedCycle, check);
    this.log(id, outcome);
  }
}
