import { EventEmitter } from 'events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, net } from 'electron';
import { autoUpdater } from 'electron-updater';
import {
  parseGitHubUpdateConfig,
  resolveLatestPublishedGitHubRelease,
  type GitHubReleaseResolution,
  type GitHubUpdateConfig,
  type ResolveGitHubReleaseOptions,
} from './github-release-resolver';
import type { DesktopUpdaterState } from './types';

export interface GenericFeedOptions {
  provider: 'generic';
  url: string;
  channel?: string;
  useMultipleRangeRequest?: boolean;
}

interface CheckForUpdatesResultLike {
  downloadPromise?: Promise<unknown> | null;
}

interface UpdaterLike extends EventEmitter {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade?: boolean;
  currentVersion?: { version: string };
  setFeedURL?(options: GenericFeedOptions): void;
  checkForUpdates(): Promise<CheckForUpdatesResultLike | unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

interface UpdaterServiceOptions {
  adapter?: UpdaterLike;
  appVersion?: string;
  packaged?: boolean;
  mockMode?: boolean;
  directoryPackage?: boolean;
  updateConfigAvailable?: boolean;
  enabled?: boolean;
  githubConfig?: GitHubUpdateConfig | null;
  resolveRelease?: (options: ResolveGitHubReleaseOptions) => Promise<GitHubReleaseResolution>;
  platform?: NodeJS.Platform;
  arch?: string;
  draftRetryDelayMs?: number;
  maxDraftRetryAttempts?: number;
}

const DEFAULT_PERIODIC_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_DRAFT_RETRY_DELAY_MS = 3 * 60 * 1000;
const DEFAULT_MAX_DRAFT_RETRY_ATTEMPTS = 3;

function isTruthy(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

function pathSegments(value: string): string[] {
  return value
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
}

export function isElectronBuilderDirectoryPackage(execPath: string, resourcesPath: string): boolean {
  const resourceSegments = pathSegments(resourcesPath);
  if (resourceSegments.some((segment) => /^(?:win|linux)-unpacked$/.test(segment))) {
    return true;
  }

  const executableSegments = pathSegments(execPath);
  const appBundleIndex = executableSegments.findIndex((segment) => segment.endsWith('.app'));
  if (appBundleIndex < 2) {
    return false;
  }

  return executableSegments[appBundleIndex - 2] === 'release'
    && /^mac(?:-[a-z0-9_-]+)?$/.test(executableSegments[appBundleIndex - 1]);
}

function updaterErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/\bENOENT\b/i.test(message) && /(?:dev-)?app-update\.yml/i.test(message)) {
    return 'Desktop update configuration is unavailable.';
  }
  return message;
}

const NO_PUBLISHED_UPDATE_CODES = new Set([
  'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
  'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
  'ERR_UPDATER_LATEST_VERSION_NOT_FOUND',
]);

// The newest release tag has no update manifest yet (a release still being published, or a tag
// without assets). Nothing newer is installable, so this is "up to date", not a failure.
export function isNoPublishedUpdateError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && NO_PUBLISHED_UPDATE_CODES.has(code)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /Cannot find (?:latest|beta|alpha)[\w-]*\.yml/i.test(message) || /No published versions/i.test(message);
}

function bumpPatch(version: string): string {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    return `${version}-next`;
  }

  const [, major, minor, patch] = match;
  return `${major}.${minor}.${Number(patch) + 1}`;
}

function cloneState(state: DesktopUpdaterState): DesktopUpdaterState {
  return { ...state };
}

function readPackagedGitHubConfig(resourcesPath: string): GitHubUpdateConfig | null {
  if (!resourcesPath) return null;
  const configPath = join(resourcesPath, 'app-update.yml');
  if (!existsSync(configPath)) return null;
  try {
    return parseGitHubUpdateConfig(readFileSync(configPath, 'utf8'));
  } catch {
    return null;
  }
}

function resolveRuntimeFetch(): typeof fetch {
  // Prefer Electron's Chromium network stack (respects Windows system proxy & OS cert store)
  // when available at runtime, falling back to Node global fetch in unit tests.
  if (typeof net?.fetch === 'function') {
    return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      net.fetch(input as Parameters<typeof net.fetch>[0], init as Parameters<typeof net.fetch>[1])
    ) as typeof fetch;
  }
  return globalThis.fetch;
}

export class UpdaterService extends EventEmitter {
  private readonly adapter?: UpdaterLike;
  private readonly appVersion: string;
  private readonly mockMode: boolean;
  private readonly packaged: boolean;
  private readonly updateChecksEnabled: boolean;
  private readonly enabled: boolean;
  private readonly githubConfig: GitHubUpdateConfig | null;
  private readonly resolveRelease: (options: ResolveGitHubReleaseOptions) => Promise<GitHubReleaseResolution>;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly draftRetryDelayMs: number;
  private readonly maxDraftRetryAttempts: number;
  private state: DesktopUpdaterState;
  private checkInFlight: Promise<void> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private draftRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private draftRetryBaselineVersion: string | null = null;
  private draftRetryAttempts = 0;
  private hasPreparedUpdateInfo = false;

  constructor(options?: UpdaterServiceOptions) {
    super();

    this.appVersion = options?.appVersion ?? app.getVersion();
    this.packaged = options?.packaged ?? app.isPackaged;
    this.mockMode = options?.mockMode ?? isTruthy(process.env.OPENCLAW_MOCK_UPDATER);
    this.enabled = options?.enabled ?? true;
    const resourcesPath = typeof process.resourcesPath === 'string' ? process.resourcesPath : '';
    const directoryPackage = options?.directoryPackage
      ?? isElectronBuilderDirectoryPackage(process.execPath, resourcesPath);
    const updateConfigAvailable = options?.updateConfigAvailable
      ?? (resourcesPath.length > 0 && existsSync(join(resourcesPath, 'app-update.yml')));
    this.updateChecksEnabled = this.enabled && (!directoryPackage || updateConfigAvailable);
    this.adapter = this.mockMode ? options?.adapter : options?.adapter ?? (autoUpdater as unknown as UpdaterLike);
    this.githubConfig = options?.githubConfig !== undefined
      ? options.githubConfig
      : (this.packaged && updateConfigAvailable ? readPackagedGitHubConfig(resourcesPath) : null);
    this.resolveRelease = options?.resolveRelease ?? resolveLatestPublishedGitHubRelease;
    this.platform = options?.platform ?? process.platform;
    this.arch = options?.arch ?? process.arch;
    this.draftRetryDelayMs = options?.draftRetryDelayMs ?? DEFAULT_DRAFT_RETRY_DELAY_MS;
    this.maxDraftRetryAttempts = options?.maxDraftRetryAttempts ?? DEFAULT_MAX_DRAFT_RETRY_ATTEMPTS;
    this.state = {
      state: 'idle',
      version: this.appVersion,
    };

    if (!this.mockMode && this.updateChecksEnabled) {
      this.bindAdapter();
    }
  }

  getState(): DesktopUpdaterState {
    return cloneState(this.state);
  }

  startPeriodicChecks(intervalMs: number = DEFAULT_PERIODIC_CHECK_INTERVAL_MS): void {
    if (!this.enabled || !this.packaged || !this.updateChecksEnabled || this.mockMode) {
      return;
    }
    if (this.periodicTimer) {
      return;
    }
    const safeInterval = Math.max(60_000, intervalMs);
    this.periodicTimer = setInterval(() => {
      void this.check().catch(() => undefined);
    }, safeInterval);
    if (typeof this.periodicTimer === 'object' && typeof this.periodicTimer.unref === 'function') {
      this.periodicTimer.unref();
    }
  }

  stop(): void {
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
    this.clearDraftRetry();
  }

  async check(): Promise<void> {
    if (!this.enabled) return;

    // Deduplicate overlapping check() calls (e.g. startup + Settings nav + periodic timer).
    if (this.checkInFlight) {
      return this.checkInFlight;
    }

    // Never clobber an active background download.
    if (this.state.state === 'downloading') {
      return;
    }

    const run = this.runCheck().finally(() => {
      this.checkInFlight = null;
    });
    this.checkInFlight = run;
    return run;
  }

  private async runCheck(): Promise<void> {
    if (!this.packaged && !this.mockMode) {
      this.setState({
        state: 'idle',
        version: this.appVersion,
        checkedAt: new Date().toISOString(),
      });
      return;
    }

    if (this.mockMode) {
      if (this.state.state === 'downloaded') {
        this.setState({ ...this.state, checkedAt: new Date().toISOString() });
        return;
      }
      this.setState({
        state: 'checking',
        version: this.appVersion,
        checkedAt: new Date().toISOString(),
      });
      await this.delay(120);
      this.setState({
        state: 'available',
        version: this.appVersion,
        availableVersion: bumpPatch(this.appVersion),
        checkedAt: new Date().toISOString(),
      });
      return;
    }

    if (!this.updateChecksEnabled) {
      this.setState({
        state: 'idle',
        version: this.appVersion,
        checkedAt: new Date().toISOString(),
      });
      return;
    }

    if (!this.adapter) {
      return;
    }

    // Never overwrite an already-downloaded, verified installer on disk with a new mid-flight download.
    // Once the user restarts into this version, the new version immediately picks up any newer release.
    if (this.state.state === 'downloaded') {
      this.setState({ ...this.state, checkedAt: new Date().toISOString() });
      return;
    }

    this.hasPreparedUpdateInfo = false;

    // When configured with a GitHub repo and adapter supports setFeedURL, resolve the highest
    // published & asset-complete release first so draft/failed tags never head-of-line block users.
    if (this.githubConfig && typeof this.adapter.setFeedURL === 'function') {
      this.setState({
        state: 'checking',
        version: this.appVersion,
        checkedAt: new Date().toISOString(),
      });

      let resolution: GitHubReleaseResolution;
      try {
        resolution = await this.resolveRelease({
          owner: this.githubConfig.owner,
          repo: this.githubConfig.repo,
          currentVersion: this.appVersion,
          platform: this.platform,
          arch: this.arch,
          fetchImpl: resolveRuntimeFetch(),
        });
      } catch (err: unknown) {
        this.setState({
          state: 'error',
          version: this.appVersion,
          error: updaterErrorMessage(err),
          checkedAt: new Date().toISOString(),
        });
        return;
      }

      if (resolution.status === 'up_to_date') {
        if (resolution.skippedIncompleteNewerCount > 0) {
          this.scheduleDraftRetry(this.appVersion);
        } else {
          this.clearDraftRetry();
        }
        this.setState({
          state: 'idle',
          version: this.appVersion,
          checkedAt: new Date().toISOString(),
        });
        return;
      }

      if (resolution.status === 'error') {
        this.setState({
          state: 'error',
          version: this.appVersion,
          error: updaterErrorMessage(resolution.message),
          checkedAt: new Date().toISOString(),
        });
        return;
      }

      // Published release strictly newer than current version found.
      this.clearDraftRetry();

      // Surface the resolved new version to Settings immediately before electron-updater's
      // second HTTP round-trip so the user sees availableVersion right away and never loses it on a download hiccup.
      this.setState({
        state: 'available',
        version: this.appVersion,
        availableVersion: resolution.version,
        checkedAt: new Date().toISOString(),
      });

      try {
        this.adapter.setFeedURL({
          provider: 'generic',
          url: resolution.feedUrl,
          channel: 'latest',
          useMultipleRangeRequest: false,
        });
      } catch (err: unknown) {
        this.setState({
          state: 'error',
          version: this.appVersion,
          availableVersion: resolution.version,
          error: updaterErrorMessage(err),
          checkedAt: new Date().toISOString(),
        });
        return;
      }
      this.adapter.allowDowngrade = false;
    }

    this.adapter.autoDownload = true;
    this.adapter.autoInstallOnAppQuit = true;
    this.adapter.allowDowngrade = false;
    try {
      const checkResult = await this.adapter.checkForUpdates() as CheckForUpdatesResultLike | undefined;
      if (checkResult && checkResult.downloadPromise && typeof checkResult.downloadPromise.catch === 'function') {
        // Prevent unhandled promise rejections if the background download fails (adapter also emits 'error').
        void checkResult.downloadPromise.catch(() => undefined);
      }
    } catch (err: unknown) {
      if (isNoPublishedUpdateError(err) && !this.state.availableVersion) {
        this.setState({ state: 'idle', version: this.appVersion, checkedAt: new Date().toISOString() });
        return;
      }
      this.setState({
        state: 'error',
        version: this.appVersion,
        availableVersion: this.state.availableVersion,
        progress: this.state.progress,
        error: updaterErrorMessage(err),
        checkedAt: new Date().toISOString(),
      });
    }
  }

  async download(): Promise<void> {
    if (!this.enabled) return;
    if (this.state.state !== 'available' && this.state.state !== 'error') {
      return;
    }

    if (this.mockMode) {
      for (const progress of [12, 38, 67, 100]) {
        this.setState({
          state: progress === 100 ? 'downloaded' : 'downloading',
          version: this.appVersion,
          availableVersion: this.state.availableVersion ?? bumpPatch(this.appVersion),
          progress,
          checkedAt: new Date().toISOString(),
        });
        await this.delay(90);
      }
      return;
    }

    if (!this.adapter) {
      return;
    }

    // Wait for an in-flight check (which already auto-downloads when a release is found)
    // instead of calling downloadUpdate() before electron-updater has prepared update metadata.
    if (this.checkInFlight) {
      await this.checkInFlight;
      return;
    }

    // If retrying from an error or clicking Download before update metadata was resolved,
    // re-run check() which resolves the pinned feed and auto-downloads.
    if (!this.hasPreparedUpdateInfo) {
      await this.check();
      return;
    }

    try {
      await this.adapter.downloadUpdate();
    } catch (err: unknown) {
      this.setState({
        state: 'error',
        version: this.appVersion,
        availableVersion: this.state.availableVersion,
        progress: this.state.progress,
        error: updaterErrorMessage(err),
        checkedAt: new Date().toISOString(),
      });
    }
  }

  quitAndInstall(): boolean {
    if (!this.enabled) return false;
    if (this.mockMode) {
      this.setState({
        state: 'idle',
        version: this.state.availableVersion ?? this.appVersion,
        checkedAt: new Date().toISOString(),
      });
      return true;
    }

    if (this.state.state === 'downloaded' && this.adapter) {
      this.stop();
      try {
        this.adapter.quitAndInstall(true, true);
        return true;
      } catch (err: unknown) {
        this.setState({
          state: 'error',
          version: this.appVersion,
          availableVersion: this.state.availableVersion,
          progress: this.state.progress,
          error: updaterErrorMessage(err),
          checkedAt: new Date().toISOString(),
        });
        return false;
      }
    }
    return false;
  }

  private scheduleDraftRetry(baselineVersion: string): void {
    if (this.draftRetryBaselineVersion !== baselineVersion) {
      this.draftRetryBaselineVersion = baselineVersion;
      this.draftRetryAttempts = 0;
    }
    if (this.draftRetryTimer || this.draftRetryAttempts >= this.maxDraftRetryAttempts) {
      return;
    }
    this.draftRetryAttempts += 1;
    this.draftRetryTimer = setTimeout(() => {
      this.draftRetryTimer = null;
      void this.check().catch(() => undefined);
    }, Math.max(1_000, this.draftRetryDelayMs));
    if (typeof this.draftRetryTimer === 'object' && typeof this.draftRetryTimer.unref === 'function') {
      this.draftRetryTimer.unref();
    }
  }

  private clearDraftRetry(): void {
    if (this.draftRetryTimer) {
      clearTimeout(this.draftRetryTimer);
      this.draftRetryTimer = null;
    }
    this.draftRetryBaselineVersion = null;
    this.draftRetryAttempts = 0;
  }

  private bindAdapter(): void {
    if (!this.adapter) {
      return;
    }

    this.adapter.autoDownload = true;
    this.adapter.autoInstallOnAppQuit = true;
    this.adapter.allowDowngrade = false;

    this.adapter.on('checking-for-update', () => {
      if (
        this.state.state === 'available'
        || this.state.state === 'downloading'
        || this.state.state === 'downloaded'
      ) {
        return;
      }
      this.setState({
        state: 'checking',
        version: this.appVersion,
        checkedAt: new Date().toISOString(),
      });
    });

    this.adapter.on('update-available', (info: { version?: string }) => {
      this.hasPreparedUpdateInfo = true;
      this.setState({
        state: 'available',
        version: this.appVersion,
        availableVersion: info?.version,
        checkedAt: new Date().toISOString(),
      });
    });

    this.adapter.on('update-not-available', () => {
      if (this.state.state === 'downloaded') {
        this.setState({ ...this.state, checkedAt: new Date().toISOString() });
        return;
      }
      this.setState({
        state: 'idle',
        version: this.appVersion,
        checkedAt: new Date().toISOString(),
      });
    });

    this.adapter.on('download-progress', (progress: { percent?: number }) => {
      this.setState({
        state: 'downloading',
        version: this.appVersion,
        availableVersion: this.state.availableVersion,
        progress: typeof progress?.percent === 'number' ? Math.round(progress.percent) : this.state.progress,
        checkedAt: new Date().toISOString(),
      });
    });

    this.adapter.on('update-downloaded', (info: { version?: string }) => {
      this.hasPreparedUpdateInfo = true;
      this.setState({
        state: 'downloaded',
        version: this.appVersion,
        availableVersion: info?.version ?? this.state.availableVersion,
        progress: 100,
        checkedAt: new Date().toISOString(),
      });
    });

    this.adapter.on('error', (error: Error) => {
      if (isNoPublishedUpdateError(error) && !this.state.availableVersion) {
        if (this.state.state === 'downloaded') {
          this.setState({ ...this.state, checkedAt: new Date().toISOString() });
          return;
        }
        this.setState({ state: 'idle', version: this.appVersion, checkedAt: new Date().toISOString() });
        return;
      }
      this.setState({
        state: 'error',
        version: this.appVersion,
        availableVersion: this.state.availableVersion,
        progress: this.state.progress,
        error: updaterErrorMessage(error),
        checkedAt: new Date().toISOString(),
      });
    });
  }

  private setState(state: DesktopUpdaterState): void {
    this.state = state;
    this.emit('state-changed', cloneState(this.state));
  }

  private async delay(ms: number): Promise<void> {
    await new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }
}
