import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import {
  isElectronBuilderDirectoryPackage,
  UpdaterService,
  type GenericFeedOptions,
} from './updater-service';
import type { GitHubReleaseResolution } from './github-release-resolver';

class FakeUpdaterAdapter extends EventEmitter {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  allowDowngrade = true;
  currentVersion = { version: '0.1.0' };
  checkForUpdatesCalls = 0;
  downloadUpdateCalls = 0;
  feedCalls: GenericFeedOptions[] = [];
  quitAndInstallCalls: Array<[boolean | undefined, boolean | undefined]> = [];
  nextVersion = '0.1.1';

  setFeedURL(options: GenericFeedOptions): void {
    this.feedCalls.push(options);
  }

  async checkForUpdates(): Promise<void> {
    this.checkForUpdatesCalls += 1;
    this.emit('checking-for-update');
    this.emit('update-available', { version: this.nextVersion });
    if (this.autoDownload) {
      await this.downloadUpdate();
    }
  }

  async downloadUpdate(): Promise<void> {
    this.downloadUpdateCalls += 1;
    this.emit('download-progress', { percent: 40 });
    this.emit('update-downloaded', { version: this.nextVersion });
  }

  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void {
    this.quitAndInstallCalls.push([isSilent, isForceRunAfter]);
    this.emit('quit-and-install');
  }
}

class MissingConfigUpdaterAdapter extends FakeUpdaterAdapter {
  async checkForUpdates(): Promise<void> {
    this.checkForUpdatesCalls += 1;
    const error = new Error(
      "ENOENT: no such file or directory, open 'F:\\release\\win-unpacked\\resources\\app-update.yml'",
    );
    this.emit('error', error);
    throw error;
  }
}

class RejectingUpdaterAdapter extends FakeUpdaterAdapter {
  constructor(private readonly failure: Error) {
    super();
  }

  async checkForUpdates(): Promise<void> {
    this.checkForUpdatesCalls += 1;
    this.emit('checking-for-update');
    this.emit('error', this.failure);
    throw this.failure;
  }
}

function installedService(adapter: FakeUpdaterAdapter): UpdaterService {
  return new UpdaterService({
    adapter,
    appVersion: '1.14.0-beta.70',
    packaged: true,
    mockMode: false,
    directoryPackage: false,
    updateConfigAvailable: true,
  });
}

describe('UpdaterService', () => {
  it('does not bind, check, download or install when the runtime profile disables updates', async () => {
    const adapter = new FakeUpdaterAdapter();
    const service = new UpdaterService({
      adapter,
      appVersion: '0.1.0',
      packaged: true,
      mockMode: false,
      enabled: false,
    });

    await service.check();
    await service.download();
    service.quitAndInstall();

    expect(adapter.autoDownload).toBe(false);
    expect(adapter.autoInstallOnAppQuit).toBe(false);
    expect(adapter.checkForUpdatesCalls).toBe(0);
    expect(adapter.downloadUpdateCalls).toBe(0);
    expect(adapter.quitAndInstallCalls).toEqual([]);
    expect(service.getState()).toMatchObject({ state: 'idle', version: '0.1.0' });
  });

  it('downloads installed-package updates in the background and installs them on normal quit', async () => {
    const adapter = new FakeUpdaterAdapter();
    const service = new UpdaterService({
      adapter,
      appVersion: '0.1.0',
      packaged: true,
      mockMode: false,
    });

    expect(adapter.autoDownload).toBe(true);
    expect(adapter.autoInstallOnAppQuit).toBe(true);

    await service.check();

    expect(adapter.autoDownload).toBe(true);
    expect(adapter.autoInstallOnAppQuit).toBe(true);
    expect(adapter.downloadUpdateCalls).toBe(1);
    expect(service.getState()).toMatchObject({
      state: 'downloaded',
      availableVersion: '0.1.1',
      progress: 100,
    });
  });

  it('detects electron-builder directory packages without matching installed app paths', () => {
    expect(isElectronBuilderDirectoryPackage(
      'F:\\repo\\apps\\desktop\\release\\win-unpacked\\Izzi AI.exe',
      'F:\\repo\\apps\\desktop\\release\\win-unpacked\\resources',
    )).toBe(true);
    expect(isElectronBuilderDirectoryPackage(
      '/repo/apps/desktop/release/linux-unpacked/izzi-ai',
      '/repo/apps/desktop/release/linux-unpacked/resources',
    )).toBe(true);
    expect(isElectronBuilderDirectoryPackage(
      '/repo/apps/desktop/release/mac-arm64/Izzi AI.app/Contents/MacOS/Izzi AI',
      '/repo/apps/desktop/release/mac-arm64/Izzi AI.app/Contents/Resources',
    )).toBe(true);
    expect(isElectronBuilderDirectoryPackage(
      'C:\\Program Files\\Izzi AI\\Izzi AI.exe',
      'C:\\Program Files\\Izzi AI\\resources',
    )).toBe(false);
    expect(isElectronBuilderDirectoryPackage(
      '/Applications/Izzi AI.app/Contents/MacOS/Izzi AI',
      '/Applications/Izzi AI.app/Contents/Resources',
    )).toBe(false);
    expect(isElectronBuilderDirectoryPackage(
      '/Users/demo/Desktop/Izzi AI.app/Contents/MacOS/Izzi AI',
      '/Users/demo/Desktop/Izzi AI.app/Contents/Resources',
    )).toBe(false);
  });

  it('skips update checks for a directory package that has no update config', async () => {
    const adapter = new MissingConfigUpdaterAdapter();
    const service = new UpdaterService({
      adapter,
      appVersion: '0.1.0',
      packaged: true,
      mockMode: false,
      directoryPackage: true,
      updateConfigAvailable: false,
    });

    await service.check();

    expect(adapter.checkForUpdatesCalls).toBe(0);
    expect(service.getState()).toMatchObject({
      state: 'idle',
      version: '0.1.0',
    });
    expect(service.getState().error).toBeUndefined();
  });

  it('keeps an installed-package config failure actionable without exposing its local path', async () => {
    const adapter = new MissingConfigUpdaterAdapter();
    const service = new UpdaterService({
      adapter,
      appVersion: '0.1.0',
      packaged: true,
      mockMode: false,
      directoryPackage: false,
      updateConfigAvailable: false,
    });

    await service.check();

    expect(adapter.checkForUpdatesCalls).toBe(1);
    expect(service.getState()).toMatchObject({
      state: 'error',
      version: '0.1.0',
      error: 'Desktop update configuration is unavailable.',
    });
    expect(service.getState().error).not.toContain('F:\\');
  });

  it('reports up to date when the newest release tag has no update manifest yet', async () => {
    const missingManifest = Object.assign(
      new Error('Cannot find latest.yml in the latest release artifacts (https://github.com/kentzu213/izzi-ai/releases/download/v1.14.0-beta.71/latest.yml): HttpError: 404'),
      { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' },
    );
    const adapter = new RejectingUpdaterAdapter(missingManifest);
    const service = installedService(adapter);

    await service.check();

    const state = service.getState();
    expect(adapter.checkForUpdatesCalls).toBe(1);
    expect(state).toMatchObject({ state: 'idle', version: '1.14.0-beta.70' });
    expect(state.error).toBeUndefined();
    expect(state.checkedAt).toEqual(expect.any(String));
  });

  it('recognises a missing channel manifest by message when the error has no code', async () => {
    const adapter = new RejectingUpdaterAdapter(new Error('Cannot find beta.yml in the latest release artifacts: HttpError: 404'));
    const service = installedService(adapter);

    await service.check();

    expect(service.getState().state).toBe('idle');
  });

  it('keeps a real network failure as an error', async () => {
    const adapter = new RejectingUpdaterAdapter(new Error('net::ERR_INTERNET_DISCONNECTED'));
    const service = installedService(adapter);

    await service.check();

    expect(service.getState()).toMatchObject({ state: 'error', error: 'net::ERR_INTERNET_DISCONNECTED' });
  });

  it('tracks updater adapter state transitions', async () => {
    const adapter = new FakeUpdaterAdapter();
    const service = new UpdaterService({
      adapter,
      appVersion: '0.1.0',
      packaged: true,
      mockMode: false,
    });

    adapter.emit('checking-for-update');
    adapter.emit('update-available', { version: '0.1.1' });
    expect(service.getState()).toMatchObject({
      state: 'available',
      version: '0.1.0',
      availableVersion: '0.1.1',
    });

    await service.download();
    expect(service.getState()).toMatchObject({
      state: 'downloaded',
      availableVersion: '0.1.1',
      progress: 100,
    });
  });

  it('simulates deterministic update flow in mock mode', async () => {
    const service = new UpdaterService({
      appVersion: '0.4.0',
      packaged: false,
      mockMode: true,
    });

    await service.check();
    expect(service.getState()).toMatchObject({
      state: 'available',
      version: '0.4.0',
      availableVersion: '0.4.1',
    });

    await service.download();
    expect(service.getState()).toMatchObject({
      state: 'downloaded',
      availableVersion: '0.4.1',
      progress: 100,
    });
  });

  it('installs a downloaded update silently and relaunches the app', async () => {
    const adapter = new FakeUpdaterAdapter();
    const service = new UpdaterService({
      adapter,
      appVersion: '0.1.0',
      packaged: true,
      mockMode: false,
    });

    await service.check();
    await service.download();
    service.quitAndInstall();

    expect(adapter.quitAndInstallCalls).toEqual([[true, true]]);
  });

  it('pins feedURL to the highest published GitHub tag via resolver, enforces allowDowngrade=false, and skips head-of-line drafts', async () => {
    const adapter = new FakeUpdaterAdapter();
    adapter.nextVersion = '1.14.0-beta.142';
    const resolveRelease = vi.fn(async (): Promise<GitHubReleaseResolution> => ({
      status: 'update_available',
      tag: 'v1.14.0-beta.142',
      version: '1.14.0-beta.142',
      feedUrl: 'https://github.com/kentzu213/izzi-ai/releases/download/v1.14.0-beta.142/',
      source: 'github_api',
      skippedIncompleteNewerCount: 1,
    }));

    const service = new UpdaterService({
      adapter,
      appVersion: '1.14.0-beta.141',
      packaged: true,
      mockMode: false,
      directoryPackage: false,
      updateConfigAvailable: true,
      githubConfig: { owner: 'kentzu213', repo: 'izzi-ai' },
      resolveRelease,
      draftRetryDelayMs: 60_000,
    });

    await service.check();
    service.stop();

    expect(resolveRelease).toHaveBeenCalledTimes(1);
    expect(adapter.feedCalls).toEqual([
      {
        provider: 'generic',
        url: 'https://github.com/kentzu213/izzi-ai/releases/download/v1.14.0-beta.142/',
        channel: 'latest',
        useMultipleRangeRequest: false,
      },
    ]);
    expect(adapter.allowDowngrade).toBe(false);
    expect(service.getState()).toMatchObject({
      state: 'downloaded',
      availableVersion: '1.14.0-beta.142',
      progress: 100,
    });
  });

  it('preserves downloaded state without overwriting a ready installer when Settings navigation re-checks', async () => {
    const adapter = new FakeUpdaterAdapter();
    adapter.nextVersion = '1.14.0-beta.142';
    const resolveRelease = vi.fn().mockResolvedValue({
      status: 'update_available',
      tag: 'v1.14.0-beta.142',
      version: '1.14.0-beta.142',
      feedUrl: 'https://github.com/kentzu213/izzi-ai/releases/download/v1.14.0-beta.142/',
      source: 'github_api',
      skippedIncompleteNewerCount: 0,
    } satisfies GitHubReleaseResolution);

    const service = new UpdaterService({
      adapter,
      appVersion: '1.14.0-beta.141',
      packaged: true,
      mockMode: false,
      directoryPackage: false,
      updateConfigAvailable: true,
      githubConfig: { owner: 'kentzu213', repo: 'izzi-ai' },
      resolveRelease,
    });

    await service.check();
    expect(service.getState()).toMatchObject({ state: 'downloaded', availableVersion: '1.14.0-beta.142', progress: 100 });

    // Navigating to Settings triggers check() again; must preserve ready installer without starting a destructive overwrite.
    await service.check();
    expect(adapter.checkForUpdatesCalls).toBe(1);
    expect(resolveRelease).toHaveBeenCalledTimes(1);
    expect(service.getState()).toMatchObject({ state: 'downloaded', availableVersion: '1.14.0-beta.142', progress: 100 });
  });

  it('deduplicates concurrent check() calls and never clobbers an active download', async () => {
    let finishCheck!: () => void;
    class SlowAdapter extends FakeUpdaterAdapter {
      async checkForUpdates(): Promise<void> {
        this.checkForUpdatesCalls += 1;
        this.emit('checking-for-update');
        await new Promise<void>((resolve) => {
          finishCheck = resolve;
        });
        this.emit('update-available', { version: '1.14.0-beta.142' });
        this.emit('download-progress', { percent: 55 });
      }
    }

    const adapter = new SlowAdapter();
    const service = installedService(adapter);

    const first = service.check();
    const second = service.check();
    finishCheck();
    await Promise.all([first, second]);

    expect(adapter.checkForUpdatesCalls).toBe(1);
    expect(service.getState()).toMatchObject({ state: 'downloading', progress: 55 });

    // A check while actively downloading must be ignored.
    await service.check();
    expect(adapter.checkForUpdatesCalls).toBe(1);
    expect(service.getState()).toMatchObject({ state: 'downloading', progress: 55 });
  });

  it('catches download() failures cleanly and recovers from error state via check() when metadata was not prepared', async () => {
    class FailingDownloadAdapter extends FakeUpdaterAdapter {
      async downloadUpdate(): Promise<void> {
        this.downloadUpdateCalls += 1;
        throw new Error('net::ERR_CONNECTION_RESET');
      }
    }

    const adapter = new FailingDownloadAdapter();
    const service = installedService(adapter);

    // Simulate an update being found manually, then download failing.
    adapter.emit('update-available', { version: '1.14.0-beta.142' });
    await expect(service.download()).resolves.toBeUndefined();
    expect(service.getState()).toMatchObject({
      state: 'error',
      error: 'net::ERR_CONNECTION_RESET',
    });

    // If an error occurred before update-available (no prepared metadata), download() falls back to check().
    const recoverAdapter = new FakeUpdaterAdapter();
    const recoverService = installedService(recoverAdapter);
    recoverAdapter.emit('error', new Error('net::ERR_TIMED_OUT'));
    expect(recoverService.getState().state).toBe('error');

    await recoverService.download();
    expect(recoverAdapter.checkForUpdatesCalls).toBe(1);
    expect(recoverService.getState().state).toBe('downloaded');
  });

  it('caps draft retries at maxDraftRetryAttempts, recovers cleanly from resolver/setFeedURL throws, and stops all timers on stop()', async () => {
    vi.useFakeTimers();
    try {
      const adapter = new FakeUpdaterAdapter();
      const resolveRelease = vi.fn(async (): Promise<GitHubReleaseResolution> => ({
        status: 'up_to_date',
        latestTag: 'v1.14.0-beta.142',
        latestVersion: '1.14.0-beta.142',
        source: 'github_api',
        skippedIncompleteNewerCount: 1,
      }));
      const service = new UpdaterService({
        adapter,
        appVersion: '1.14.0-beta.142',
        packaged: true,
        mockMode: false,
        directoryPackage: false,
        updateConfigAvailable: true,
        githubConfig: { owner: 'kentzu213', repo: 'izzi-ai' },
        resolveRelease,
        draftRetryDelayMs: 5_000,
        maxDraftRetryAttempts: 2,
      });

      await service.check();
      expect(resolveRelease).toHaveBeenCalledTimes(1);

      // Draft retry fires twice (maxDraftRetryAttempts=2), then stops instead of polling forever.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(resolveRelease).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(resolveRelease).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(resolveRelease).toHaveBeenCalledTimes(3);

      // Periodic timer runs and stops cleanly.
      service.startPeriodicChecks(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(resolveRelease).toHaveBeenCalledTimes(4);
      service.stop();
      await vi.advanceTimersByTimeAsync(180_000);
      expect(resolveRelease).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }

    // Thrown error from resolveRelease or setFeedURL never leaves state stuck at 'checking'.
    const throwingAdapter = new FakeUpdaterAdapter();
    const throwingService = new UpdaterService({
      adapter: throwingAdapter,
      appVersion: '1.14.0-beta.141',
      packaged: true,
      mockMode: false,
      directoryPackage: false,
      updateConfigAvailable: true,
      githubConfig: { owner: 'kentzu213', repo: 'izzi-ai' },
      resolveRelease: vi.fn(async () => {
        throw new Error('unexpected resolver failure');
      }),
    });
    await expect(throwingService.check()).resolves.toBeUndefined();
    expect(throwingService.getState()).toMatchObject({
      state: 'error',
      error: 'unexpected resolver failure',
    });
  });

  it('surfaces resolved availableVersion immediately, avoids premature downloadUpdate, and preserves availableVersion on transient adapter failure', async () => {
    let releaseAdapter!: () => void;
    const missingManifestAfterResolve = Object.assign(
      new Error('Cannot find latest.yml in the latest release artifacts: HttpError: 404'),
      { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' },
    );

    class DeferredFailingAdapter extends FakeUpdaterAdapter {
      async checkForUpdates(): Promise<void> {
        this.checkForUpdatesCalls += 1;
        this.emit('checking-for-update');
        await new Promise<void>((resolve) => {
          releaseAdapter = resolve;
        });
        this.emit('error', missingManifestAfterResolve);
        throw missingManifestAfterResolve;
      }
    }

    const adapter = new DeferredFailingAdapter();
    const service = new UpdaterService({
      adapter,
      appVersion: '1.14.0-beta.143',
      packaged: true,
      mockMode: false,
      directoryPackage: false,
      updateConfigAvailable: true,
      githubConfig: { owner: 'kentzu213', repo: 'izzi-ai' },
      resolveRelease: vi.fn(async (): Promise<GitHubReleaseResolution> => ({
        status: 'update_available',
        tag: 'v1.14.0-beta.146',
        version: '1.14.0-beta.146',
        feedUrl: 'https://github.com/kentzu213/izzi-ai/releases/download/v1.14.0-beta.146/',
        source: 'github_api',
        skippedIncompleteNewerCount: 1,
      })),
    });

    const states: Array<{ state: string; availableVersion?: string }> = [];
    service.on('state-changed', (next) => {
      states.push({ state: next.state, availableVersion: next.availableVersion });
    });

    const checkPromise = service.check();
    // Wait a microtask tick so resolveRelease completes and adapter.checkForUpdates() starts.
    await Promise.resolve();
    await Promise.resolve();

    // Even after adapter emitted 'checking-for-update', Settings immediately sees state='available' + availableVersion.
    expect(service.getState()).toMatchObject({
      state: 'available',
      version: '1.14.0-beta.143',
      availableVersion: '1.14.0-beta.146',
    });

    // Clicking Download while checkForUpdates is still in-flight awaits check instead of calling downloadUpdate() prematurely.
    const downloadPromise = service.download();
    expect(adapter.downloadUpdateCalls).toBe(0);

    releaseAdapter();
    await Promise.all([checkPromise, downloadPromise]);

    expect(adapter.downloadUpdateCalls).toBe(0);
    // Transient manifest fetch failure does NOT wipe out the already-resolved availableVersion back to idle.
    expect(service.getState()).toMatchObject({
      state: 'error',
      version: '1.14.0-beta.143',
      availableVersion: '1.14.0-beta.146',
    });
    expect(states).toContainEqual({ state: 'available', availableVersion: '1.14.0-beta.146' });
  });
});
