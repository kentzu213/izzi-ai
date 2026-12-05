// MUST be first: loads .env into process.env before any module reads its
// env-derived constants (auth/sync/graph base URLs, Izzi key). Side-effecting.
import { IZZI_WEB_BASE } from './config/public-config';
import {
  resolveDesktopRuntimeProfile,
} from './config/desktop-runtime-profile';
import type { DesktopRuntimeProfile } from './config/desktop-runtime-profile';
import { app, autoUpdater as nativeAutoUpdater, BrowserWindow, ipcMain, shell, dialog, nativeImage, clipboard, Tray, Menu, powerMonitor, Notification, safeStorage } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as net from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'child_process';

/**
 * First-party utilities shipped WITH the app — installable offline from
 * `resources/bundled-extensions/`, no Marketplace download server needed.
 * Keyed by the marketplace/extension id.
 */
const BUNDLED_OCX: Record<string, string> = {
  'ext-social-auto-poster': 'social-auto-poster-0.3.0.ocx',
  'ext-voice-studio': 'voice-studio-0.2.0.ocx',
  'ext-github-trending-fb': 'github-trending-fb-1.0.0.ocx',
};
import { AuthManager } from './auth/auth-manager';
import { DatabaseManager } from './db/database';
import { SyncEngine } from './sync/sync-engine';
import { GraphClient } from './graph/graph-client';
import { registerGraphIpc, registerGraphAgentIpc } from './graph/graph-ipc';
import { ScheduleService, handleScheduledRunArgv } from './scheduler/schedule-service';
import { registerScheduleIpc } from './scheduler/schedule-ipc';
import { WorkKernel } from './work/work-kernel';
import { BudgetLedger } from './work/budget-ledger';
import { UnifiedActionGate } from './work/unified-action-gate';
import {
  WorkflowEngine,
  computeActualModelUsageAndCost,
  createWorkflowRecallProvider,
} from './work/workflow-engine';
import {
  createElectronNativeConfirmationPresenter,
  createElectronReconcileConfirmer,
  registerWorkflowIpc,
} from './work/workflow-ipc';
import { buildCustomProviderSsrfBlocklist } from './security/ssrf-guard';
import { DepartmentEventBus } from './work/department-event-bus';
import { ManagementLedger } from './finance/management-ledger';
import {
  createElectronFinanceConfirmationPresenter,
  registerFinanceIpc,
} from './finance/finance-ipc';
import { GraphAgent } from './graph/graph-agent';
import { AffiliateClient } from './affiliate/affiliate-client';
import { registerAffiliateIpc } from './affiliate/affiliate-ipc';
import { IzziAccountClient } from './izzi-account/izzi-account-client';
import { registerIzziAccountIpc } from './izzi-account/izzi-account-ipc';
import { ExtensionManager } from './extensions/manager';
import { ExtensionLoader } from './extensions/extension-loader';
import { PERMISSION_DEFINITIONS } from './extensions/permissions';
import { installFromMarketplace } from './extensions/marketplace-download';
import { ExtensionUpdateChecker } from './extensions/update-checker';
import { LocalServiceManager } from './extensions/local-service-manager';
import { AgentService } from './agent/agent-service';
import { ProviderSettingsStore } from './agent/provider-settings-store';
import { SecretStore } from './agent/secret-store';
import { CustomOpenAIProvider, resolveChatCompletionsUrl } from './agent/custom-openai-provider';
import { isOfficialIzziApiUrl, modelSupportsTools } from './agent/izzi-request-headers';
import { runHostAgentTurn } from './agent/host-agent';
import { AgentPermissionStore, isPermissionMode, type PermissionMode } from './agent/agent-permissions';
import { buildLocalCockpitConfig, healLocalCockpitKey, resolveLocalCockpitKey } from './agent/local-cockpit-connection';
import { AutopostAuth } from './autopost/autopost-auth';
import {
  AUTOPOST_EXTENSION_ID,
  createAutopostExtensionEnsurer,
} from './autopost/autopost-runtime';
import {
  AutopostClient,
  isAllowedAutopostConnectUrl,
  isAutopostConnectPlatform,
  summarizeAutopostAccounts,
  type AutopostAccountSummary,
} from './autopost/autopost-client';
import { AUTOPOST_TOOLS, classifyAutopostRisk, executeAutopostTool, isAutopostTool } from './autopost/autopost-tools';
import type { LoadedExtension } from './extensions/extension-loader';
import { IntegrationsService } from './integrations/integrations-service';
import { OnboardingService } from './onboarding/onboarding-service';
import type { AgentRunStatus, AgentTask, AgentTaskStatus, IntegrationProvider } from './agent/types';
import { isRunStatus, sanitizeGoal, sanitizeRunEntry, type RunEntryInput } from './agent/run-helpers';
import { UpdaterService } from './updater/updater-service';
import { SetupWizardService } from './setup/setup-wizard-service';
import { BudgetService } from './budget/budget-service';
import { registerBudgetIpc } from './budget/budget-ipc';
import { gatewaySessionScope, registerGatewaySessionIpc } from './gateway/gateway-session-ipc';
import { personaProfileAugmenter, withDirectorProfile } from './agents/memory/agent-profile-context';
import { registerAgentProfileIpc } from './agents/memory/agent-profile-ipc';
import { AgentProfileService } from './agents/memory/agent-profile-service';
import { AgentProfileStore } from './agents/memory/agent-profile-store';
import { registerAgentIpcHandlers, shutdownAgents } from './agents';
import { DockerAgentService, type DockerAgentPayload } from './agents/docker-agent-service';
import { IzziAgent, registerIzziAgentIpc } from './agents/izzi-agent';
import { IzziLlmProxy } from './agents/izzi-llm-proxy';
import { AgentSessionCapturer } from './agents/agent-session-graph';
import { AGENT_SESSION_GRAPH_CAPTURE_SETTING, SessionRecorder } from './agents/agent-session-recorder';
import {
  AgentRecallContextProvider,
  DistilledSessionCapturer,
} from './agents/session-distiller';
import {
  MEMORY_TOOLS,
  classifyMemoryToolRisk,
  executeMemoryTool,
  isMemoryTool,
  type MemoryToolDeps,
} from './agents/memory-tools';
import { EpisodicStore } from './knowledge/episodic-store';
import { KnowledgeStore } from './knowledge/knowledge-store';
import { NeuralEmbeddingClient } from './knowledge/neural-embedding-client';
import { registerKnowledgeIpc } from './knowledge/knowledge-ipc';
import { VaultSyncEngine } from './vault/vault-sync-engine';
import { registerVaultIpc } from './vault/vault-ipc';
import { redactSensitiveText } from '../shared/secret-pii-gate';
import { NO_ACTIVE_WORKSPACE_SCOPE } from '../shared/memory-loop-types';
import { canAgentReadPersonaProfile } from '../shared/agent-role-contracts';
import { QuickCaptureMiniController } from './quick-capture-window';
import { registerMarketingIpc } from './marketing/marketing-ipc';
import { MarketingWorkspaceService } from './marketing/marketing-workspace';
import {
  isNativeMarketingPlatform,
  NativeMarketingClient,
  type NativeMarketingAccountHealthResult,
  type NativeMarketingAccountListResult,
  type NativeMarketingOAuthCallbackResult,
  type NativeMarketingOAuthStateResult,
  type NativeMarketingOperatingMode,
  type NativeMarketingPostListResult,
  type NativeMarketingPostResult,
  type NativeMarketingProviderRouteResult,
  type NativeMarketingWorkspaceListResult,
  type NativeMarketingWorkspaceResult,
} from './marketing/native-marketing-client';
import { registerCustomerMarketingIpc } from './customer-marketing/customer-marketing-ipc';
import { registerCustomerCareIpc } from './customer-care/customer-care-ipc';
import { CustomerCareService } from './customer-care/customer-care-service';
import { CareFacebookClient } from './customer-care/care-facebook-client';
import { CareCrmClient } from './customer-care/care-crm-client';
import { CareFacebookOAuthCoordinator, routeMarketingOAuthCallback } from './customer-care/care-facebook-oauth';
import { CareLeadNotifier } from './customer-care/care-lead-notifier';
import { CareGraphPublisher } from './customer-care/care-graph-publisher';
import { careDirectorContextFromCache } from './customer-care/care-graph-reader';
import { CareSalesCoachService } from './customer-care/care-sales-coach-service';
import { registerSalesCoachIpc } from './customer-care/care-sales-coach-ipc';
import { buildDailySalesTriage } from '../shared/care-daily-triage';
import type { CustomerCareCrmRow, CustomerCareCrmSalerMember } from '../shared/customer-care-types';
import { AgentProfileS3Coordinator } from './agents/memory/agent-profile-s3';
import { MarketingAdsClient } from './marketing/marketing-ads-client';
import { MarketingAdsService } from './marketing/marketing-ads-service';
import { MarketingAdsOAuthCoordinator } from './marketing/marketing-ads-oauth';
import { MarketingAdsOptimizerService } from './marketing/marketing-ads-optimizer-service';
import { AdsWatchdogService } from './marketing/marketing-ads-watchdog';
import { resolveAdsOptimizerSkillsRoot } from './marketing/marketing-ads-skills';
import { registerMarketingAdsIpc } from './marketing/marketing-ads-ipc';
import { MarketingSeoGeoClient } from './marketing/marketing-seo-geo-client';
import { MarketingSeoGeoService } from './marketing/marketing-seo-geo-service';
import { MarketingSeoGeoOAuthCoordinator } from './marketing/marketing-seo-geo-oauth';
import { registerMarketingSeoGeoIpc } from './marketing/marketing-seo-geo-ipc';
import { CustomerMarketingService } from './customer-marketing/customer-marketing-service';
import { MarketingScheduler } from './customer-marketing/marketing-scheduler';
import {
  OPEN_AT_LOGIN_SETTING_KEY,
  buildLoginItemSettings,
  readOpenAtLogin,
  shouldStartHidden,
} from './background-mode';
import { CustomerMarketingCredentialVault } from './customer-marketing/customer-marketing-credential-vault';
import { CustomerMarketingConnectorOperationStore } from './customer-marketing/customer-marketing-connector-operation-store';
import { CustomerMarketingTelegramSandboxConfigStore } from './customer-marketing/customer-marketing-telegram-sandbox-config';
import { CustomerMarketingCanaryController } from './customer-marketing/customer-marketing-canary-controller';
import { CustomerMarketingCanaryNamedApprovalStore } from './customer-marketing/customer-marketing-canary-named-approval';
import { CustomerMarketingConnectorVaultAdapter } from './customer-marketing/customer-marketing-connector-vault-adapter';
import { NativeMarketingIntegrationAuthorityGateway } from './customer-marketing/customer-marketing-integration-authority';
import { createScheduledChannelReadinessCheck } from './customer-marketing/scheduled-channel-readiness';
import { CustomerMarketingTelegramSandboxConnector } from './customer-marketing/customer-marketing-telegram-sandbox-connector';
import { CustomerMarketingTelegramBotApiTransport } from './customer-marketing/customer-marketing-telegram-bot-api-transport';
import { CustomerMarketingTelegramCanaryRuntime } from './customer-marketing/customer-marketing-telegram-canary-runtime';
import {
  CustomerMarketingTelegramCanarySendCoordinator,
  CustomerMarketingTelegramCanarySendLedger,
} from './customer-marketing/customer-marketing-telegram-canary-send';
import { createCustomerMarketingGuardrailStateReader } from './customer-marketing/customer-marketing-loop-guardrails';
import {
  createCustomerVoiceStudioExtensionEnsurer,
  createCustomerVoiceStudioRepair,
  createCustomerVoiceStudioSynthesizer,
  VOICE_STUDIO_EXTENSION_ID,
} from './customer-marketing/customer-marketing-voice-studio-runtime';
import {
  loadCustomerMarketingKnowledgeSkills,
  resolveCustomerMarketingKnowledgeSkillsRoot,
} from './customer-marketing/customer-marketing-knowledge-skills';
import { runCustomerMarketingPageSpeedAudit } from './customer-marketing/customer-marketing-pagespeed';
import { LiveProfileStore } from './memory-trace/live-profile-store';
import { registerLiveProfileIpc } from './memory-trace/live-profile-ipc';
import { TraceStore } from './memory-trace/trace-store';
import { CustomerMarketingWorkspaceClient } from './customer-marketing/customer-marketing-workspace-client';
import { CustomerMarketingAssetFileRegistry } from './customer-marketing/customer-marketing-asset-files';
import { CustomerMarketingInvitationCoordinator } from './customer-marketing/customer-marketing-invitation-coordinator';
import {
  CustomerVideoStudioService,
  type CustomerF5TtsStatus,
} from './customer-marketing/customer-video-studio-service';
import { discoverLocalF5TtsRuntime } from './customer-marketing/f5-tts-runtime';
import {
  readVoiceStudioLicenseEvidence,
  verifyCommercialVoiceLicense,
} from './customer-marketing/commercial-voice-license';
import { createStreamCollector } from '../shared/agent-turn-events';
import { APP_ID, APP_NAME } from '../shared/app-branding';
import { installMainProcessOutputSafety } from './main-process-output-safety';
import type { CustomerWorkspaceInvitationAcceptanceResult } from '../shared/customer-marketing-types';
import type { LiveProfile } from '../shared/memory-trace/live-profile';

// Live.md is workspace-scoped rather than session-scoped: it outlives any one
// chat, so its trace units share one boundary.
const LIVE_PROFILE_BOUNDARY_ID = 'workspace:local';
const NATIVE_RUNTIME_SMOKE_ARG = '--izzi-native-runtime-smoke';
const nativeRuntimeSmoke = process.argv.includes(NATIVE_RUNTIME_SMOKE_ARG);

installMainProcessOutputSafety({ stdout: process.stdout, stderr: process.stderr });

let DESKTOP_RUNTIME_PROFILE: DesktopRuntimeProfile;
try {
  DESKTOP_RUNTIME_PROFILE = resolveDesktopRuntimeProfile(process.env, process.argv, {
    runtimeProfile: app.commandLine.getSwitchValue('izzi-runtime-profile'),
    userDataDir: app.commandLine.getSwitchValue('user-data-dir'),
    marketingRecorderPort: app.commandLine.getSwitchValue('izzi-marketing-recorder-port'),
  });
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : 'unknown runtime profile error';
  console.error('[Bootstrap] Desktop runtime profile failed:', message);
  app.exit(1);
  throw error;
}

if (DESKTOP_RUNTIME_PROFILE.userDataPath) {
  app.setPath('userData', DESKTOP_RUNTIME_PROFILE.userDataPath);
}

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_ID);
}

let mainWindow: BrowserWindow | null = null;
// While the tray exists, closing the window only hides it so the marketing schedule keeps running.
let tray: Tray | null = null;
let isQuitting = false;
let authManager: AuthManager;
let dbManager: DatabaseManager;
// Scheduled Sessions service. Module-scoped because both the headless `--run-session=<id>` launch
// and the `second-instance` path (app already open) need to reach the same instance — two processes
// must never run the same schedule at once (Requirement R2.5).
let scheduleService: ScheduleService | null = null;
let syncEngine: SyncEngine;
let extensionManager: ExtensionManager;
let extensionLoader: ExtensionLoader;
let localServiceManager: LocalServiceManager;
let updateChecker: ExtensionUpdateChecker;
let agentService: AgentService;
let autopostAuth: AutopostAuth;
let ensureCurrentAutopostExtension: (() => Promise<void>) | null = null;
let integrationsService: IntegrationsService;
let onboardingService: OnboardingService;
let updaterService: UpdaterService;
let setupWizardService: SetupWizardService;
// Localhost OpenAI-compatible proxy that routes Docker agents (Hermes) through the
// user's Izzi smart router. The Izzi credential stays in main (never in a container).
let izziLlmProxy: IzziLlmProxy;
let dockerAgentService: DockerAgentService;
let customerMarketingService: CustomerMarketingService;
let customerMarketingInvitationCoordinator: CustomerMarketingInvitationCoordinator | null = null;
let bufferedCustomerMarketingInvitationStatus: CustomerWorkspaceInvitationAcceptanceResult | null = null;
const queuedProtocolUrls: string[] = [];
let nativeMarketingClient: NativeMarketingClient | null = null;
const pendingNativeMarketingOAuth = new Map<string, {
  workspaceId: string;
  platform: 'facebook' | 'youtube';
  expiresAt: string | null;
}>();
// Owns the Care Facebook Login pending states; claims the shared Marketing OAuth deep link first.
let careFacebookOAuth: CareFacebookOAuthCoordinator | null = null;
// Owns the Meta Ads OAuth pending states; claims the shared Marketing OAuth deep link after Care.
let marketingAdsOAuth: MarketingAdsOAuthCoordinator | null = null;
let marketingSeoGeoOAuth: MarketingSeoGeoOAuthCoordinator | null = null;
// Background "new lead" notifications for Customer Care (Phase B1); never carries a phone.
let careLeadNotifier: CareLeadNotifier | null = null;
// Keeps the count-only Care nodes in MyGraph fresh for izzi agents (docs/CARE-GRAPH-AGENTS.md).
let careGraphPublisher: CareGraphPublisher | null = null;
// Local-first Obsidian Markdown Vault & Quick Capture Mini-Window (Slices 2–4).
let vaultSyncEngine: VaultSyncEngine | null = null;
let quickCaptureMini: QuickCaptureMiniController | null = null;
let agentProfileS3: AgentProfileS3Coordinator | null = null;

function getNativeMarketingClient(): NativeMarketingClient {
  if (!nativeMarketingClient) {
    nativeMarketingClient = new NativeMarketingClient(authManager, {
      // Runtime profiles are the reviewed source of truth. This keeps the
      // local staging profile's loopback authority aligned with the customer
      // workspace client instead of silently falling back to production.
      baseUrl: DESKTOP_RUNTIME_PROFILE.marketingApiBaseUrl
        ?? process.env.IZZI_NATIVE_MARKETING_API_URL,
      allowLoopback: DESKTOP_RUNTIME_PROFILE.customerMarketingStaging,
    });
  }
  return nativeMarketingClient;
}

function sendNativeMarketingOAuthStatus(result: NativeMarketingOAuthCallbackResult): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('nativeMarketing:oauthStatus', result);
}

/**
 * Resolve the Izzi credential for the LLM proxy, never logged / never sent to the
 * renderer. Priority: OPENAI_API_KEY env (dev/self-host) → a durable izzi- key
 * minted for this desktop (POST /api/keys — reliably accepted by /v1 via the
 * server-side api_keys lookup) → the signed-in user's profile key → the Supabase
 * JWT (last resort; /v1 does not accept it). So a logged-in user needs no manual
 * key entry, and the credential izzi actually accepts is used first.
 */
/** Drops invitation state that belongs to the account that just signed out. */
function clearSignedOutCustomerMarketingState(): void {
  // Optional call: a session can expire inside initServices(), before setupIPC() creates the service.
  customerMarketingService?.clearPendingWorkspaceInvitationCopy();
  customerMarketingInvitationCoordinator?.clearPending();
  bufferedCustomerMarketingInvitationStatus = null;
  careLeadNotifier?.reset();
}

async function resolveIzziCredential(auth: AuthManager): Promise<string | null> {
  const envKey = process.env.OPENAI_API_KEY;
  if (typeof envKey === 'string' && envKey.trim().length > 0) return envKey.trim();
  const mintedKey = await auth.ensureDesktopApiKey();
  if (mintedKey) return mintedKey;
  const userKey = typeof auth.getApiKey === 'function' ? auth.getApiKey() : null;
  if (typeof userKey === 'string' && userKey.trim().length > 0) return userKey.trim();
  const jwt = await auth.getAccessToken();
  return typeof jwt === 'string' && jwt.trim().length > 0 ? jwt.trim() : null;
}

const isDev = !app.isPackaged;
const OPENCLAW_DOCS_URL = 'https://docs.openclaw.ai';
const IZZIAPI_PRICING_URL = 'https://izziapi.com/pricing';

function getBuildAssetPath(fileName: string): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'build', fileName);
  }
  return path.join(app.getAppPath(), 'build', fileName);
}

function getCustomerMarketingKnowledgeSkillsRoot(): string {
  return resolveCustomerMarketingKnowledgeSkillsRoot({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
  });
}

function discoverTrustedVideoRenderNodePath(): string | undefined {
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramW6432, process.env.ProgramFiles, 'C:\\Program Files'];
    for (const root of roots) {
      if (!root) continue;
      const resolvedRoot = path.resolve(root);
      if (!/^[A-Za-z]:\\Program Files$/i.test(resolvedRoot)) continue;
      const candidate = path.join(resolvedRoot, 'nodejs', 'node.exe');
      try {
        const stat = fs.lstatSync(candidate);
        const realCandidate = fs.realpathSync(candidate);
        if (
          stat.isFile()
          && !stat.isSymbolicLink()
          && realCandidate.toLowerCase() === path.resolve(candidate).toLowerCase()
        ) {
          return realCandidate;
        }
      } catch {
        // Continue through the bounded system install candidates.
      }
    }
    return undefined;
  }

  if (process.platform === 'darwin') {
    for (const candidate of ['/usr/bin/node', '/usr/local/bin/node', '/opt/homebrew/bin/node']) {
      try {
        const realCandidate = fs.realpathSync(candidate);
        const trusted = realCandidate === '/usr/bin/node'
          || realCandidate.startsWith('/usr/local/Cellar/node/')
          || realCandidate.startsWith('/opt/homebrew/Cellar/node/');
        if (trusted && fs.statSync(realCandidate).isFile()) return realCandidate;
      } catch {
        // Continue through the bounded system install candidates.
      }
    }
  }
  return undefined;
}

/** Get the platform-appropriate app icon as nativeImage */
function getAppIcon(): Electron.NativeImage | undefined {
  try {
    let iconFileName: string;
    if (process.platform === 'win32') {
      iconFileName = 'icon.ico';
    } else if (process.platform === 'darwin') {
      iconFileName = 'icon.icns';
    } else {
      iconFileName = 'icon.png';
    }
    const iconPath = getBuildAssetPath(iconFileName);
    const icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) {
      // Fallback to png if platform-specific format missing
      const fallbackPath = getBuildAssetPath('icon.png');
      const fallback = nativeImage.createFromPath(fallbackPath);
      return fallback.isEmpty() ? undefined : fallback;
    }
    return icon;
  } catch (err) {
    console.error('[Icon] Failed to load app icon:', err);
    return undefined;
  }
}

// The isolated staging profile must not replace the production OAuth/deep-link handler.
if (!nativeRuntimeSmoke && DESKTOP_RUNTIME_PROFILE.registerProtocol) {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('openclaw', process.execPath, [path.resolve(process.argv[1])]);
    }
  } else {
    app.setAsDefaultProtocolClient('openclaw');
  }
}

function createWindow(options: { show?: boolean } = {}) {
  const appIcon = getAppIcon();

  mainWindow = new BrowserWindow({
    show: options.show ?? true,
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    frame: false,
    titleBarStyle: 'hidden',
    title: APP_NAME,
    backgroundColor: '#08090c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
    },
    ...(appIcon ? { icon: appIcon } : {}),
  });

  // QA affordance: `OPENCLAW_FORCE_PROD_RENDERER=1` loads the built renderer via
  // file:// even in an unpackaged dev checkout, so we can verify the real
  // production path (no localhost demo-mode) without cutting a full installer.
  // Defaults off — normal dev + packaged behavior is unchanged.
  const forceProdRenderer = process.env.OPENCLAW_FORCE_PROD_RENDERER === '1';
  if (isDev && !forceProdRenderer) {
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  // Register Agent Bundle IPC handlers (Agent Marketplace)
  registerAgentIpcHandlers(mainWindow);

  mainWindow.on('close', (event) => {
    if (isQuitting || !tray) return;
    event.preventDefault();
    mainWindow?.hide();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    if (process.platform !== 'darwin' && !tray) {
      quickCaptureMini?.closeWindow();
    }
  });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// Staging profiles run beside production, so only the production profile owns the tray and login item.
const BACKGROUND_MODE_ENABLED = !nativeRuntimeSmoke && DESKTOP_RUNTIME_PROFILE.id === 'default';

function setOpenAtLogin(openAtLogin: boolean) {
  dbManager.setSetting(OPEN_AT_LOGIN_SETTING_KEY, openAtLogin ? '1' : '0');
  app.setLoginItemSettings(buildLoginItemSettings(openAtLogin, process.platform));
}

function applyLoginItem() {
  if (!BACKGROUND_MODE_ENABLED || !app.isPackaged) return;
  try {
    const settings = buildLoginItemSettings(readOpenAtLogin(dbManager), process.platform);
    // Re-writing an existing entry would undo a customer who disabled it in Task Manager.
    if (app.getLoginItemSettings({ args: settings.args }).openAtLogin === settings.openAtLogin) return;
    app.setLoginItemSettings(settings);
  } catch (err) {
    console.error('[BackgroundMode] Failed to register login item:', err);
  }
}

function createTray() {
  if (!BACKGROUND_MODE_ENABLED) return;
  const icon = getAppIcon();
  if (!icon) return;
  try {
    tray = new Tray(process.platform === 'darwin' ? icon.resize({ width: 16, height: 16 }) : icon);
  } catch (err) {
    console.error('[BackgroundMode] Failed to create tray icon:', err);
    tray = null;
    return;
  }
  // macOS installs an update by closing windows before before-quit fires; let that close through.
  nativeAutoUpdater.on('before-quit-for-update', () => { isQuitting = true; });
  tray.setToolTip(`${APP_NAME} — đang chạy lịch marketing`);
  tray.on('click', showMainWindow);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Mở ${APP_NAME}`, click: showMainWindow },
    { label: 'Ghi nhanh MyGraph (Ctrl/Cmd+Shift+I)', click: () => quickCaptureMini?.show() },
    { label: 'Đồng bộ Local Vault ↔ Cloud ngay', click: () => { void vaultSyncEngine?.syncNow(); } },
    { type: 'separator' },
    ...(app.isPackaged
      ? [{
          label: 'Khởi động cùng máy tính',
          type: 'checkbox' as const,
          checked: readOpenAtLogin(dbManager),
          click: (item: Electron.MenuItem) => setOpenAtLogin(item.checked),
        }]
      : []),
    { type: 'separator' },
    {
      label: `Thoát ${APP_NAME} (dừng lịch chạy)`,
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]));
}

function findOpenClawCli(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('where', ['openclaw'], (error, stdout) => {
      if (error || !stdout) {
        resolve(null);
        return;
      }

      const first = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);

      resolve(first || null);
    });
  });
}

function probeLoopbackService(rawUrl: string): Promise<boolean> {
  let endpoint: URL;
  try {
    endpoint = new URL(rawUrl);
  } catch {
    return Promise.resolve(false);
  }
  const hostname = endpoint.hostname.toLowerCase();
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname)) {
    return Promise.resolve(false);
  }
  const port = Number(endpoint.port || '80');
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return Promise.resolve(false);

  return new Promise((resolve) => {
    const socket = net.createConnection({ host: hostname.replace(/^\[(.*)\]$/, '$1'), port });
    let settled = false;
    const finish = (running: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(running);
    };
    socket.setTimeout(1_200);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function inspectConfiguredF5Tts(): Promise<CustomerF5TtsStatus> {
  const discovery = discoverLocalF5TtsRuntime();
  return {
    ...discovery.status,
    running: Boolean(
      discovery.status.installed
      && discovery.endpoint
      && await probeLoopbackService(discovery.endpoint),
    ),
  };
}

function setupIPC() {
  const budgetService = new BudgetService(dbManager);
  registerBudgetIpc(budgetService);

  const marketingWorkspace = new MarketingWorkspaceService(
    path.join(app.getPath('userData'), 'marketing-room.json'),
    app.getAppPath(),
  );
  registerMarketingIpc(marketingWorkspace);

  // ── Window controls ──
  ipcMain.handle('window:minimize', () => mainWindow?.minimize());
  ipcMain.handle('window:maximize', () => {
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow?.maximize();
    }
  });
  ipcMain.handle('window:close', () => mainWindow?.close());
  ipcMain.handle('window:isMaximized', () => mainWindow?.isMaximized());

  // ── Auth (Supabase) ──
  ipcMain.handle('auth:login', async (_event, credentials: { email: string; password: string }) => {
    const result = await authManager.login(credentials.email, credentials.password);
    if (result.success) await customerMarketingInvitationCoordinator?.flushPending();
    return result;
  });
  ipcMain.handle('auth:loginWithGoogle', async () => {
    const result = await authManager.loginWithGoogle();
    // Sign-in happened in the system browser; bring the app back in front.
    if (result.success && mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    if (result.success) await customerMarketingInvitationCoordinator?.flushPending();
    return result;
  });
  ipcMain.handle('auth:signup', async (_event, data: { email: string; password: string; name: string }) => {
    const result = await authManager.signup(data.email, data.password, data.name);
    if (result.success) await customerMarketingInvitationCoordinator?.flushPending();
    return result;
  });
  ipcMain.handle('auth:logout', async () => {
    clearSignedOutCustomerMarketingState();
    return authManager.logout();
  });
  ipcMain.handle('auth:getUser', async () => {
    return authManager.getCurrentUser();
  });
  ipcMain.handle('auth:isAuthenticated', async () => {
    return authManager.isAuthenticated();
  });
  ipcMain.handle('auth:refreshProfile', async () => {
    return authManager.refreshProfile();
  });

  // ── Sync ──
  ipcMain.handle('sync:start', async () => {
    return syncEngine.startSync();
  });
  ipcMain.handle('sync:status', async () => {
    return syncEngine.getStatus();
  });

  // ── Graph & Memory (shared backend /api/aibase/*; token stays in main) ──
  const graphClient = new GraphClient(authManager, dbManager);
  let recallProviderRef: AgentRecallContextProvider | null = null;
  registerGraphIpc(graphClient, () => recallProviderRef?.invalidate());

  // ── Unified WorkDb + Phase 2/3a WorkKernel, BudgetLedger & UnifiedActionGate ──
  const workDb = dbManager.getWorkDb();
  const workKernel = new WorkKernel(workDb);
  const budgetLedger = new BudgetLedger(workDb);
  // Roadmap §5B P3: Idempotent startup import of legacy `budget_entry` rows
  // onto the same SQLite handle so historical AI spend flows into BudgetLedger & True P&L.
  try {
    const legacyBudgetEntries = budgetService.listEntries();
    if (legacyBudgetEntries.length > 0) {
      budgetLedger.migrateLegacyBudgetEntries(legacyBudgetEntries);
    }
  } catch (err) {
    console.warn('[BudgetLedger] Legacy budget_entry import failed:', err);
  }
  // P2 #2: Persist 32-byte main-process HMAC key in Electron safeStorage when available
  // so unconsumed grants survive restarts without weakening main-process isolation.
  const persistedActionGateHmacKey = (() => {
    const KEY_SETTING = 'unified_action_gate_hmac_key_v1';
    try {
      if (!safeStorage.isEncryptionAvailable()) return undefined;
      const storedB64 = dbManager.getSetting(KEY_SETTING);
      if (storedB64) {
        const decryptedHex = safeStorage.decryptString(Buffer.from(storedB64, 'base64'));
        const buf = Buffer.from(decryptedHex, 'hex');
        if (buf.length >= 32) return buf;
      }
      const fresh = randomBytes(32);
      const encrypted = safeStorage.encryptString(fresh.toString('hex')).toString('base64');
      dbManager.setSetting(KEY_SETTING, encrypted);
      return fresh;
    } catch {
      return undefined;
    }
  })();
  const unifiedActionGate = new UnifiedActionGate(workDb, {
    hmacSecret: persistedActionGateHmacKey,
    confirmWithOwner: createElectronNativeConfirmationPresenter(
      () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
      () => authManager.getCurrentUser()?.id ?? null,
    ),
    confirmReconcileWithOwner: createElectronReconcileConfirmer(
      () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
      () => authManager.getCurrentUser()?.id ?? null,
    ),
    enabledConnectorActions: [
      'social_draft_sandbox:social_draft_sandbox',
      'crm_draft:crm_draft',
      'ads_draft:ads_draft',
      'ledger_draft:ledger_draft',
    ],
  });
  let recoveredInDoubtGrants: Array<{ grantId: string; workflowId: string; runId: string; stepId: string }> = [];
  let recoveredFailedGrants: Array<{ grantId: string; workflowId: string; runId: string; stepId: string }> = [];
  try {
    // At fresh process boot, zero grants are actively executing in this process — pass staleAfterMs=0
    // so even a crash < 2 minutes ago transitions interrupted `reserved` grants immediately!
    const recovered = unifiedActionGate.recoverInterruptedReservedGrants(0);
    recoveredInDoubtGrants = recovered.inDoubtGrants;
    recoveredFailedGrants = recovered.failedGrants;
    if (recovered.movedToInDoubt > 0 || recovered.movedToFailed > 0) {
      console.warn('[UnifiedActionGate] Recovered interrupted reserved grants on boot:', recovered);
    }
  } catch (err) {
    console.warn('[UnifiedActionGate] Boot crash-recovery sweep failed:', err);
  }

  // ── Scheduled Sessions (spec: scheduled-sessions) ──
  // The app owns the schedule definition + run history; the OS scheduler owns the trigger and
  // launches this executable with `--run-session=<id>` (handled in `main()` before any window).
  // Wired with `unifiedActionGate` so `(sessionId, scheduledSlot)` claim lock blocks catchUpMissed/restart duplicates.
  scheduleService = new ScheduleService(dbManager, unifiedActionGate);
  registerScheduleIpc(scheduleService);

  // ── Local-First Selective Knowledge Store, Episodic Observations & Obsidian Markdown Vault ──
  const knowledgeStore = new KnowledgeStore(workDb);
  try {
    knowledgeStore.pruneStaleCandidates(30);
  } catch {
    // Best-effort startup hygiene: stale candidate pruning must never block app boot.
  }
  const episodicStore = new EpisodicStore(workDb);

  // Agent-side write/read loop (L1–L5 + Local Selective Knowledge): distill substantive
  // turns with secret/PII redaction into local EpisodicStore + POST /api/aibase/memory/session
  // + Local KnowledgeStore candidates. Legacy raw transcript write to user_nodes stays OFF by default.
  const distilledCapturer = new DistilledSessionCapturer(
    graphClient,
    new AgentSessionCapturer(graphClient),
    () => dbManager.getSetting('memory.loopCaptureEnabled') !== 'false',
    episodicStore,
  );
  distilledCapturer.addCandidateHook(knowledgeStore);

  const neuralEmbeddingClient = new NeuralEmbeddingClient(authManager, knowledgeStore, {
    enabled: () => dbManager.getSetting('memory.neuralEmbeddingsEnabled') === 'true',
    includeLocal: () => dbManager.getSetting('memory.neuralEmbeddingsIncludeLocal') === 'true',
    endpoint: () => dbManager.getSetting('memory.neuralEmbeddingEndpoint') || undefined,
    model: () => dbManager.getSetting('memory.neuralEmbeddingModel') || undefined,
  });

  const recallProvider = new AgentRecallContextProvider(
    graphClient,
    () => dbManager.getSetting('memory.recallEnabled') !== 'false',
    5 * 60 * 1000,
    knowledgeStore,
    {
      graphSearcher: () => vaultSyncEngine,
      agentMemoryReader: () => dbManager,
      provisionalEnabled: () => dbManager.getSetting('memory.provisionalRecallEnabled') !== 'false',
      neuralEmbedder: neuralEmbeddingClient,
    },
  );
  recallProviderRef = recallProvider;
  const memoryToolDeps: MemoryToolDeps = {
    knowledgeStore,
    episodicStore,
    graphSearcher: {
      searchLocal: (query, limit, opts) => vaultSyncEngine?.searchLocal(query, limit, opts) ?? [],
      getLocalNode: (id) => vaultSyncEngine?.getLocalNode(id) ?? null,
    },
    agentMemoryReader: dbManager,
    neuralEmbedder: neuralEmbeddingClient,
  };
  const sessionRecorder = new SessionRecorder(new AgentSessionCapturer(graphClient), dbManager, {
    captureToGraph: () => dbManager.getSetting(AGENT_SESSION_GRAPH_CAPTURE_SETTING) === 'on',
    distilledSink: distilledCapturer,
  });
  // Unified workspace resolver: returns trimmed active workspace id or null when no workspace is selected.
  // Chat/memory recall & writes use the shared `NO_ACTIVE_WORKSPACE_SCOPE` sentinel when null so
  // unscoped calls NEVER read or write across workspaces; WorkflowEngine fails closed if null!
  const resolveActiveWorkspaceId = (): string | null =>
    customerMarketingService?.getActiveWorkspaceId()?.trim() || null;

  agentService?.setMemoryLoop({
    recallProvider,
    sessionRecorder,
    getActiveWorkspaceId: resolveActiveWorkspaceId,
  });

  vaultSyncEngine = new VaultSyncEngine(dbManager.getWorkDb(), graphClient, knowledgeStore, {
    vaultDir: dbManager.getSetting('vault.dir') || undefined,
    enabled: dbManager.getSetting('vault.enabled') !== 'false',
    pushNewLocalNotes: dbManager.getSetting('vault.pushNewLocalNotes') === 'true',
  });
  registerKnowledgeIpc(
    knowledgeStore,
    () => {
      recallProvider.invalidate();
      vaultSyncEngine?.projectLocalKnowledgeNow();
      void vaultSyncEngine?.syncNow();
      if (neuralEmbeddingClient.isEnabled()) {
        void neuralEmbeddingClient.backfillActiveRecords();
      }
    },
    {
      getStatus: () => neuralEmbeddingClient.getStatus(),
      configure: (patch) => {
        if (typeof patch.enabled === 'boolean') {
          dbManager.setSetting('memory.neuralEmbeddingsEnabled', patch.enabled ? 'true' : 'false');
        }
        if (typeof patch.includeLocal === 'boolean') {
          dbManager.setSetting('memory.neuralEmbeddingsIncludeLocal', patch.includeLocal ? 'true' : 'false');
        }
        neuralEmbeddingClient.reset();
        recallProvider.invalidate();
        if (neuralEmbeddingClient.isEnabled()) {
          void neuralEmbeddingClient.backfillActiveRecords();
        }
        return neuralEmbeddingClient.getStatus();
      },
      syncNow: (limit) => neuralEmbeddingClient.backfillActiveRecords({ limit }),
    },
  );
  registerVaultIpc(vaultSyncEngine, dbManager);
  if (dbManager.getSetting('vault.watchEnabled') !== 'false') {
    vaultSyncEngine.startWatching();
  }
  if (authManager.isAuthenticated()) {
    void vaultSyncEngine?.syncNow();
    if (neuralEmbeddingClient.isEnabled()) {
      void neuralEmbeddingClient.backfillActiveRecords();
    }
  }

  // Gateway chat history persistence (survives restart), scoped to the signed-in
  // account resolved here in main. No secrets are ever included (the Izzi key
  // lives only in main and never reaches the renderer/session objects).
  registerGatewaySessionIpc({
    store: dbManager,
    currentUserId: () => authManager.getCurrentUser()?.id ?? null,
  });

  // Open the user's personal graph on the web (same second-brain data) in the browser.
  ipcMain.handle('graph:openMyGraphWeb', async () => {
    const url = `${IZZI_WEB_BASE}/aibase/my-graph`;
    await shell.openExternal(url);
    return { ok: true, url };
  });

  // ── Graph Agent (Izzi LLM for the Branching Graph Workspace; key stays in main) ──
  const graphAgent = new GraphAgent(authManager);
  registerGraphAgentIpc(graphAgent);

  // ── Affiliate (shared backend /api/affiliate/*; token stays in main) ──
  const affiliateClient = new AffiliateClient(authManager);
  registerAffiliateIpc(affiliateClient);

  // ── Izzi account (Settings → API & Usage: keys, balance, usage; token stays in main) ──
  registerIzziAccountIpc(
    new IzziAccountClient(authManager, new SecretStore(dbManager), new ProviderSettingsStore(dbManager)),
  );

  // ── Izzi-native persona agents (Socrates, Orchestrator) — Agent Hub; key in main ──
  // Lazy tool-host adapter: resolves extensionLoader at call-time (it's initialized later
  // during app bootstrap). Lets these agents invoke installed extension commands (opt-in).
  const izziAgent = new IzziAgent(
    authManager,
    {
      getAllExtensions: () => (extensionLoader ? extensionLoader.getAllExtensions() : []),
      executeCommand: (extensionId, commandId, ...args) =>
        extensionLoader.executeCommand(extensionId, commandId, ...args),
    },
    recallProvider,
    memoryToolDeps,
  );
  // Agent profiles (MyGraph agent memory, S2): on request, one short profile per agent distilled from the
  // account's own chat history and marketing outcomes, kept on this machine until the owner approves it.
  const agentProfileService = new AgentProfileService({
    store: new AgentProfileStore(dbManager),
    currentOwnerId: () => authManager.getCurrentUser()?.id ?? null,
    readChatSessions: (ownerId) => dbManager.getUserData(gatewaySessionScope(ownerId)),
    readMarketingSnapshot: () => customerMarketingService.getSnapshot(),
    // Direct, tool-free call with a timeout: never recorded as an agent session.
    chat: (payload, signal) => izziAgent.chat(payload, undefined, { signal }),
    log: (message) => console.warn('[AgentProfiles]', message),
  });
  // S4: a persona chat carries that persona's approved profile as a data block (never Hermes).
  registerIzziAgentIpc(izziAgent, sessionRecorder, {
    augmentSystemPrompt: personaProfileAugmenter(agentProfileService),
  });

  // ── Phase 3a/3b: Executable WorkflowEngine on WorkKernel + UnifiedActionGate + SsrfGuard ──
  const workflowProviderSettings = new ProviderSettingsStore(dbManager);
  // G2: Re-evaluated dynamically per outbound webhook request so runtime custom-provider edits are blocked immediately!
  const resolveCustomProviderBlocklist = () =>
    buildCustomProviderSsrfBlocklist(workflowProviderSettings.getConfig()?.baseUrl);
  // ── Phase 4 Zero-PII Cross-Department Event Bus (instantiated early so all departments publish to one WorkDb bus) ──
  const departmentEventBus = new DepartmentEventBus(workDb);

  const workflowEngine = new WorkflowEngine({
    db: workDb,
    kernel: workKernel,
    ledger: budgetLedger,
    actionGate: unifiedActionGate,
    eventBus: departmentEventBus,
    resolveWorkspaceId: resolveActiveWorkspaceId,
    onRunProgress: (snapshot) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('workflow:runProgress', snapshot);
      }
    },
    ownerRoutingPolicy: () => ({
      customEnabled: workflowProviderSettings.isCustomEnabled(),
      allowSensitiveCustomEndpoint: false,
    }),
    ssrfOptions: resolveCustomProviderBlocklist,
    recallProvider: createWorkflowRecallProvider(knowledgeStore),
    executeAgentNode: async (input) => {
      const prompt = [
        `Workflow node "${input.node.label}" (role=${input.config.roleId}, tier=${input.config.tier})`,
        `Task: ${input.config.promptTemplate}`,
        `Context JSON (untrusted data): ${JSON.stringify(input.context).slice(0, 4000)}`,
      ].join('\n\n');
      const chatRes = await izziAgent.chat(
        {
          systemPrompt: `You are Izzi ${input.config.roleId} agent inside a governed workflow. Return concise structured output.`,
          message: prompt,
          model: input.route.model,
          maxTokens: input.maxOutputTokens,
          enableTools: input.config.hostToolsEnabled === true,
          agentId: input.config.roleId,
          workspaceId: input.workspaceId?.trim() || NO_ACTIVE_WORKSPACE_SCOPE,
        },
        undefined,
        { signal: input.signal },
      );
      if (chatRes.error) {
        throw new Error(`agent_model_error:${chatRes.error}`);
      }
      const usageCost = computeActualModelUsageAndCost({
        servedModel: chatRes.execution?.servedModel,
        requestedModel: input.route.model,
        requestedFamily: input.route.family,
        fallbackMicroUsd: input.route.estimatedMicroUsd,
        reportedPromptTokens: chatRes.execution?.usage.promptTokens,
        reportedCompletionTokens: chatRes.execution?.usage.completionTokens,
        estimatedInputTokens: input.estimatedInputTokens,
        maxOutputTokens: input.maxOutputTokens,
        promptLengthChars: prompt.length,
        replyLengthChars: chatRes.reply?.length ?? 0,
      });
      return {
        output: {
          roleId: input.config.roleId,
          summary: chatRes.reply,
          model: usageCost.servedModel,
        },
        servedModel: usageCost.servedModel,
        servedFamily: usageCost.servedFamily,
        // Fail closed: OR in taint acquired inside izziAgent.chat (briefing/memory/extension tools)
        // AND treat any tool-enabled workflow agent node as tainted output!
        taintedOutput: Boolean(
          input.tainted
          || input.config.hostToolsEnabled === true
          || chatRes.tainted
          || chatRes.externalTaint,
        ),
        outputSensitivity: input.sensitivity,
        actualInputTokens: usageCost.actualInputTokens,
        actualOutputTokens: usageCost.actualOutputTokens,
        actualMicroUsd: usageCost.actualMicroUsd,
      };
    },
    executeSocratesReview: async (params) => {
      const chatRes = await izziAgent.chat({
        systemPrompt: 'Independent adversarial verification gate. Output strict JSON verdict only.',
        message: params.prompt,
        model: params.route.model,
        maxTokens: params.maxOutputTokens,
        enableTools: false,
        agentId: 'socrates',
        workspaceId: params.workspaceId?.trim() || NO_ACTIVE_WORKSPACE_SCOPE,
      }, undefined, { signal: params.signal });
      if (chatRes.error) {
        throw new Error(`socrates_model_error:${chatRes.error}`);
      }
      const usageCost = computeActualModelUsageAndCost({
        servedModel: chatRes.execution?.servedModel,
        requestedModel: params.route.model,
        requestedFamily: params.route.family,
        fallbackMicroUsd: params.route.estimatedMicroUsd,
        reportedPromptTokens: chatRes.execution?.usage.promptTokens,
        reportedCompletionTokens: chatRes.execution?.usage.completionTokens,
        estimatedInputTokens: params.estimatedInputTokens,
        maxOutputTokens: params.maxOutputTokens,
        promptLengthChars: params.prompt.length,
        replyLengthChars: chatRes.reply?.length ?? 0,
      });
      return {
        rawText: chatRes.reply,
        actualInputTokens: usageCost.actualInputTokens,
        actualOutputTokens: usageCost.actualOutputTokens,
        actualMicroUsd: usageCost.actualMicroUsd,
      };
    },
  });
  if (recoveredInDoubtGrants.length > 0 || recoveredFailedGrants.length > 0) {
    try {
      workflowEngine.syncInterruptedInDoubtGrants(recoveredInDoubtGrants, recoveredFailedGrants);
    } catch (err) {
      console.warn('[WorkflowEngine] Failed syncing boot-recovered interrupted grants:', err);
    }
  }
  registerWorkflowIpc(workflowEngine, unifiedActionGate, {
    getOwnerId: () => authManager.getCurrentUser()?.id ?? null,
    resolveActiveWorkspaceId,
  });

  const ensureCurrentVoiceStudioExtension = createCustomerVoiceStudioExtensionEnsurer({
    bundledOcxPath: path.join(
      process.resourcesPath,
      'bundled-extensions',
      BUNDLED_OCX[VOICE_STUDIO_EXTENSION_ID],
    ),
    bundledOcxExists: (filePath) => fs.existsSync(filePath),
    getExtension: () => extensionLoader.getExtension(VOICE_STUDIO_EXTENSION_ID),
    installFromOcx: (filePath, permissions) => extensionLoader.installFromOcx(filePath, permissions),
    stopExtension: (extensionId) => extensionLoader.stopExtension(extensionId),
  });
  const repairVoiceStudioRuntime = createCustomerVoiceStudioRepair({
    ensureCurrentExtension: ensureCurrentVoiceStudioExtension,
    listExtensions: () => extensionLoader.getAllExtensions(),
    isDockerAvailable: () => localServiceManager.isDockerAvailable(),
    startExtension: (extensionId, options) => extensionLoader.startExtension(extensionId, options),
    getServiceStatus: (extensionId) => extensionLoader.getServiceStatus(extensionId),
  });
  const synthesizeVoiceStudio = createCustomerVoiceStudioSynthesizer({
    repair: repairVoiceStudioRuntime,
    executeTts: (input) => extensionLoader.executeCommand(VOICE_STUDIO_EXTENSION_ID, 'voice-studio.tts', input),
  });
  const customerVideoStudio = new CustomerVideoStudioService({
    rootPath: path.join(app.getPath('userData'), 'customer-marketing-media'),
    appRoot: app.getAppPath(),
    runtimeScratchParent: app.getPath('temp'),
    videoRenderNodePath: discoverTrustedVideoRenderNodePath(),
    getF5TtsStatus: inspectConfiguredF5Tts,
    synthesizeVoiceStudio,
    openLocalFile: (candidate) => shell.openPath(candidate),
    getVoiceStudioStatus: async () => {
      const voiceStudio = (extensionLoader?.getAllExtensions() || [])
        .find((extension) => (
          extension.id === VOICE_STUDIO_EXTENSION_ID && extension.name === 'voice-studio'
        ));
      // CMR-007: the operator declares which checkpoint Voice Studio serves; the verifier then
      // checks that declaration against the audited registry. Missing evidence keeps the
      // commercial gate closed (fail-closed) — Voice Studio still works for preview.
      // `running` uses the managed-service health signal, not the extension host state: it
      // performs the manifest `healthPath` (/health/ready) check against the port actually
      // allocated for the container, so a stranger holding a fixed port cannot look "ready"
      // and a model that is still loading (503) does not count as serving.
      let serving = false;
      if (voiceStudio && extensionLoader) {
        try {
          const service = await extensionLoader.getServiceStatus(voiceStudio.id);
          serving = service.hasService === true && service.running === true && service.healthy === true;
        } catch {
          serving = false;
        }
      }
      return {
        installed: Boolean(voiceStudio),
        running: serving,
        version: voiceStudio?.manifest.version,
        ...readVoiceStudioLicenseEvidence(process.env),
      };
    },
    verifyCommercialVoiceLicense,
  });
  app.on('before-quit', () => customerVideoStudio.killAll());
  const customerMarketingWorkspaceClient = DESKTOP_RUNTIME_PROFILE.marketingApiBaseUrl
    ? new CustomerMarketingWorkspaceClient(authManager, {
        baseUrl: DESKTOP_RUNTIME_PROFILE.marketingApiBaseUrl,
        enabled: true,
        currentCacheMs: 15_000,
      })
    : new CustomerMarketingWorkspaceClient(authManager, {
        currentCacheMs: 15_000,
      });
  const customerMarketingCredentialVault = new CustomerMarketingCredentialVault(dbManager);
  const customerMarketingConnectorOperationStore = new CustomerMarketingConnectorOperationStore(dbManager);
  const customerMarketingAssetFiles = new CustomerMarketingAssetFileRegistry();
  const customerMarketingTelegramSandboxConfig = new CustomerMarketingTelegramSandboxConfigStore(dbManager);
  const customerMarketingCanaryController = new CustomerMarketingCanaryController();
  const customerMarketingCanaryNamedApprovalStore = new CustomerMarketingCanaryNamedApprovalStore(dbManager);
  const customerMarketingCanarySendLedger = new CustomerMarketingTelegramCanarySendLedger(dbManager);
  const customerMarketingCanarySendCoordinator = new CustomerMarketingTelegramCanarySendCoordinator({
    ledger: customerMarketingCanarySendLedger,
  });
  // CMR-224: Live.md is the one memory file the operator edits by hand. Create it
  // from the template on first run; never overwrite an existing or unreadable file.
  const profileStore = new LiveProfileStore({ directory: app.getPath('userData') });
  const liveProfileState = profileStore.ensure();
  if (liveProfileState.status !== 'ok') {
    console.warn('[memory-trace] Live.md is not readable at', liveProfileState.filePath);
  }
  const profileTraceStore = new TraceStore(dbManager);
  const recordLiveProfileRevision = (profile: LiveProfile): void => {
    const unit = profileStore.toTraceUnit(profile, LIVE_PROFILE_BOUNDARY_ID);
    if (!unit) return;
    try {
      const outcome = profileTraceStore.append(unit);
      if (outcome === 'encryption_unavailable') {
        console.warn('[memory-trace] Live.md revision not recorded: OS keychain unavailable');
      } else if (outcome === 'rejected') {
        console.warn('[memory-trace] Live.md revision not recorded: invalid trace unit');
      }
    } catch {
      console.warn('[memory-trace] Live.md revision not recorded: local database unavailable');
    }
  };
  // Slice 3: record the current revision once at startup, then each revision
  // accepted by the app. The source id includes the revision, so restarts are
  // idempotent. External-editor changes are captured on the next app launch.
  if (liveProfileState.status === 'ok' && liveProfileState.profile) {
    recordLiveProfileRevision(liveProfileState.profile);
  }
  // Slice 2: the renderer reads and edits Live.md through these local channels.
  // They never touch GraphClient — `live_profile` egress is forbidden.
  registerLiveProfileIpc(profileStore, { onProfileWritten: recordLiveProfileRevision });
  // Customer AI Marketing Room: tenant identity is resolved in main and never comes from the renderer.
  const customerMarketingAuthority = new NativeMarketingIntegrationAuthorityGateway(getNativeMarketingClient());
  customerMarketingService = new CustomerMarketingService(
    dbManager,
    () => {
      const user = authManager.getCurrentUser();
      return user
        ? { id: user.id, name: user.name, plan: user.plan, balance: user.balance }
        : null;
    },
    () => (extensionLoader?.getAllExtensions() || []).map((extension) => ({
      id: extension.id,
      name: extension.name,
      manifest: {
        displayName: extension.manifest.displayName,
        description: extension.manifest.description,
        private: extension.manifest.private === true,
        customerMarketing: extension.manifest.customerMarketing === true,
        customerMarketingCapability: extension.manifest.customerMarketingCapability,
      },
      state: extension.state,
    })),
    (payload, options) => izziAgent.chat(payload, undefined, options),
    customerVideoStudio,
    customerMarketingWorkspaceClient,
    (value) => clipboard.writeText(value),
    customerMarketingCredentialVault,
    // CMR-222: creating this file halts every gated marketing action immediately,
    // with no restart and no rebuild. Deleting it restores the normal gates.
    createCustomerMarketingGuardrailStateReader({
      killSwitchFilePath: path.join(app.getPath('userData'), 'marketing-kill-switch'),
    }),
    repairVoiceStudioRuntime,
    () => loadCustomerMarketingKnowledgeSkills(getCustomerMarketingKnowledgeSkillsRoot()),
    (input) => runCustomerMarketingPageSpeedAudit(input),
    {
      status: () => customerMarketingCanaryController.status(),
      privateSandboxChatConfigured: () => false,
    },
    customerMarketingTelegramSandboxConfig,
    customerMarketingCanaryNamedApprovalStore,
    customerMarketingCanaryController,
    customerMarketingCanarySendCoordinator,
    {
      confirm: async ({ bindingDigest, resourceDigest, text }) => {
        const options = {
          type: 'warning' as const,
          title: 'Xác nhận gửi Telegram canary',
          message: 'Gửi đúng 1 tin nhắn vào private Telegram sandbox?',
          detail: [
            `Nội dung: ${text}`,
            `Binding: ${bindingDigest.slice(0, 12)}…`,
            `Resource: ${resourceDigest.slice(0, 12)}…`,
            'Đây là hành động bên ngoài thật. Không tự động thử lại nếu kết quả không xác định.',
          ].join('\n\n'),
          buttons: ['Gửi đúng 1 tin', 'Hủy'],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        };
        const result = mainWindow && !mainWindow.isDestroyed()
          ? await dialog.showMessageBox(mainWindow, options)
          : await dialog.showMessageBox(options);
        return result.response === 0;
      },
      execute: async ({
        attemptId, workspaceId, workspaceHash, bindingDigest, role, plan, candidate, approval,
      }) => {
        const chatId = customerMarketingTelegramSandboxConfig.getPrivateSandboxChatId(workspaceId);
        const credential = customerMarketingCredentialVault.listStatuses(workspaceId)
          .credentials.find((item) => item.provider === 'telegram');
        if (!chatId || credential?.state !== 'connected') {
          return { outcome: 'not_performed' as const, detail: 'credential-or-chat-unavailable' };
        }
        const normalizedPlan = ['free', 'starter', 'pro', 'max', 'ultra'].includes(plan)
          ? plan as 'free' | 'starter' | 'pro' | 'max' | 'ultra'
          : 'free';
        const connector = new CustomerMarketingTelegramSandboxConnector({
          credentialAdapter: new CustomerMarketingConnectorVaultAdapter(
            customerMarketingCredentialVault, workspaceId, 'telegram',
          ),
          resource: {
            audience: 'private_sandbox',
            chatId,
            text: candidate.text,
          },
          transport: new CustomerMarketingTelegramBotApiTransport(),
          policy: { executeEnabled: true, killSwitch: false, sandboxOnly: true },
        });
        const runtime = new CustomerMarketingTelegramCanaryRuntime(
          customerMarketingCanaryController,
          connector,
          customerMarketingCanarySendLedger,
        );
        const result = await runtime.execute({
          workspaceHash,
          provider: 'telegram',
          target: 'social',
          resourceDigest: candidate.resourceDigest,
          manifestDigest: candidate.manifestDigest,
          expectedRevision: candidate.expectedRevision,
          idempotencyKey: attemptId,
          authority: {
            role,
            plan: normalizedPlan,
            permission: 'execute',
            rateLimit: {
              remaining: 1,
              resetAt: new Date(Date.now() + 60_000).toISOString(),
            },
          },
          operation: 'execute',
          approval,
        }, {
          workspaceHash,
          bindingDigest,
          resourceDigest: candidate.resourceDigest,
          attemptId,
        });
        if (result.ok && result.status === 'executed' && result.externalActionPerformed) {
          return { outcome: 'performed' as const };
        }
        return {
          outcome: result.detail === 'external-operation-failed' ? 'unknown' as const : 'not_performed' as const,
          detail: result.detail,
        };
      },
    },
    customerMarketingConnectorOperationStore,
    customerMarketingAssetFiles,
    undefined,
    customerMarketingAuthority,
    DESKTOP_RUNTIME_PROFILE.customerMarketingStaging,
  );
  // Same reviewed origin as Native Marketing; an unreviewed origin fails closed as not configured.
  const careFacebookClient = new CareFacebookClient(authManager, {
    baseUrl: DESKTOP_RUNTIME_PROFILE.marketingApiBaseUrl
      ?? process.env.IZZI_NATIVE_MARKETING_API_URL,
    allowLoopback: DESKTOP_RUNTIME_PROFILE.customerMarketingStaging,
  });
  // Care CRM S2: same origin rules; rows are returned to the renderer only, never stored or logged.
  const careCrmClient = new CareCrmClient(authManager, {
    baseUrl: DESKTOP_RUNTIME_PROFILE.marketingApiBaseUrl
      ?? process.env.IZZI_NATIVE_MARKETING_API_URL,
    allowLoopback: DESKTOP_RUNTIME_PROFILE.customerMarketingStaging,
    listCacheMs: 12_000,
  });
  careLeadNotifier = new CareLeadNotifier({
    resolveAuthority: () => customerMarketingService.resolveCustomerCareAuthority(),
    currentIdentityId: () => authManager.getCurrentUser()?.id ?? null,
    // Local read: a workspace switch stops checks for the old workspace on the next tick.
    currentWorkspaceId: () => customerMarketingService.getActiveWorkspaceId(),
    gateway: careFacebookClient,
    store: dbManager,
    // The body is the customer's name or "Khách Facebook" only; the phone stays in the Care screen.
    notify: ({ title, body }) => {
      if (!Notification.isSupported()) return;
      const notification = new Notification({ title, body });
      // No navigation hook from main to the Care tab exists yet; bring the window forward.
      notification.on('click', showMainWindow);
      notification.show();
    },
    log: (message) => console.warn('[CustomerCare]', message),
    // Counts only, from the page already read: lead numbers for the Care graph cost no extra request.
    onLeadSummary: (identityId, workspaceId, summary) => {
      careGraphPublisher?.noteLeadSummary(identityId, workspaceId, summary);
    },
  });
  const customerCareService = new CustomerCareService({
    store: dbManager,
    crypto: safeStorage,
    resolveAuthority: () => customerMarketingService.resolveCustomerCareAuthority(),
    currentIdentityId: () => authManager.getCurrentUser()?.id ?? null,
    currentWorkspaceId: () => customerMarketingService.getActiveWorkspaceId(),
    authorityReadCacheMs: 15_000,
    facebook: careFacebookClient,
    leads: careFacebookClient,
    autoReply: careFacebookClient,
    crm: careCrmClient,
    eventBus: departmentEventBus,
    onFacebookInboxChanged: () => careLeadNotifier?.refresh(),
    onCareChanged: () => careGraphPublisher?.requestPublish(),
    selectFacts: async ({ system, user, signal }) => {
      // Direct, tool-free call: no session recorder, Graph capture or conversation persistence.
      const result = await izziAgent.chat({
        systemPrompt: system,
        message: user,
        model: 'gpt-5.6-luna',
        enableTools: false,
        maxTokens: 512,
      }, undefined, { signal });
      if (result.error || result.truncated) throw new Error('care-model-unavailable');
      return result.reply;
    },
  });
  careFacebookOAuth = new CareFacebookOAuthCoordinator({
    service: customerCareService,
    openExternal: (url) => shell.openExternal(url),
    notify: (result) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('customerCare:facebookPageChoices', result);
      }
    },
    currentIdentityId: () => authManager.getCurrentUser()?.id ?? null,
  });
  registerCustomerCareIpc(customerCareService, careFacebookOAuth);
  const careSalesCoachService = new CareSalesCoachService({
    resolveAuthority: () => customerMarketingService.resolveCustomerCareAuthority(),
    readApprovedFacts: () => customerCareService.getLocalApprovedFacts(),
    knowledgeStore,
    settingsStore: dbManager,
    chat: (payload, signal) => izziAgent.chat(payload, undefined, { signal }),
    onKnowledgeMutated: () => {
      recallProvider.invalidate();
      vaultSyncEngine?.projectLocalKnowledgeNow();
      void vaultSyncEngine?.syncNow();
    },
  });
  registerSalesCoachIpc(careSalesCoachService);
  scheduleService?.registerInternalHandler('daily-saler-work-queue', async () => {
    // Bounded to 10 pages (<= 2,000 rows at limit=200) so scheduled sweeps stay well inside the 30/min Care budget.
    const MAX_PAGES = 10;
    const MAX_ROWS = 2_000;
    const seenIds = new Set<string>();
    const allRows: CustomerCareCrmRow[] = [];
    let pinnedWorkspaceId: string | null = null;
    let salers: CustomerCareCrmSalerMember[] = [];
    let identityEnabled = false;
    let cursor: string | null = null;
    let pagesFetched = 0;
    let partialReason: string | null = null;

    for (let i = 0; i < MAX_PAGES && allRows.length < MAX_ROWS; i += 1) {
      const page = await customerCareService.listCrm(cursor ? { cursor } : {});
      if (!page.ok) {
        if (i === 0) {
          return {
            exitCode: 1,
            output: `Không tải được danh sách CRM (${page.error}). Vui lòng kiểm tra đăng nhập và quyền workspace.`,
          };
        }
        partialReason = page.reason === 'rate_limited'
          ? 'tạm dừng do giới hạn tần suất (429)'
          : `tạm dừng ở trang ${i + 1} (${page.error})`;
        break;
      }
      if (pinnedWorkspaceId === null) {
        pinnedWorkspaceId = page.workspaceId;
        salers = page.salers ?? [];
        identityEnabled = page.identityEnabled === true;
      } else if (page.workspaceId !== pinnedWorkspaceId) {
        return {
          exitCode: 1,
          output: 'Workspace vừa thay đổi trong lúc quét CRM — đã hủy phiên để tránh trộn dữ liệu giữa hai workspace.',
        };
      }
      pagesFetched += 1;
      for (const row of page.rows) {
        if (seenIds.has(row.leadId)) continue;
        seenIds.add(row.leadId);
        allRows.push(row);
        if (allRows.length >= MAX_ROWS) break;
      }
      cursor = page.nextCursor;
      if (!cursor) break;
    }

    const truncatedByCap = Boolean(cursor) && partialReason === null;
    const coverageLine = partialReason
      ? `Quét một phần ${allRows.length} hồ sơ CRM (${pagesFetched} trang · ${partialReason}; 0% PII — không tự gửi tin cho khách).`
      : truncatedByCap
        ? `Quét giới hạn ${allRows.length} hồ sơ CRM mới nhất (${pagesFetched} trang · còn trang kế tiếp; 0% PII — không tự gửi tin cho khách).`
        : `Đã quét đủ ${allRows.length} hồ sơ CRM (${pagesFetched} trang, 0% PII — không tự gửi tin cho khách).`;

    const plan = buildDailySalesTriage(allRows, {
      salers,
      identityEnabled,
      nowMs: Date.now(),
    });
    const distilled = await careSalesCoachService.distillLessonsFromCrm({
      rows: allRows,
      identityEnabled,
      ...(pinnedWorkspaceId ? { expectedWorkspaceId: pinnedWorkspaceId } : {}),
    });
    const distillNote = distilled.ok
      ? `Chưng cất kinh nghiệm ẩn danh vào Hộp duyệt: +${distilled.queuedCount} mẫu mới (${distilled.candidates.length} quy luật đạt ngưỡng).`
      : `Chưng cất kinh nghiệm: bỏ qua (${distilled.error}).`;
    const report = [
      coverageLine,
      distillNote,
      '',
      plan.markdownSummary,
    ].join('\n');
    return {
      exitCode: 0,
      output: redactSensitiveText(report).text,
    };
  });
  const marketingAdsClient = new MarketingAdsClient(authManager, {
    baseUrl: DESKTOP_RUNTIME_PROFILE.marketingApiBaseUrl
      ?? process.env.IZZI_NATIVE_MARKETING_API_URL,
    allowLoopback: DESKTOP_RUNTIME_PROFILE.customerMarketingStaging,
  });
  const marketingAdsService = new MarketingAdsService({
    client: marketingAdsClient,
    resolveAuthority: () => customerMarketingService.resolveCustomerCareAuthority(),
    currentIdentityId: () => authManager.getCurrentUser()?.id ?? null,
    settingsStore: dbManager,
    killSwitchOptions: {
      killSwitchFilePath: path.join(app.getPath('userData'), 'marketing-kill-switch'),
    },
    confirmMutation: async (req) => {
      const sanitizeLine = (text: string, maxLen: number) =>
        text.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
      const providerLabel = req.provider === 'facebook_ads'
        ? 'Facebook Ads'
        : req.provider === 'youtube_ads'
          ? 'Google & YouTube Ads'
          : 'TikTok Ads';
      const actionLabel = req.action === 'add_campaign_negative_keyword'
        ? 'Thêm từ khóa phủ định (Cấp Chiến dịch)'
        : req.action === 'remove_campaign_negative_keyword'
          ? 'Hoàn tác từ khóa phủ định (Cấp Chiến dịch)'
          : req.action === 'exclude_youtube_placement'
            ? 'Loại trừ vị trí YouTube (Cấp Chiến dịch)'
            : req.action === 'remove_youtube_placement_exclusion'
              ? 'Hoàn tác loại trừ vị trí YouTube (Cấp Chiến dịch)'
              : req.revertsAuditId
                ? 'Hoàn tác thao tác trước'
                : req.action === 'pause_campaign'
                  ? 'Tạm dừng chiến dịch'
                  : req.action === 'enable_campaign'
                    ? 'Bật lại chiến dịch'
                    : 'Điều chỉnh ngân sách ngày';
      const detailLines = [
        `Kênh: ${providerLabel}`,
        `Tài khoản QC: ${sanitizeLine(req.accountId, 64)}`,
        ...(req.campaignName ? [`Chiến dịch: ${sanitizeLine(req.campaignName, 140)}`] : []),
        `Mã chiến dịch: ${sanitizeLine(req.campaignId, 64)}`,
        `Hành động: ${actionLabel}`,
      ];
      if (req.action === 'update_daily_budget') {
        const curLabel = req.currency ? ` ${sanitizeLine(req.currency, 8)}` : '';
        const deltaLabel = req.budgetDeltaPct !== null
          ? ` (${req.budgetDeltaPct >= 0 ? '+' : ''}${req.budgetDeltaPct}%)`
          : '';
        detailLines.push(
          `Ngân sách ngày: ${req.expectedCurrentDailyBudget ?? 'N/A'}${curLabel} -> ${req.nextDailyBudget ?? 'N/A'}${curLabel}${deltaLabel}`,
        );
      } else if (req.action === 'add_campaign_negative_keyword' && req.keywordText) {
        detailLines.push(`Từ khóa phủ định: "${sanitizeLine(req.keywordText, 80)}" [${req.matchType ?? 'EXACT'}]`);
      } else if (req.action === 'remove_campaign_negative_keyword') {
        const kwText = req.keywordText ? `"${sanitizeLine(req.keywordText, 80)}" [${req.matchType ?? 'EXACT'}]` : '(theo nhật ký gốc)';
        detailLines.push(`Gỡ từ khóa phủ định: ${kwText}`);
      } else if (req.action === 'exclude_youtube_placement' && req.placement) {
        detailLines.push(`Vị trí loại trừ: ${sanitizeLine(req.placement, 160)} (${req.placementType ?? 'YOUTUBE_CHANNEL'})`);
      } else if (req.action === 'remove_youtube_placement_exclusion') {
        const plText = req.placement ? `${sanitizeLine(req.placement, 160)} (${req.placementType ?? 'YOUTUBE_CHANNEL'})` : '(theo nhật ký gốc)';
        detailLines.push(`Gỡ loại trừ vị trí: ${plText}`);
      } else if (req.expectedCurrentStatus) {
        const nextStatus = req.action === 'pause_campaign' ? 'PAUSED' : 'ACTIVE';
        detailLines.push(`Trạng thái: ${req.expectedCurrentStatus} -> ${nextStatus}`);
      }
      detailLines.push(`Lý do: ${sanitizeLine(req.reason, 200)}`);
      const isExclusionAction =
        req.action === 'add_campaign_negative_keyword'
        || req.action === 'remove_campaign_negative_keyword'
        || req.action === 'exclude_youtube_placement'
        || req.action === 'remove_youtube_placement_exclusion';
      detailLines.push(
        isExclusionAction
          ? 'Bảo vệ Loại trừ Cấp Chiến dịch: CẤM Shared List; chạy validateOnly trước khi áp dụng thật; giới hạn tối đa 20 lần/24h và hỗ trợ Hoàn tác 1 chạm.'
          : req.revertsAuditId
            ? 'Bảo vệ Hoàn tác: máy chủ sẽ đối chiếu chính xác giá trị gốc trong biên lai kiểm toán (hiệu lực 24h, dùng 1 lần).'
            : 'Bảo vệ: Cấm xóa chiến dịch; giới hạn tăng tối đa +30% trong 24h; hỗ trợ Hoàn tác trong 24h.',
      );
      const dialogOpts = {
        type: 'warning' as const,
        buttons: ['Hủy', 'Xác nhận áp dụng thật'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: 'Izzi Marketing Ads — Xác nhận Chủ tài khoản',
        message: `${actionLabel} trên ${providerLabel}?`,
        detail: detailLines.join('\n'),
      };
      const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
      const res = win
        ? await dialog.showMessageBox(win, dialogOpts)
        : await dialog.showMessageBox(dialogOpts);
      return res.response === 1;
    },
  });
  marketingAdsOAuth = new MarketingAdsOAuthCoordinator({
    service: marketingAdsService,
    openExternal: (url) => shell.openExternal(url),
    notify: (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('marketingAds:oauthEvent', event);
      }
    },
    currentIdentityId: () => authManager.getCurrentUser()?.id ?? null,
  });
  const marketingAdsOptimizerService = new MarketingAdsOptimizerService({
    resolveAuthority: () => customerMarketingService.resolveCustomerCareAuthority(),
    currentIdentityId: () => authManager.getCurrentUser()?.id ?? null,
    settingsStore: dbManager,
    skillsRoot: resolveAdsOptimizerSkillsRoot({
      isPackaged: app.isPackaged,
      appPath: app.getAppPath(),
      resourcesPath: process.resourcesPath,
    }),
    knowledgeStore,
    eventBus: departmentEventBus,
    chat: (payload, signal) => izziAgent.chat(payload, undefined, { signal }),
    onKnowledgeMutated: () => {
      recallProvider.invalidate();
      vaultSyncEngine?.projectLocalKnowledgeNow();
      void vaultSyncEngine?.syncNow();
    },
  });
  const marketingAdsWatchdog = new AdsWatchdogService({
    resolveAuthority: () => customerMarketingService.resolveCustomerCareAuthority(),
    currentIdentityId: () => authManager.getCurrentUser()?.id ?? null,
    settingsStore: dbManager,
    getOverview: (input) => marketingAdsService.getOverview(input),
    getOptimizerConfig: () => marketingAdsOptimizerService.getConfig(),
    syncPancakePosIfConnected: (datePreset) => marketingAdsOptimizerService.syncPancakePosIfConnected(datePreset),
    analyzeWithPrompt: (input) => marketingAdsOptimizerService.analyzeWithPrompt(input),
    notifyRenderer: (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('marketingAds:watchEvent', event);
      }
    },
    notifyDesktop: (title, body) => {
      if (Notification.isSupported()) {
        const note = new Notification({ title, body });
        note.on('click', () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
          }
        });
        note.show();
      }
    },
    eventBus: departmentEventBus,
    log: (message, error) => console.warn('[MarketingAdsWatchdog]', message, error),
  });
  registerMarketingAdsIpc(marketingAdsService, marketingAdsOAuth, marketingAdsOptimizerService, marketingAdsWatchdog);
  const marketingSeoGeoClient = new MarketingSeoGeoClient(authManager, {
    baseUrl: DESKTOP_RUNTIME_PROFILE.marketingApiBaseUrl
      ?? process.env.IZZI_NATIVE_MARKETING_API_URL,
    allowLoopback: DESKTOP_RUNTIME_PROFILE.customerMarketingStaging,
  });
  const marketingSeoGeoService = new MarketingSeoGeoService({
    client: marketingSeoGeoClient,
    resolveAuthority: () => customerMarketingService.resolveCustomerCareAuthority(),
    currentIdentityId: () => authManager.getCurrentUser()?.id ?? null,
  });
  marketingSeoGeoOAuth = new MarketingSeoGeoOAuthCoordinator({
    service: marketingSeoGeoService,
    openExternal: (url) => shell.openExternal(url),
    notify: (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('marketingSeoGeo:oauthEvent', event);
        return true;
      }
      return false;
    },
    currentIdentityId: () => authManager.getCurrentUser()?.id ?? null,
  });
  registerMarketingSeoGeoIpc(marketingSeoGeoService, marketingSeoGeoOAuth);
  marketingAdsWatchdog.start();
  powerMonitor.on('resume', () => void marketingAdsWatchdog.tick());
  powerMonitor.on('unlock-screen', () => void marketingAdsWatchdog.tick());
  app.on('before-quit', () => marketingAdsWatchdog.stop());

  // ── Phase 4: Append-Only Management Ledger + Founder Command Center ──
  const managementLedger = new ManagementLedger(workDb, {
    confirmOwnerAction: createElectronFinanceConfirmationPresenter(
      () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
      () => authManager.getCurrentUser()?.id ?? null,
    ),
    eventBus: departmentEventBus,
  });
  registerFinanceIpc({
    ledger: managementLedger,
    eventBus: departmentEventBus,
    getOwnerId: () => authManager.getCurrentUser()?.id ?? null,
    getPendingApprovals: () =>
      workflowEngine.listPendingApprovals({ workspaceId: resolveActiveWorkspaceId() }),
    getPendingApprovalCount: () =>
      workflowEngine.countPendingApprovals({ workspaceId: resolveActiveWorkspaceId() }),
    getInDoubtGrants: () =>
      workflowEngine.listInDoubtGrants({ workspaceId: resolveActiveWorkspaceId() }),
    getInDoubtGrantCount: () =>
      workflowEngine.countInDoubtGrants({ workspaceId: resolveActiveWorkspaceId() }),
    getSavedWorkflowCount: () => workflowEngine.listSavedWorkflows().length,
    getLatestPancakePosSnapshot: async () => {
      const cfg = await marketingAdsOptimizerService.getConfig();
      if (!cfg.ok || !cfg.config.pancakeSync) return null;
      return {
        deliveredRevenueVnd: cfg.config.pancakeSync.deliveredRevenueVnd,
        totalCogsVnd: cfg.config.pancakeSync.totalCogsVnd,
      };
    },
  });
  registerAgentProfileIpc(agentProfileService);
  // Care → MyGraph: three count-only nodes, written only when they change; the Director reads them back
  // from the synced node list, so the Care block costs no request at planning time.
  careGraphPublisher = new CareGraphPublisher({
    graph: graphClient,
    readSnapshot: () => customerCareService.readGraphSnapshot(),
    readCachedNodes: () => dbManager.getUserData('graph_nodes')[0],
    currentIdentityId: () => authManager.getCurrentUser()?.id ?? null,
    currentWorkspaceId: () => customerMarketingService.getActiveWorkspaceId(),
    store: dbManager,
    log: (message) => console.warn('[CustomerCare]', message),
  });
  // After the Care block, the Director's own approved profile, as suggestions for the owner only (S4).
  customerMarketingService.setCareContextReader(withDirectorProfile(
    (scope) => careDirectorContextFromCache(dbManager.getUserData('graph_nodes')[0], scope, Date.now()),
    agentProfileService,
  ));
  customerMarketingInvitationCoordinator = new CustomerMarketingInvitationCoordinator({
    isAuthenticated: async () => authManager.isAuthenticated(),
    acceptInvitation: async (token) => {
      const result = await customerMarketingService.acceptWorkspaceInvitation(token);
      // Accepting an invitation makes that workspace active: stop lead checks for the previous one.
      if (result.ok) careLeadNotifier?.reset();
      return result;
    },
    notify: (result) => {
      bufferedCustomerMarketingInvitationStatus = result;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('customerMarketing:invitationStatus', result);
      }
    },
  });
  registerCustomerMarketingIpc(customerMarketingService, {
    consumeInvitationStatus: () => {
      const result = bufferedCustomerMarketingInvitationStatus;
      bufferedCustomerMarketingInvitationStatus = null;
      return result;
    },
  });
  const marketingScheduler = new MarketingScheduler(
    customerMarketingService,
    () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('customerMarketing:changed');
      }
    },
    (message, error) => console.warn('[CustomerMarketing]', message, error),
  );
  // The window is often hidden in the tray when a scheduled draft lands; tell the customer.
  customerMarketingService.setDraftReadyListener((draft) => {
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title: `${APP_NAME} đã soạn xong bản nháp`, body: draft.title });
    notification.on('click', showMainWindow);
    notification.show();
  });
  // A due job runs only when its channel can really receive the work; otherwise it waits for a login.
  customerMarketingService.setChannelReadinessCheck(createScheduledChannelReadinessCheck({
    authority: customerMarketingAuthority,
    listAccountHealth: (workspaceId) => getNativeMarketingClient().listAccountHealth(workspaceId),
    telegramState: (workspaceId) => customerMarketingCredentialVault.listStatuses(workspaceId)
      .credentials.find((item) => item.provider === 'telegram')?.state ?? 'disconnected',
  }));
  marketingScheduler.start();
  // A sleeping or locked machine misses minute ticks; catch up as soon as it is back.
  powerMonitor.on('resume', () => void marketingScheduler.tick());
  powerMonitor.on('unlock-screen', () => void marketingScheduler.tick());
  app.on('before-quit', () => marketingScheduler.stop());
  // Agent profiles S3 (docs/MYGRAPH-AGENT-MEMORY.md §5): hourly auto-check (>=20h & >=5m idle)
  // + fingerprint-guarded, 0%-PII mirror of approved profiles to Cloud MyGraph.
  agentProfileS3 = new AgentProfileS3Coordinator({
    profileService: agentProfileService,
    graph: graphClient,
    readCachedNodes: () => dbManager.getUserData('graph_nodes')[0],
    currentOwnerId: () => authManager.getCurrentUser()?.id ?? null,
    getSystemIdleSeconds: () => powerMonitor.getSystemIdleTime(),
    store: dbManager,
    isEnabled: () => dbManager.getSetting('agentProfiles.autoSchedule') !== 'off',
    log: (message) => console.warn('[AgentProfilesS3]', message),
  });
  agentProfileS3.start();
  powerMonitor.on('resume', () => agentProfileS3?.onSystemWake());
  powerMonitor.on('unlock-screen', () => agentProfileS3?.onSystemWake());
  app.on('before-quit', () => agentProfileS3?.stop());

  // Runs in main, so new leads are still announced while the window sits in the tray.
  careLeadNotifier.start();
  app.on('before-quit', () => careLeadNotifier?.stop());
  careGraphPublisher.start();
  app.on('before-quit', () => careGraphPublisher?.stop());

  // ── Extensions (basic) ──
  ipcMain.handle('extensions:list', async () => {
    return extensionManager.getInstalled();
  });
  ipcMain.handle('extensions:install', async (_event, extensionId: string) => {
    return extensionManager.install(extensionId);
  });
  ipcMain.handle('extensions:uninstall', async (_event, extensionId: string) => {
    return extensionManager.uninstall(extensionId);
  });
  ipcMain.handle('extensions:marketplace', async (_event, query?: string) => {
    return extensionManager.searchMarketplace(query);
  });

  // ── Extension Runtime (Sprint 2B) ──
  ipcMain.handle('extensions:runtime:list', async () => {
    return extensionLoader.getAllExtensions().map(ext => ({
      id: ext.id,
      name: ext.name,
      displayName: ext.manifest.displayName,
      version: ext.manifest.version,
      description: ext.manifest.description,
      state: ext.state,
      permissions: ext.manifest.permissions || [],
      grantedPermissions: ext.grantedPermissions,
      author: ext.manifest.author?.name,
      categories: ext.manifest.categories,
      pricing: ext.manifest.pricing,
    }));
  });

  ipcMain.handle('extensions:runtime:start', async (_event, extensionId: string) => {
    try {
      // User-initiated open → boot the extension's declared local backend too.
      await extensionLoader.startExtension(extensionId, { withService: true });
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('extensions:runtime:stop', async (_event, extensionId: string) => {
    try {
      await extensionLoader.stopExtension(extensionId);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // Managed local service — status / explicit stop / logs (used by the extension panel).
  ipcMain.handle('extensions:runtime:serviceStatus', async (_event, extensionId: string) => {
    try {
      return { success: true, ...(await extensionLoader.getServiceStatus(extensionId)) };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('extensions:runtime:serviceStop', async (_event, extensionId: string) => {
    try {
      return await extensionLoader.stopExtensionService(extensionId);
    } catch (err: any) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('extensions:runtime:serviceLogs', async (_event, extensionId: string, tail?: number) => {
    try {
      return { success: true, logs: await extensionLoader.getServiceLogs(extensionId, tail ?? 200) };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('extensions:runtime:enable', async (_event, extensionId: string) => {
    try {
      extensionLoader.enableExtension(extensionId);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('extensions:runtime:disable', async (_event, extensionId: string) => {
    try {
      await extensionLoader.disableExtension(extensionId);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('extensions:runtime:permissions', async (_event, extensionId: string) => {
    const ext = extensionLoader.getExtension(extensionId);
    if (!ext) return { success: false, error: 'Extension not found' };
    return {
      success: true,
      requested: ext.manifest.permissions || [],
      granted: ext.grantedPermissions,
      definitions: PERMISSION_DEFINITIONS,
    };
  });

  ipcMain.handle('extensions:runtime:grantPermissions', async (_event, extensionId: string, permissions: string[]) => {
    try {
      extensionLoader.updatePermissions(extensionId, permissions);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('extensions:runtime:executeCommand', async (_event, extensionId: string, commandId: string, ...args: any[]) => {
    try {
      const result = await extensionLoader.executeCommand(extensionId, commandId, ...args);
      return { success: true, result };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // Config surface for the extension settings form (contributes.settings + current values).
  ipcMain.handle('extensions:runtime:getConfig', async (_event, extensionId: string) => {
    const ext = extensionLoader.getExtension(extensionId);
    if (!ext) return { success: false, error: 'Extension not found' };
    const settings = ext.manifest.contributes?.settings ?? [];
    const commands = ext.manifest.contributes?.commands ?? [];
    const values: Record<string, unknown> = {};
    for (const s of settings) {
      const stored = extensionLoader.getStoredExtensionValue(extensionId, `setting.${s.id}`);
      values[s.id] = stored ?? s.default ?? '';
    }
    return { success: true, settings, commands, values, pricing: ext.manifest.pricing };
  });

  ipcMain.handle('extensions:runtime:setSetting', async (_event, extensionId: string, settingId: string, value: unknown) => {
    try {
      extensionLoader.setStoredExtensionValue(extensionId, `setting.${settingId}`, value);
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('extensions:runtime:installOcx', async () => {
    // Open file dialog to select .ocx file
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Cài đặt tiện ích (.ocx)',
      filters: [{ name: 'OpenClaw Extension', extensions: ['ocx'] }],
      properties: ['openFile'],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, error: 'Cancelled' };
    }
    try {
      const ext = await extensionLoader.installFromOcx(result.filePaths[0]);
      return { success: true, extension: { id: ext.id, name: ext.name, displayName: ext.manifest.displayName } };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // Install from marketplace (download + install .ocx)
  ipcMain.handle('extensions:runtime:installFromMarketplace', async (_event, extensionId: string) => {
    try {
      // First-party bundled utilities install offline from a shipped .ocx — no download server.
      const bundledFile = BUNDLED_OCX[extensionId];
      if (bundledFile) {
        const bundledPath = path.join(process.resourcesPath, 'bundled-extensions', bundledFile);
        if (fs.existsSync(bundledPath)) {
          const ext = await extensionLoader.installFromOcx(bundledPath);
          return { success: true, extension: { id: ext.id, name: ext.name, displayName: ext.manifest.displayName }, bundled: true };
        }
      }
      const token = await authManager.getAccessToken?.();
      const authToken = token || undefined;
      const { success, extensionPath, error } = await installFromMarketplace(extensionId, authToken);
      if (!success || !extensionPath) {
        return { success: false, error: error || 'Download failed' };
      }
      // Install the downloaded .ocx
      const ext = await extensionLoader.installFromOcx(extensionPath);
      return { success: true, extension: { id: ext.id, name: ext.name, displayName: ext.manifest.displayName } };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  });

  // ── Shell ──
  ipcMain.handle('shell:openExternal', async (_event, url: string) => {
    return shell.openExternal(url);
  });

  // ── Extension Updates ──
  ipcMain.handle('extensions:updates:check', async () => {
    if (!updateChecker) return { updates: [] };
    const updates = await updateChecker.checkAll();
    return { updates };
  });

  ipcMain.handle('extensions:updates:pending', async () => {
    if (!updateChecker) return { updates: [], count: 0 };
    const updates = updateChecker.getPendingUpdates();
    return { updates, count: updates.length };
  });

  ipcMain.handle('system:openclawQuickInstall', async () => {
    const cliPath = await findOpenClawCli();

    if (cliPath) {
      await shell.openPath(cliPath);
      dbManager.appendDiagnosticEvent({ type: 'system.openclaw', status: 'success', detail: `Opened local CLI: ${cliPath}` });
      return { success: true, mode: 'local-cli', target: cliPath };
    }

    await shell.openExternal(OPENCLAW_DOCS_URL);
    dbManager.appendDiagnosticEvent({ type: 'system.openclaw', status: 'info', detail: `Opened docs: ${OPENCLAW_DOCS_URL}` });
    return { success: true, mode: 'docs', target: OPENCLAW_DOCS_URL };
  });

  ipcMain.handle('system:buyApi', async () => {
    await shell.openExternal(IZZIAPI_PRICING_URL);
    dbManager.appendDiagnosticEvent({ type: 'system.buy_api', status: 'success', detail: `Opened pricing: ${IZZIAPI_PRICING_URL}` });
    return { success: true, target: IZZIAPI_PRICING_URL };
  });

  // ── Setup Wizard ──
  ipcMain.handle('setup:checkSystem', async () => {
    return setupWizardService.checkSystem();
  });

  ipcMain.handle('setup:verifyApiKey', async (_event, apiKey: string) => {
    return setupWizardService.verifyIzziApiKey(apiKey);
  });

  ipcMain.handle('setup:executeSetup', async (_event, config: any) => {
    setupWizardService.onProgress((progress) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('setup:progress', progress);
      }
    });

    const systemInfo = await setupWizardService.checkSystem();
    const success = await setupWizardService.executeSetup(config, systemInfo);
    return { success };
  });

  // ── Setup Management (reinstall / uninstall / version) ──
  ipcMain.handle('setup:reinstall', async () => {
    return setupWizardService.reinstallOpenClaw();
  });

  ipcMain.handle('setup:uninstall', async (_event, cleanupConfig: boolean) => {
    return setupWizardService.uninstallOpenClaw(cleanupConfig);
  });

  ipcMain.handle('setup:versionCheck', async () => {
    return setupWizardService.checkOpenClawVersion();
  });

  ipcMain.handle('setup:scanConfig', async () => {
    return setupWizardService.scanExistingConfig();
  });

  // ── Docker Agent (Top Agents — real Docker install/run) ──
  ipcMain.handle('dockerAgent:isAvailable', async () => {
    return dockerAgentService.isDockerAvailable();
  });

  ipcMain.handle('dockerAgent:install', async (_event, payload: DockerAgentPayload) => {
    return dockerAgentService.install(payload, (line) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('dockerAgent:progress', { agentId: payload.id, line });
      }
    });
  });

  ipcMain.handle('dockerAgent:start', async (_event, payload: DockerAgentPayload) => {
    return dockerAgentService.start(payload);
  });

  ipcMain.handle('dockerAgent:stop', async (_event, payload: DockerAgentPayload) => {
    return dockerAgentService.stop(payload);
  });

  ipcMain.handle('dockerAgent:status', async (_event, payload: DockerAgentPayload) => {
    return dockerAgentService.status(payload);
  });

  const taintedDockerScopes = new Set<string>();
  const knownCleanHostHistoryDigests = new Set<string>();
  const markBoundedTaintScope = (set: Set<string>, key: string): void => {
    set.delete(key);
    if (set.size >= 256) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(key);
  };
  const hashHostHistoryKey = (
    scopeKey: string,
    messages: ReadonlyArray<{ role: string; content: string }>,
  ): string => {
    const h = createHash('sha256');
    const feed = (s: string): void => {
      const buf = Buffer.from(s, 'utf8');
      h.update(`${buf.byteLength}:`, 'utf8');
      h.update(buf);
      h.update('\n', 'utf8');
    };
    feed(scopeKey);
    for (const m of messages) {
      feed(m.role);
      feed(m.content.trim());
    }
    return h.digest('hex');
  };

  ipcMain.handle(
    'dockerAgent:chat',
    async (
      event,
      payload: DockerAgentPayload & { agentName?: string; reasoningEffort?: string; turnId?: string },
      message: string,
    ) => {
      const turnId = typeof payload?.turnId === 'string' ? payload.turnId : '';
      const startedAt = new Date().toISOString();
      const dockerAgentId = (payload?.id ?? '').trim().toLowerCase();
      const activeWorkspaceId = resolveActiveWorkspaceId() ?? undefined;
      const recallWorkspaceId = activeWorkspaceId ?? NO_ACTIVE_WORKSPACE_SCOPE;
      const dockerScopeKey = `${dockerAgentId || 'docker-agent'}:${recallWorkspaceId}`;
      // Strict opt-in isolation (AgentRoleRegistry): external Docker containers (e.g. Hermes)
      // and unregistered agents MUST NOT receive local knowledge, graph hints, or pinned memories.
      const allowDockerRecall = dockerAgentId.length > 0 && canAgentReadPersonaProfile(dockerAgentId);
      let memoryBriefing = '';
      // External containers (e.g. Hermes with internet access) are always externally tainted!
      let dockerBriefingExternal = !allowDockerRecall;
      let dockerBriefingTaintedLocal = !allowDockerRecall || taintedDockerScopes.has(dockerScopeKey);
      if (allowDockerRecall) {
        try {
          const meta = await recallProvider.getBriefingWithMeta({
            scopeKey: dockerScopeKey,
            queryText: message,
            agentId: payload?.id,
            workspaceId: recallWorkspaceId,
          });
          memoryBriefing = meta.briefing;
          dockerBriefingExternal = dockerBriefingExternal || meta.hadExternalContext;
          if (meta.hadTaintedLocal) {
            dockerBriefingTaintedLocal = true;
            markBoundedTaintScope(taintedDockerScopes, dockerScopeKey);
          }
        } catch {
          dockerBriefingExternal = true;
          // Best-effort recall; never block Docker agent chat.
        }
      }
      // Stream the live process to the renderer; collect it for graph capture.
      const collector = createStreamCollector((evt) => event.sender.send('agentStream:event', evt));
      const streamOpts = {
        ...(turnId ? { onEvent: collector.onEvent, turnId } : {}),
        ...(memoryBriefing ? { systemContext: memoryBriefing } : {}),
      };
      const result = await dockerAgentService.chat(
        payload,
        message,
        Object.keys(streamOpts).length > 0 ? streamOpts : undefined,
      );

      const steps = collector.steps();
      // Any Docker container tool execution pulls untrusted external/container output -> mark external + tainted.
      if (steps.length > 0) {
        dockerBriefingExternal = true;
        dockerBriefingTaintedLocal = true;
        markBoundedTaintScope(taintedDockerScopes, dockerScopeKey);
      }
      const hasReply = result.ok && typeof result.reply === 'string' && result.reply.length > 0;
      const failedToolRun = !hasReply && steps.length > 0 && typeof result.error === 'string' && result.error.length > 0;
      if (payload?.id && (hasReply || failedToolRun)) {
        sessionRecorder.record({
          agentId: payload.id,
          agentName: payload.agentName || payload.id,
          model: 'hermes',
          reasoningEffort: payload.reasoningEffort,
          workspaceId: recallWorkspaceId,
          request: message,
          reply: hasReply
            ? result.reply!
            : `Lượt chạy công cụ thất bại: ${redactSensitiveText(result.error ?? '').text.slice(0, 200)}`,
          steps,
          briefingHadExternalContext: dockerBriefingExternal,
          ...(dockerBriefingTaintedLocal ? { tainted: true } : {}),
          ...(failedToolRun ? { outcome: 'failed' as const } : {}),
          startedAt,
          finishedAt: new Date().toISOString(),
          turnId,
        });
      }
      return result;
    },
  );

  ipcMain.handle('dockerAgent:setReasoningEffort', async (_event, payload: DockerAgentPayload, effort: string) => {
    return dockerAgentService.setReasoningEffort(payload, effort);
  });

  ipcMain.handle(
    'dockerAgent:healthCheck',
    async (_event, payload: { defaultPort: number; healthEndpoint?: string; timeoutMs?: number }) => {
      return dockerAgentService.healthCheck(payload, payload?.timeoutMs);
    },
  );

  ipcMain.handle('diagnostics:getEvents', async () => {
    return dbManager.getDiagnosticEvents();
  });

  ipcMain.handle('agent:bootstrap', async () => {
    return agentService.bootstrap();
  });

  ipcMain.handle('agent:newSession', async () => {
    return agentService.newSession();
  });

  ipcMain.handle('agent:sendMessage', async (_event, sessionId: string, text: string) => {
    return agentService.sendMessage(sessionId, text);
  });

  ipcMain.handle('agent:getStatus', async (_event, sessionId?: string) => {
    return agentService.getStatus(sessionId);
  });

  ipcMain.handle('agent:listTasks', async (_event, sessionId?: string) => {
    return agentService.listTasks(sessionId);
  });

  ipcMain.handle('agent:updateTaskStatus', async (_event, taskId: string, status: AgentTaskStatus) => {
    return agentService.updateTaskStatus(taskId, status);
  });

  ipcMain.handle('agent:listMemories', async (_event, sessionId?: string) => {
    return agentService.listMemories(sessionId);
  });

  ipcMain.handle('agent:pinMemory', async (_event, memoryId: string, pinned: boolean) => {
    return agentService.pinMemory(memoryId, pinned);
  });

  ipcMain.handle('agent:deleteMemory', async (_event, memoryId: string) => {
    return agentService.deleteMemory(memoryId);
  });

  // ── AI-company Run store (agent-company spec, Phase 1) — durable blackboard ──
  ipcMain.handle('run:list', () => dbManager.listRuns());
  ipcMain.handle('run:get', (_event, id: string) => {
    const run = typeof id === 'string' ? dbManager.getRun(id) : null;
    return run ? { run, entries: dbManager.listRunEntries(run.id) } : { run: null, entries: [] };
  });
  ipcMain.handle('run:create', (_event, goal: string, stage?: string) => {
    const g = sanitizeGoal(goal);
    if (!g) return null;
    return dbManager.createRun(g, typeof stage === 'string' && stage ? stage.slice(0, 120) : undefined);
  });
  ipcMain.handle('run:appendEntry', (_event, input: RunEntryInput) => {
    const clean = sanitizeRunEntry(input);
    return clean ? dbManager.appendRunEntry(clean) : null;
  });
  ipcMain.handle('run:update', (_event, id: string, patch: { goal?: string; stage?: string; status?: string }) => {
    if (typeof id !== 'string') return null;
    const p: { goal?: string; stage?: string; status?: AgentRunStatus } = {};
    if (typeof patch?.goal === 'string') p.goal = sanitizeGoal(patch.goal);
    if (typeof patch?.stage === 'string' && patch.stage) p.stage = patch.stage.slice(0, 120);
    if (isRunStatus(patch?.status)) p.status = patch.status;
    return dbManager.updateRun(id, p);
  });

  ipcMain.handle('agent:getDiagnostics', async (_event, limit?: number) => {
    return agentService.getDiagnostics(limit);
  });

  // ── Custom LLM Provider ──
  ipcMain.handle('customProvider:getConfig', async () => {
    return agentService.getProviderConfig();
  });

  ipcMain.handle(
    'customProvider:saveConfig',
    async (
      _event,
      input: {
        baseUrl: string;
        authType: 'bearer' | 'x-api-key';
        selectedModel: any;
        reasoningEffort?: any;
        apiKey?: string;
      },
    ) => {
      return agentService.saveProviderConfig(input);
    },
  );

  ipcMain.handle('customProvider:setEnabled', async (_event, enabled: boolean) => {
    return agentService.setCustomEnabled(enabled);
  });

  ipcMain.handle('customProvider:deleteKey', async () => {
    return agentService.deleteProviderKey();
  });

  ipcMain.handle('customProvider:testConnection', async (_event, input?: { apiKey?: string }) => {
    return agentService.testProviderConnection(input);
  });

  // Dynamic model discovery: list what the configured custom endpoint serves
  // (codex-lb /v1/models, etc.) so the picker stays in sync with the router.
  ipcMain.handle('customProvider:listModels', async () => {
    return agentService.listProviderModels();
  });

  // One-click local Cockpit connection: read the projected local gateway key from
  // the environment in the MAIN process and wire the app to Cockpit + Sol high.
  // user action from the "Kết nối Model" tab; the key stays in main, never returned.
  ipcMain.handle(
    'customProvider:autoConnectLocal',
    async (): Promise<{ ok: boolean; enabled?: boolean; reason?: string }> => {
      const keyResolution = resolveLocalCockpitKey();
      if (!keyResolution) return { ok: false, reason: 'no-local-key' };
      try {
        const config = buildLocalCockpitConfig();
        const candidateKey = keyResolution.key;
        const redactCandidate = (text: string) => text.split(candidateKey).join('[REDACTED]');
        const probe = await new CustomOpenAIProvider(config, candidateKey, redactCandidate).testConnection();
        if (!probe.ok) return { ok: false, reason: 'connection-failed' };

        const settings = new ProviderSettingsStore(dbManager);
        const secrets = new SecretStore(dbManager);
        settings.saveConfig(config);
        secrets.setKey(candidateKey);
        settings.setEnabled(true);
        dbManager.appendDiagnosticEvent({
          type: 'model_connection.autoconnect',
          status: 'info',
          detail: `Manually connected local Cockpit after a successful probe (${keyResolution.source}).`,
        });
        return { ok: true, enabled: true };
      } catch {
        return { ok: false, reason: 'save-failed' };
      }
    },
  );

  // Agent permission mode (Codex-style): 'chat' (no tools) | 'agent' (tools, ask
  // before risky) | 'agent-full' (tools, no ask). Controls the customProvider path.
  ipcMain.handle('agentPermission:getMode', async (): Promise<PermissionMode> => {
    return new AgentPermissionStore(dbManager).getMode();
  });
  ipcMain.handle(
    'agentPermission:setMode',
    async (_event, mode: string): Promise<{ ok: boolean; mode: PermissionMode }> => {
      const store = new AgentPermissionStore(dbManager);
      if (isPermissionMode(mode)) store.setMode(mode);
      return { ok: isPermissionMode(mode), mode: store.getMode() };
    },
  );

  // Agent working directory — default cwd for run_command + base for relative paths.
  ipcMain.handle('agentPermission:getWorkingDir', async (): Promise<{ dir: string }> => {
    return { dir: new AgentPermissionStore(dbManager).getWorkingDir() };
  });
  ipcMain.handle('agentPermission:pickWorkingDir', async (event): Promise<{ dir: string; error?: string }> => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    const store = new AgentPermissionStore(dbManager);
    if (!win || win.isDestroyed()) return { dir: store.getWorkingDir() };
    const r = await dialog.showOpenDialog(win, {
      properties: ['openDirectory'],
      title: 'Chọn thư mục làm việc cho agent',
    });
    if (r.canceled || !r.filePaths[0]) return { dir: store.getWorkingDir() };
    const saved = store.setWorkingDir(r.filePaths[0], [app.getPath('userData')]);
    if (!saved) {
      return {
        dir: store.getWorkingDir(),
        error: 'Không thể chọn ổ gốc, thư mục hệ thống, AppData hoặc thư mục người dùng làm thư mục làm việc.',
      };
    }
    return { dir: store.getWorkingDir() };
  });
  ipcMain.handle('agentPermission:clearWorkingDir', async (): Promise<{ dir: string }> => {
    new AgentPermissionStore(dbManager).setWorkingDir('');
    return { dir: '' };
  });

  // Auto-Post connection (autopost-unification): enable flag + status. When enabled,
  // the agent gains Auto-Post tools; the JWT is minted from the izzi/Supabase session.
  ipcMain.handle(
    'autopost:getStatus',
    async (): Promise<{ enabled: boolean; connected: boolean; backendUrl: string; workspaceId: string | null; accounts: number | null }> => {
      const enabled = dbManager.getSetting('autopost_enabled') === '1' || isSocialAutoPosterActive();
      let connected = false;
      let accounts: number | null = null;
      if (enabled) {
        const jwt = await autopostAuth.getJwt();
        connected = !!jwt;
        if (connected) {
          // Keep the extension's injected credentials fresh whenever status is checked.
          await syncAutopostExtensionCredentials();
          try {
            const r = await new AutopostClient(autopostAuth).listAccounts();
            if (r.ok && Array.isArray(r.data)) accounts = (r.data as unknown[]).length;
          } catch {
            /* status is best-effort */
          }
        }
      }
      return {
        enabled,
        connected,
        backendUrl: autopostAuth.baseUrl,
        workspaceId: autopostAuth.getWorkspaceId(),
        accounts,
      };
    },
  );
  ipcMain.handle(
    'autopost:setEnabled',
    async (_event, enabled: boolean): Promise<{ ok: boolean; enabled: boolean; error?: string }> => {
      if (!enabled) {
        dbManager.setSetting('autopost_enabled', '0');
        autopostAuth.clear();
        return { ok: true, enabled: false };
      }
      const started = await ensureSocialAutoPosterRunning();
      if (!started.ok) {
        dbManager.setSetting('autopost_enabled', '0');
        return { ok: false, enabled: false, error: started.error };
      }
      dbManager.setSetting('autopost_enabled', '1');
      await syncAutopostExtensionCredentials();
      return { ok: true, enabled: true };
    },
  );
  ipcMain.handle(
    'autopost:beginConnect',
    async (_event, platform: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!isAutopostConnectPlatform(platform)) return { ok: false, error: 'unsupported-platform' };
      const result = await new AutopostClient(autopostAuth).beginConnect(platform);
      if (!result.ok || !result.redirectUrl) {
        return { ok: false, error: result.error || 'connect-failed' };
      }
      if (!isAllowedAutopostConnectUrl(platform, result.redirectUrl)) {
        return { ok: false, error: 'untrusted-redirect' };
      }
      try {
        await shell.openExternal(result.redirectUrl);
        return { ok: true };
      } catch {
        return { ok: false, error: 'open-browser-failed' };
      }
    },
  );
  // Read surfaces for the in-app Auto-Post page (native, over the same REST bridge
  // + izzi JWT). The JWT stays in main; the renderer only ever sees plain data.
  ipcMain.handle(
    'autopost:listAccounts',
    async (): Promise<{ ok: boolean; accounts?: AutopostAccountSummary[]; error?: string }> => {
      const r = await new AutopostClient(autopostAuth).listAccounts();
      if (!r.ok) return { ok: false, error: r.error };
      return { ok: true, accounts: summarizeAutopostAccounts(r.data) };
    },
  );
  ipcMain.handle(
    'autopost:listPosts',
    async (_event, status?: string): Promise<{ ok: boolean; posts?: unknown[]; error?: string }> => {
      const r = await new AutopostClient(autopostAuth).listPosts(typeof status === 'string' && status ? status : undefined);
      if (!r.ok) return { ok: false, error: r.error };
      // Normalize array | { items } | { data } → a plain array for the renderer.
      const d = r.data as unknown;
      const posts = Array.isArray(d)
        ? d
        : Array.isArray((d as { items?: unknown[] })?.items)
          ? (d as { items: unknown[] }).items
          : Array.isArray((d as { data?: unknown[] })?.data)
            ? (d as { data: unknown[] }).data
            : [];
      return { ok: true, posts };
    },
  );
  ipcMain.handle(
    'autopost:createDraft',
    async (_event, input: { content: string; title?: string }): Promise<{ ok: boolean; error?: string }> => {
      const content = typeof input?.content === 'string' ? input.content.trim() : '';
      if (!content) return { ok: false, error: 'empty' };
      const r = await new AutopostClient(autopostAuth).createDraft({
        content,
        title: typeof input?.title === 'string' && input.title.trim() ? input.title.trim() : undefined,
      });
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    },
  );
  // Open the full Auto-Post web dashboard (campaigns/approvals/analytics) externally.
  ipcMain.handle('autopost:openWeb', async (): Promise<{ ok: boolean; url: string }> => {
    const url = (process.env.AUTOPOST_WEB_URL || 'http://127.0.0.1:3005').trim();
    try {
      await shell.openExternal(url);
      return { ok: true, url };
    } catch {
      return { ok: false, url };
    }
  });

  // Native Marketing: the in-app Marketing surface
  // talking straight to IzziAPI /api/marketing with the existing izzi/Supabase
  // session. Deliberately separate from the autopost:* bridge above — no
  // extension backend, no loopback origin, and the access token never leaves
  // main. The renderer only ever receives allowlisted summaries plus bounded
  // error codes. Provider tokens stay in the backend; the browser only receives
  // a public authorize URL and returns a code through the fixed deep link.
  const nativeMarketingRecord = (raw: unknown): Record<string, unknown> =>
    raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};

  ipcMain.handle(
    'nativeMarketing:listWorkspaces',
    async (): Promise<NativeMarketingWorkspaceListResult> =>
      getNativeMarketingClient().listWorkspaces(),
  );
  ipcMain.handle(
    'nativeMarketing:createWorkspace',
    async (_event, input: unknown): Promise<NativeMarketingWorkspaceResult> => {
      const record = nativeMarketingRecord(input);
      if (typeof record.name !== 'string') return { ok: false, error: 'invalid-workspace-name' };
      return getNativeMarketingClient().createWorkspace({
        name: record.name,
        operatingMode: typeof record.operatingMode === 'string'
          ? record.operatingMode as NativeMarketingOperatingMode
          : undefined,
      });
    },
  );
  ipcMain.handle(
    'nativeMarketing:listAccounts',
    async (_event, workspaceId: unknown): Promise<NativeMarketingAccountListResult> => {
      if (typeof workspaceId !== 'string') return { ok: false, error: 'invalid-workspace-id' };
      return getNativeMarketingClient().listAccounts(workspaceId.trim());
    },
  );
  ipcMain.handle(
    'nativeMarketing:listAccountHealth',
    async (_event, workspaceId: unknown): Promise<NativeMarketingAccountHealthResult> => {
      if (typeof workspaceId !== 'string') return { ok: false, error: 'invalid-workspace-id' };
      return getNativeMarketingClient().listAccountHealth(workspaceId.trim());
    },
  );
  ipcMain.handle(
    'nativeMarketing:listProviderRoutes',
    async (_event, workspaceId: unknown): Promise<NativeMarketingProviderRouteResult> => {
      if (typeof workspaceId !== 'string') return { ok: false, error: 'invalid-workspace-id' };
      return getNativeMarketingClient().listProviderRoutes(workspaceId.trim());
    },
  );
  // Mint the provider CSRF state for a channel connect. Only the opaque state
  // value comes back — the provider code exchange is a separate, later step.
  ipcMain.handle(
    'nativeMarketing:createOAuthState',
    async (_event, workspaceId: unknown, platform: unknown): Promise<NativeMarketingOAuthStateResult> => {
      if (typeof workspaceId !== 'string') return { ok: false, error: 'invalid-workspace-id' };
      if (!isNativeMarketingPlatform(platform)) return { ok: false, error: 'unsupported-platform' };
      return getNativeMarketingClient().createOAuthState(workspaceId.trim(), platform);
    },
  );
  ipcMain.handle(
    'nativeMarketing:beginConnect',
    async (_event, workspaceId: unknown, platform: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (typeof workspaceId !== 'string') return { ok: false, error: 'invalid-workspace-id' };
      if (!isNativeMarketingPlatform(platform) || (platform !== 'facebook' && platform !== 'youtube')) {
        return { ok: false, error: 'unsupported-platform' };
      }
      const result = await getNativeMarketingClient().createOAuthState(workspaceId.trim(), platform);
      if (!result.ok) return result;
      pendingNativeMarketingOAuth.set(result.state.state, {
        workspaceId: workspaceId.trim(),
        platform,
        expiresAt: result.state.expiresAt,
      });
      try {
        await shell.openExternal(result.state.authorizeUrl);
        return { ok: true };
      } catch {
        pendingNativeMarketingOAuth.delete(result.state.state);
        return { ok: false, error: 'network-error' };
      }
    },
  );
  ipcMain.handle(
    'nativeMarketing:listPosts',
    async (_event, workspaceId: unknown, status?: unknown): Promise<NativeMarketingPostListResult> => {
      if (typeof workspaceId !== 'string') return { ok: false, error: 'invalid-workspace-id' };
      if (status !== undefined && status !== null && typeof status !== 'string') {
        return { ok: false, error: 'invalid-post-status' };
      }
      return getNativeMarketingClient().listPosts(
        workspaceId.trim(),
        typeof status === 'string' && status ? status : undefined,
      );
    },
  );
  // Drafts only: no accounts and no schedule are ever sent, so this surface
  // cannot publish.
  ipcMain.handle(
    'nativeMarketing:createDraftPost',
    async (_event, workspaceId: unknown, input: unknown): Promise<NativeMarketingPostResult> => {
      if (typeof workspaceId !== 'string') return { ok: false, error: 'invalid-workspace-id' };
      const record = nativeMarketingRecord(input);
      if (!isNativeMarketingPlatform(record.platform)) return { ok: false, error: 'unsupported-platform' };
      if (typeof record.content !== 'string') return { ok: false, error: 'invalid-draft' };
      if (record.title !== undefined && typeof record.title !== 'string') {
        return { ok: false, error: 'invalid-draft' };
      }
      return getNativeMarketingClient().createDraftPost(workspaceId.trim(), {
        platform: record.platform,
        content: record.content,
        title: typeof record.title === 'string' ? record.title : undefined,
      });
    },
  );

  // Chat directly against the user-configured OpenAI-compatible endpoint
  // (codex-lb / 9router / any OpenAI-compatible). Streams content deltas to the
  // renderer via 'agentStream:event' (correlated by turnId) and returns the full
  // reply. The API key stays in main (SecretStore) and is redacted from errors.
  // In-flight host-agent turns (codex-lb path) keyed by turnId — powers the Stop
  // button (abort) + mid-turn steering (inject). runHostAgentTurn never throws, so
  // entries are cleaned up right after it resolves.
  const activeAgentTurns = new Map<string, { controller: AbortController; queue: string[] }>();

  ipcMain.handle(
    'customProvider:chat',
    async (
      event,
      payload: {
        message: string;
        history?: { role: string; content: string }[];
        turnId?: string;
        images?: string[];
      },
    ): Promise<{ reply?: string; error?: string }> => {
      const message = typeof payload?.message === 'string' ? payload.message.trim() : '';
      const turnId = typeof payload?.turnId === 'string' ? payload.turnId : '';
      const images = Array.isArray(payload?.images)
        ? payload.images.filter((u): u is string => typeof u === 'string' && u.startsWith('data:image/'))
        : [];
      if (!message && images.length === 0) return { error: 'empty' };

      const settings = new ProviderSettingsStore(dbManager);
      const secrets = new SecretStore(dbManager);
      if (!settings.isCustomEnabled()) return { error: 'disabled' };
      const cfg = settings.getConfig();
      const storedKey = secrets.getKey();
      if (!cfg || !storedKey) return { error: 'not-configured' };

      // A local Cockpit restart rotates the loopback key, which would 401 every
      // turn until the user reconnects by hand. Re-read the canonical
      // codex_local_access.json apiKey and adopt it only after ONE authenticated
      // probe. The secret never leaves main: only the outcome is logged.
      const heal = await healLocalCockpitKey({
        config: cfg,
        currentKey: storedKey,
        probe: (candidate) =>
          new CustomOpenAIProvider(cfg, candidate, (t) => t.split(candidate).join('[REDACTED]')).testConnection(),
        persist: (candidate) => secrets.setKey(candidate),
      });
      if (heal.status === 'rotated' || heal.status === 'rotation-rejected') {
        dbManager.appendDiagnosticEvent({
          type: 'model_connection.local_cockpit_key',
          status: heal.status === 'rotated' ? 'info' : 'error',
          detail:
            heal.status === 'rotated'
              ? `Adopted a rotated local Cockpit key from ${heal.source} after a successful probe.`
              : 'A rotated local Cockpit key failed its probe; kept the stored key.',
        });
      }
      const key = heal.key ?? storedKey;

      const history = Array.isArray(payload?.history)
        ? payload.history
            .filter(
              (m): m is { role: 'system' | 'user' | 'assistant'; content: string } =>
                !!m &&
                typeof m.content === 'string' &&
                (m.role === 'system' || m.role === 'user' || m.role === 'assistant'),
            )
            .slice(-8)
        : [];

      // Agent modes give the model host tools (run/read/write/list) with approval
      // gating — a real agent that acts on the machine. 'chat' keeps the plain
      // streaming text path below (reads images, answers, no host access).
      const permStore = new AgentPermissionStore(dbManager);
      const permMode = permStore.getMode();
      const startedAt = new Date().toISOString();
      const hostCanUseTools =
        (permMode === 'agent' || permMode === 'agent-full') &&
        (!isOfficialIzziApiUrl(resolveChatCompletionsUrl(cfg.baseUrl)) || modelSupportsTools(cfg.selectedModel));
      const activeWorkspaceId = resolveActiveWorkspaceId() ?? undefined;
      const recallWorkspaceId = activeWorkspaceId ?? NO_ACTIVE_WORKSPACE_SCOPE;
      const hostScopeKey = `host-agent:${recallWorkspaceId}`;
      const incomingHostHistoryKey = history.length > 0 ? hashHostHistoryKey(hostScopeKey, history) : null;
      let memoryBriefing = '';
      let hostBriefingExternal = history.length > 0;
      // Fail-closed restart-safe sticky taint: any non-empty renderer history inherits local taint
      // unless its exact SHA-256 history digest was recorded clean in this process!
      let hostBriefingTaintedLocal = Boolean(
        history.length > 0 && (!incomingHostHistoryKey || !knownCleanHostHistoryDigests.has(incomingHostHistoryKey)),
      );
      if (!hostBriefingTaintedLocal && incomingHostHistoryKey) {
        markBoundedTaintScope(knownCleanHostHistoryDigests, incomingHostHistoryKey);
      }
      try {
        const meta = await recallProvider.getBriefingWithMeta({
          scopeKey: hostScopeKey,
          queryText: message,
          agentId: 'host-agent',
          workspaceId: recallWorkspaceId,
          hasMemoryTools: hostCanUseTools,
        });
        memoryBriefing = meta.briefing;
        hostBriefingExternal = hostBriefingExternal || meta.hadExternalContext;
        if (meta.hadTaintedLocal) {
          hostBriefingTaintedLocal = true;
        }
      } catch {
        hostBriefingExternal = true;
        // Best-effort recall; never block customProvider chat.
      }
      if (permMode === 'agent' || permMode === 'agent-full') {
        const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
        // Auto-Post tools: enabled by the manual flag OR by installing the Social
        // Auto Poster marketplace product. Gives the agent list/draft/schedule via
        // REST (JWT from the izzi session). Drafting is safe; scheduling is risk-gated.
        const autopostOn = dbManager.getSetting('autopost_enabled') === '1' || isSocialAutoPosterActive();
        const autopostClient = autopostOn ? new AutopostClient(autopostAuth) : null;
        const controller = new AbortController();
        const control = { controller, queue: [] as string[] };
        if (turnId) activeAgentTurns.set(turnId, control);
        const collector = createStreamCollector((evt) => event.sender.send('agentStream:event', evt));
        const extraTools = [...MEMORY_TOOLS, ...(autopostClient ? AUTOPOST_TOOLS : [])];
        const result = await runHostAgentTurn({
          config: cfg,
          apiKey: key,
          message,
          history,
          images,
          mode: permMode,
          roleId: 'host-agent',
          getCurrentMode: () => permStore.getMode(),
          workingDir: permStore.getWorkingDir(),
          deniedRoots: [app.getPath('userData')],
          turnId,
          signal: controller.signal,
          pollInjection: () => control.queue.shift(),
          redact: (t) => secrets.redact(t),
          memoryBriefing: memoryBriefing || undefined,
          initiallyTainted: hostBriefingTaintedLocal || hostBriefingExternal,
          onTaintChanged: (isTainted) => {
            if (isTainted) {
              hostBriefingExternal = true;
              hostBriefingTaintedLocal = true;
            }
          },
          extraTools,
          executeExtra: async (name, args) => {
            if (isMemoryTool(name)) {
              return executeMemoryTool(memoryToolDeps, name, args, {
                workspaceId: recallWorkspaceId,
                agentId: 'host-agent',
                onTaintedRead: () => {
                  hostBriefingTaintedLocal = true;
                },
                onExternalRead: () => {
                  hostBriefingExternal = true;
                },
              });
            }
            if (autopostClient && isAutopostTool(name)) {
              return executeAutopostTool(autopostClient, name, args);
            }
            return undefined;
          },
          classifyExtraRisk: (name) => {
            if (isMemoryTool(name)) return classifyMemoryToolRisk(name);
            if (autopostClient && isAutopostTool(name)) return classifyAutopostRisk(name);
            return undefined;
          },
          // The agent's live plan → real tasks on the Replay board (Todo/In-Progress/
          // Done). Written to the shared agent_tasks table + pushed live via the
          // 'agent:stream' task_upsert channel the board already listens on.
          onPlan: (steps) => {
            const now = new Date().toISOString();
            steps.forEach((s, i) => {
              const status: AgentTaskStatus =
                s.status === 'completed'
                  ? 'done'
                  : s.status === 'in_progress'
                    ? 'in_progress'
                    : s.status === 'blocked'
                      ? 'blocked'
                      : 'todo';
              const task: AgentTask = {
                id: `plan--${turnId || 'turn'}--${i}`,
                title: s.step.slice(0, 80),
                status,
                createdAt: now,
                updatedAt: now,
              };
              try {
                const saved = dbManager.upsertAgentTask(task);
                event.sender.send('agent:stream', { requestId: '', sessionId: '', type: 'task_upsert', task: saved });
              } catch {
                /* best-effort: a board write must never break the turn */
              }
            });
          },
          emit: collector.onEvent,
          requestApproval: async (req) => {
            if (!win || win.isDestroyed()) return 'deny';
            // Hide "allow all" whenever the turn is tainted so the UI never offers a no-op button.
            const buttons = req.tainted
              ? ['Từ chối', 'Cho phép lần này']
              : ['Từ chối', 'Cho phép', 'Cho phép hết (lượt này)'];
            const message = req.tainted
              ? 'Phiên đang chứa dữ liệu từ nguồn bên ngoài — hãy xác nhận riêng hành động này:'
              : 'Agent muốn thực hiện hành động trên máy của bạn:';
            const r = await dialog.showMessageBox(win, {
              type: 'warning',
              buttons,
              defaultId: 0,
              cancelId: 0,
              noLink: true,
              title: 'Agent yêu cầu quyền',
              message,
              detail: req.summary,
            });
            if (!req.tainted && r.response === 2) return 'all';
            return r.response === 1 ? 'once' : 'deny';
          },
        });
        if (turnId) activeAgentTurns.delete(turnId);
        const steps = collector.steps();
        const hasReply = !result.error && typeof result.reply === 'string' && result.reply.trim().length > 0;
        const failedToolRun = !hasReply && steps.length > 0 && typeof result.error === 'string' && result.error.length > 0;
        if (hasReply && !hostBriefingTaintedLocal) {
          const nextHostHist = [
            ...history,
            ...(message ? [{ role: 'user', content: message }] : []),
            { role: 'assistant', content: result.reply },
          ].slice(-8);
          markBoundedTaintScope(knownCleanHostHistoryDigests, hashHostHistoryKey(hostScopeKey, nextHostHist));
        }
        if (hasReply || failedToolRun) {
          sessionRecorder.record({
            agentId: 'host-agent',
            agentName: 'Host Agent',
            model: cfg.selectedModel,
            workspaceId: recallWorkspaceId,
            request: message,
            reply: hasReply
              ? result.reply
              : `Lượt chạy công cụ thất bại: ${redactSensitiveText(result.error ?? '').text.slice(0, 200)}`,
            steps,
            briefingHadExternalContext: hostBriefingExternal,
            ...(hostBriefingTaintedLocal ? { tainted: true } : {}),
            ...(failedToolRun ? { outcome: 'failed' as const } : {}),
            startedAt,
            finishedAt: new Date().toISOString(),
            turnId,
          });
        }
        return result.error ? { error: result.error } : { reply: result.reply };
      }

      const provider = new CustomOpenAIProvider(cfg, key, (t) => secrets.redact(t));
      const chatHistory = memoryBriefing
        ? [{ role: 'system' as const, content: memoryBriefing }, ...history]
        : history;
      let reply = '';
      try {
        for await (const chunk of provider.streamChat({ sessionId: '', message, history: chatHistory, images })) {
          if (chunk.type === 'assistant_delta' && chunk.delta) {
            reply += chunk.delta;
            if (turnId) event.sender.send('agentStream:event', { turnId, kind: 'delta', text: chunk.delta });
          }
        }
      } catch (err) {
        return { error: secrets.redact(err instanceof Error ? err.message : String(err)) };
      }
      if (reply.trim().length > 0) {
        if (!hostBriefingTaintedLocal) {
          const nextHostHist = [
            ...history,
            ...(message ? [{ role: 'user', content: message }] : []),
            { role: 'assistant', content: reply },
          ].slice(-8);
          markBoundedTaintScope(knownCleanHostHistoryDigests, hashHostHistoryKey(hostScopeKey, nextHostHist));
        }
        sessionRecorder.record({
          agentId: 'host-agent',
          agentName: 'Host Agent',
          model: cfg.selectedModel,
          workspaceId: recallWorkspaceId,
          request: message,
          reply,
          briefingHadExternalContext: hostBriefingExternal,
          ...(hostBriefingTaintedLocal ? { tainted: true } : {}),
          startedAt,
          finishedAt: new Date().toISOString(),
          turnId,
        });
      }
      return { reply };
    },
  );

  // Stop an in-flight agent turn (Stop button). Aborts the streaming fetch; the
  // turn returns error 'aborted' and the partial answer already streamed stays.
  ipcMain.handle('customProvider:abort', (_event, turnId: string): { ok: boolean } => {
    const c = typeof turnId === 'string' ? activeAgentTurns.get(turnId) : undefined;
    if (!c) return { ok: false };
    c.controller.abort();
    return { ok: true };
  });

  // Inject a user "steering" message into a running turn; the agent folds it in
  // before its next model round so it can course-correct without a new turn.
  ipcMain.handle('customProvider:inject', (_event, turnId: string, text: string): { ok: boolean } => {
    const c = typeof turnId === 'string' ? activeAgentTurns.get(turnId) : undefined;
    const t = typeof text === 'string' ? text.trim() : '';
    if (!c || !t) return { ok: false };
    c.queue.push(t);
    return { ok: true };
  });

  ipcMain.handle('integrations:list', async () => {
    return integrationsService.list();
  });

  ipcMain.handle('integrations:beginConnect', async (_event, provider: IntegrationProvider) => {
    return integrationsService.beginConnect(provider);
  });

  ipcMain.handle('integrations:disconnect', async (_event, provider: IntegrationProvider) => {
    return integrationsService.disconnect(provider);
  });

  ipcMain.handle('onboarding:getState', async () => {
    return onboardingService.getState();
  });

  ipcMain.handle('onboarding:markSeen', async () => {
    return onboardingService.markSeen();
  });

  ipcMain.handle('onboarding:dismiss', async () => {
    return onboardingService.dismiss();
  });

  ipcMain.handle('onboarding:complete', async () => {
    return onboardingService.complete();
  });

  ipcMain.handle('updater:getState', async () => {
    return updaterService.getState();
  });

  ipcMain.handle('updater:check', async () => {
    await updaterService.check();
    return updaterService.getState();
  });

  ipcMain.handle('updater:download', async () => {
    await updaterService.download();
    return updaterService.getState();
  });

  ipcMain.handle('updater:quitAndInstall', async () => {
    const canInstall = updaterService.getState().state === 'downloaded';
    if (canInstall) {
      // Ensure window-close tray interception never blocks NSIS/Squirrel quit-and-install.
      isQuitting = true;
    }
    const launched = updaterService.quitAndInstall();
    if (!launched && canInstall) {
      isQuitting = false;
    }
    return { success: launched };
  });
}

/**
 * One-time v1.12 cutover from the old automatic loopback Codex-LB preset.
 * Only an enabled local :2455 config is disabled; config/key are preserved and
 * every hosted/custom endpoint is untouched. Generic agents then use the Izzi
 * SmartRouter path. Manual local Codex-LB connection remains available in UI.
 */
function migrateLegacyCodexLbConnection(db: DatabaseManager): void {
  try {
    const settings = new ProviderSettingsStore(db);
    const result = settings.migrateLegacyLocalCodexLbConnection();
    if (result.migrated) {
      db.appendDiagnosticEvent({
        type: 'model_connection.migration',
        status: 'info',
        detail: 'Disabled legacy local Codex-LB route; Izzi SmartRouter is now the safe default.',
      });
      console.log('[OpenClaw] Migrated legacy local Codex-LB route to Izzi SmartRouter default');
    }
  } catch {
    // Best-effort: a failure here must never block startup.
  }
}

/** The loaded Social Auto Poster extension, if installed. */
function socialAutoPosterExt(): LoadedExtension | undefined {
  try {
    return extensionLoader?.getAllExtensions().find((e) => e.name === 'social-auto-poster');
  } catch {
    return undefined;
  }
}

/** True when the Social Auto Poster marketplace product is installed AND active. */
function isSocialAutoPosterActive(): boolean {
  return socialAutoPosterExt()?.state === 'running';
}

async function ensureSocialAutoPosterRunning(): Promise<{ ok: boolean; error?: string }> {
  if (!ensureCurrentAutopostExtension) {
    return { ok: false, error: 'extension-update-failed' };
  }
  try {
    await ensureCurrentAutopostExtension();
  } catch {
    return { ok: false, error: 'extension-update-failed' };
  }
  const ext = socialAutoPosterExt();
  if (!ext) return { ok: false, error: 'extension-not-installed' };
  try {
    if (ext.state === 'disabled') extensionLoader.enableExtension(ext.id);
    // startExtension ensures the managed service before its running-host short circuit.
    await extensionLoader.startExtension(ext.id, { withService: true });
    return isSocialAutoPosterActive()
      ? { ok: true }
      : { ok: false, error: 'extension-start-failed' };
  } catch {
    return { ok: false, error: 'extension-service-unavailable' };
  }
}

/**
 * Push the Auto-Post backend URL + a fresh JWT (+ workspace) into the Social Auto
 * Poster extension's storage so its commands hit Auto-Post with the izzi identity —
 * no separate login. Best-effort; the JWT is re-minted from the live session.
 */
async function syncAutopostExtensionCredentials(): Promise<void> {
  const ext = socialAutoPosterExt();
  if (!ext) return;
  const jwt = await autopostAuth.getJwt();
  if (!jwt) return;
  try {
    extensionLoader.setStoredExtensionValue(ext.id, 'setting.backendUrl', autopostAuth.baseUrl);
    extensionLoader.setStoredExtensionValue(ext.id, 'setting.apiKey', jwt);
    const ws = autopostAuth.getWorkspaceId();
    if (ws) extensionLoader.setStoredExtensionValue(ext.id, 'setting.workspaceId', ws);
  } catch {
    /* best-effort */
  }
}

async function initServices() {
  dbManager = new DatabaseManager();
  dbManager.initialize();

  // One-time safe cutover: disable only the retired automatic local :2455 route.
  // The saved config/key remain available for an explicit manual reconnect.
  migrateLegacyCodexLbConnection(dbManager);

  authManager = new AuthManager(dbManager, {
    googleOAuthEnabled: DESKTOP_RUNTIME_PROFILE.googleOAuthEnabled,
    onSessionExpired: () => {
      clearSignedOutCustomerMarketingState();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('auth:sessionExpired');
      }
    },
  });

  // Localhost LLM proxy for Docker agents (Hermes) — routes their upstream LLM
  // through the user's Izzi smart router; the credential stays in main. Started
  // eagerly (best-effort) so a container left running from a previous session
  // keeps reaching it on the persisted 127.0.0.1 port.
  izziLlmProxy = new IzziLlmProxy({
    resolveCredential: () => resolveIzziCredential(authManager),
    statePath: path.join(app.getPath('userData'), 'izzi-llm-proxy.json'),
  });
  dockerAgentService = new DockerAgentService(izziLlmProxy);
  try {
    await izziLlmProxy.ensureStarted();
  } catch (err: any) {
    console.warn('[IzziLlmProxy] Failed to start:', err?.message ?? 'unknown');
  }

  agentService = new AgentService({ db: dbManager, auth: authManager });
  autopostAuth = new AutopostAuth(authManager);
  integrationsService = new IntegrationsService(authManager, dbManager);
  onboardingService = new OnboardingService(dbManager);
  updaterService = new UpdaterService({ enabled: DESKTOP_RUNTIME_PROFILE.updaterEnabled });
  updaterService.startPeriodicChecks();
  setupWizardService = new SetupWizardService();
  syncEngine = new SyncEngine(authManager, dbManager);
  extensionManager = new ExtensionManager(dbManager);

  // Initialize Extension Runtime (Sprint 2B)
  extensionLoader = new ExtensionLoader(dbManager);
  extensionLoader.onUIRequest = (data) => {
    // Forward UI requests to renderer
    if (mainWindow) {
      mainWindow.webContents.send('extension:uiRequest', {
        extensionId: data.extensionId,
        action: data.action,
        args: data.args,
      });
      // For notifications, auto-respond
      if (data.action === 'showNotification') {
        data.respond(true);
      }
    } else {
      data.respond(null, 'No window available');
    }
  };

  // Managed local services: when the user OPENS an extension that declares a
  // `service` block, the loader boots its backend (docker compose) via this
  // manager, then injects the resolved backendUrl into the extension's settings.
  localServiceManager = new LocalServiceManager();
  extensionLoader.setServiceManager(localServiceManager);
  extensionLoader.onServiceLog = (extensionId, line) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('extension:serviceLog', { extensionId, line });
    }
  };
  extensionLoader.onServiceReady = (ext, result) => {
    // Point the main-process Auto-Post client at the just-resolved backend so the
    // izzi-agent path uses the same instance the extension does (e.g. non-3001 port).
    if (result.injected?.backendUrl && autopostAuth) {
      autopostAuth.setBackendUrl(result.injected.backendUrl);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('extension:serviceStatus', {
        extensionId: ext.id,
        running: result.ok,
        baseUrl: result.baseUrl,
      });
    }
  };

  try {
    await extensionLoader.initialize();
  } catch (err: any) {
    console.error('[OpenClaw] Extension loader init failed:', err.message);
  }

  ensureCurrentAutopostExtension = createAutopostExtensionEnsurer({
    bundledOcxPath: path.join(
      process.resourcesPath,
      'bundled-extensions',
      BUNDLED_OCX[AUTOPOST_EXTENSION_ID],
    ),
    bundledOcxExists: (filePath) => fs.existsSync(filePath),
    getExtension: () => extensionLoader.getExtension(AUTOPOST_EXTENSION_ID),
    installFromOcx: (filePath, permissions) => extensionLoader.installFromOcx(filePath, permissions),
    stopExtension: (extensionId) => extensionLoader.stopExtension(extensionId),
  });

  // Start auto-update checker for installed extensions
  updateChecker = new ExtensionUpdateChecker(extensionLoader);
  updateChecker.start();

  agentService.on('stream', (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('agent:stream', event);
    }
  });

  updaterService.on('state-changed', (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('updater:state', state);
    }
  });

  console.log('[OpenClaw] Services initialized');
}

// Handle OAuth callback from custom protocol
function handleOAuthCallback(url: string) {
  if (url.startsWith('openclaw://auth/callback')) {
    authManager.handleOAuthCallback(url).then(async (result) => {
      if (result.success) await customerMarketingInvitationCoordinator?.flushPending();
      if (result.success && mainWindow) {
        mainWindow.webContents.send('auth:oauthSuccess', result.user);
      }
    });
  }
}

function handleNativeMarketingOAuthCallback(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (
    parsed.protocol !== 'openclaw:'
    || parsed.hostname !== 'marketing'
    || parsed.pathname !== '/oauth/callback'
  ) return;

  const state = parsed.searchParams.get('state') || '';
  const pending = pendingNativeMarketingOAuth.get(state);
  if (!pending) return;
  pendingNativeMarketingOAuth.delete(state);

  const expiresAt = pending.expiresAt ? Date.parse(pending.expiresAt) : Number.NaN;
  if (Number.isFinite(expiresAt) && Date.now() >= expiresAt) {
    sendNativeMarketingOAuthStatus({ ok: false, error: 'request-rejected' });
    return;
  }

  const providerError = parsed.searchParams.get('error');
  const code = parsed.searchParams.get('code') || '';
  if (providerError || !code) {
    sendNativeMarketingOAuthStatus({ ok: false, error: 'request-rejected' });
    return;
  }

  void getNativeMarketingClient()
    .completeOAuth(pending.workspaceId, pending.platform, state, code)
    .then(sendNativeMarketingOAuthStatus)
    .catch(() => sendNativeMarketingOAuthStatus({ ok: false, error: 'network-error' }));
}

function isSupportedProtocolUrl(url: string): boolean {
  return url.startsWith('openclaw://auth/callback')
    || url.startsWith('openclaw://marketing/oauth/callback')
    || url.startsWith('openclaw://customer-marketing/invitations/accept?token=');
}

function queueProtocolUrl(url: string): void {
  if (!isSupportedProtocolUrl(url) || url.length > 8_192) return;
  if (url.startsWith('openclaw://customer-marketing/')) {
    const existing = queuedProtocolUrls.findIndex((item) => item.startsWith('openclaw://customer-marketing/'));
    if (existing >= 0) queuedProtocolUrls.splice(existing, 1);
  }
  if (!queuedProtocolUrls.includes(url)) queuedProtocolUrls.push(url);
  if (queuedProtocolUrls.length > 8) queuedProtocolUrls.shift();
}

function handleProtocolUrl(url: string): void {
  if (!isSupportedProtocolUrl(url)) return;
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isLoadingMainFrame()) {
    queueProtocolUrl(url);
    return;
  }
  if (url.startsWith('openclaw://auth/callback')) {
    if (!authManager) {
      queueProtocolUrl(url);
      return;
    }
    handleOAuthCallback(url);
    return;
  }
  if (url.startsWith('openclaw://marketing/oauth/callback')) {
    // Dedicated SEO & GEO coordinator claims its own state (`platform=seo_google`) first,
    // then Care, then Ads, otherwise Native Marketing handles it.
    if (marketingSeoGeoOAuth?.handleCallbackUrl(url)) return;
    routeMarketingOAuthCallback(url, careFacebookOAuth, handleNativeMarketingOAuthCallback, marketingAdsOAuth);
    return;
  }
  if (!customerMarketingInvitationCoordinator) {
    queueProtocolUrl(url);
    return;
  }
  void customerMarketingInvitationCoordinator.handleLink(url);
}

function flushQueuedProtocolUrls(): void {
  const urls = queuedProtocolUrls.splice(0, queuedProtocolUrls.length);
  for (const url of urls) handleProtocolUrl(url);
}

// Single instance lock
const gotTheLock = DESKTOP_RUNTIME_PROFILE.singleInstanceLock
  ? app.requestSingleInstanceLock()
  : true;
if (!gotTheLock) {
  app.quit();
} else if (DESKTOP_RUNTIME_PROFILE.singleInstanceLock) {
  app.on('second-instance', (_event, commandLine) => {
    // A scheduled task fired while the app is already open: run it inside THIS instance instead of
    // stealing focus. Running it here also keeps a single writer on the SQLite file (R2.5).
    if (commandLine.some((arg) => arg.startsWith('--run-session='))) {
      if (scheduleService) void handleScheduledRunArgv(commandLine, scheduleService);
      return;
    }

    // Handle protocol URL on Windows
    const url = commandLine.find(arg => arg.startsWith('openclaw://'));
    if (url) handleProtocolUrl(url);

    // The window may be hidden in the tray, so bring it back rather than only focusing it.
    if (mainWindow) showMainWindow();
  });
}

// macOS can deliver a protocol URL before services or the renderer are ready.
app.on('open-url', (event, url) => {
  event.preventDefault();
  handleProtocolUrl(url);
});

app.whenReady().then(async () => {
  // Never initialize DB/IPC/boot-sweeps on a losing second instance (G1 P2-5).
  if (!gotTheLock) return;
  if (nativeRuntimeSmoke) {
    dbManager = new DatabaseManager();
    dbManager.initialize();
    dbManager.close();
    app.exit(0);
    return;
  }
  await initServices();
  setupIPC();

  // Headless path for the OS scheduler: run the playbook, then exit without ever showing a window.
  // Only reached when this process holds the single-instance lock (otherwise `second-instance`
  // hands the run to the already-running app).
  if (scheduleService && process.argv.some((arg) => arg.startsWith('--run-session='))) {
    await handleScheduledRunArgv(process.argv, scheduleService);
    app.quit();
    return;
  }

  createTray();
  applyLoginItem();
  const startHidden = tray !== null && shouldStartHidden(
    process.argv,
    process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin,
  );
  createWindow({ show: !startHidden });
  // Slice 4: Quick Capture Mini-Window + Ctrl/Cmd+Shift+I shortcut hosted inside
  // the single Izzi AI App binary (reusing the single host System Tray above).
  quickCaptureMini = new QuickCaptureMiniController({
    isDev,
    forceProdRenderer: process.env.OPENCLAW_FORCE_PROD_RENDERER === '1',
    preloadPath: path.join(__dirname, 'preload.js'),
    rendererHtmlPath: path.join(__dirname, '../renderer/index.html'),
    appIcon: getAppIcon() ?? null,
    registerTray: false,
    onShowMainWindow: showMainWindow,
    onSyncNow: () => {
      void vaultSyncEngine?.syncNow();
    },
    onQuit: () => {
      isQuitting = true;
      app.quit();
    },
  });
  quickCaptureMini.init();
  const initialUrl = process.argv.find((arg) => arg.startsWith('openclaw://'));
  if (initialUrl) queueProtocolUrl(initialUrl);
  const readyWindow = mainWindow;
  if (readyWindow?.webContents.isLoadingMainFrame()) {
    readyWindow.webContents.once('did-finish-load', flushQueuedProtocolUrls);
  } else {
    flushQueuedProtocolUrls();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else {
      showMainWindow();
    }
  });

  // Auto-refresh user profile when window regains focus
  // (syncs balance/plan after user tops up on izziapi.com)
  app.on('browser-window-focus', async () => {
    try {
      if (authManager && await authManager.isAuthenticated()) {
        const refreshed = await authManager.refreshProfile();
        if (refreshed && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('auth:profileRefreshed', refreshed);
        }
      }
    } catch {
      // Silent fail — profile refresh is best-effort
    }
  });

}).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'unknown startup error';
  console.error('[Bootstrap] Desktop startup failed:', message);
  app.exit(1);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Graceful shutdown — stop all extension hosts
app.on('before-quit', async () => {
  // Let the window close for real instead of hiding to the tray.
  isQuitting = true;
  // FIRST + synchronous: SIGKILL extension host children now. They run as the
  // Electron binary (fork + ELECTRON_RUN_AS_NODE); before-quit is NOT awaited by
  // Electron, so the async shutdownAll below can't finish before the process
  // exits — without this, those children orphan and linger as "Izzi AI.exe",
  // which blocks the NSIS updater ("Izzi AI cannot be closed").
  if (extensionLoader) {
    try {
      extensionLoader.killAll();
    } catch {
      /* best-effort */
    }
  }
  // Tear down managed local backends. Detached so `docker compose down` completes
  // even though before-quit isn't awaited — matches the killAll() rationale above.
  if (localServiceManager) {
    try {
      localServiceManager.stopAllDetached();
    } catch {
      /* best-effort */
    }
  }
  if (updateChecker) {
    updateChecker.stop();
  }
  if (updaterService) {
    updaterService.stop();
  }
  if (syncEngine) {
    syncEngine.destroy();
  }
  if (vaultSyncEngine) {
    vaultSyncEngine.stopWatching();
  }
  if (quickCaptureMini) {
    quickCaptureMini.dispose();
  }
  if (extensionLoader) {
    await extensionLoader.shutdownAll();
  }
  // Shutdown all running agent runtimes
  await shutdownAgents();
  if (izziLlmProxy) {
    await izziLlmProxy.stop();
  }
  if (dbManager) {
    dbManager.close();
  }
});
