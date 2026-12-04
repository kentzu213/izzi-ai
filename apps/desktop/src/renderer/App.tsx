import React, { lazy, Suspense, useEffect, useState } from 'react';
import { TitleBar } from './components/TitleBar';
import { Sidebar } from './components/Sidebar';
import { ErrorBoundary } from './components/ErrorBoundary';
import { OnboardingWizard } from './components/OnboardingWizard';
import { UpdateBanner } from './components/UpdateBanner';
import { UpdateNotification } from './components/UpdateNotification';
import { AppLogoMark, ChatIcon, OverviewIcon } from './components/AppIcons';
import { LoginPage } from './pages/Login';
import { ChatPage } from './pages/Chat';
import { useAgentWorkspaceStore } from './store/agentWorkspace';
import { useAgentGatewayStore } from './store/agentGateway';
import { applyV2Identity } from './components/v2/identity';
import { setCustomerCareWorkspaceIdentity } from './pages/customer-care-snapshot-cache';
import { setDeepReviewIdentity } from './pages/customer-marketing-deep-review-store';
import { vi } from './i18n/vi';
import { isUiShellV2Enabled } from './uiShellV2';

// Izzi AI V2 shell (M2) stays out of the entry bundle while the flag is OFF.
const AppShellV2 = lazy(() => import('./components/v2/AppShellV2').then((module) => ({ default: module.AppShellV2 })));

const TasksPage = lazy(() => import('./pages/Tasks').then((module) => ({ default: module.TasksPage })));
const MemoryPage = lazy(() => import('./pages/Memory').then((module) => ({ default: module.MemoryPage })));
const StatusPage = lazy(() => import('./pages/Status').then((module) => ({ default: module.StatusPage })));
const DashboardPage = lazy(() => import('./pages/Dashboard').then((module) => ({ default: module.DashboardPage })));
const MarketplacePage = lazy(() => import('./pages/Marketplace').then((module) => ({ default: module.MarketplacePage })));
const ExtensionsPage = lazy(() => import('./pages/Extensions').then((module) => ({ default: module.ExtensionsPage })));
const AgentStorePage = lazy(() => import('./pages/AgentStore').then((module) => ({ default: module.AgentStorePage })));
const SettingsPage = lazy(() => import('./pages/Settings').then((module) => ({ default: module.SettingsPage })));
const SetupWizardPage = lazy(() => import('./pages/SetupWizard').then((module) => ({ default: module.SetupWizardPage })));
const CostDashboardPage = lazy(() => import('./pages/CostDashboard').then((module) => ({ default: module.CostDashboardPage })));
const AffiliatePage = lazy(() => import('./pages/Affiliate').then((module) => ({ default: module.AffiliatePage })));
const ModelConnectionsPage = lazy(() => import('./pages/ModelConnections').then((module) => ({ default: module.ModelConnectionsPage })));
const AutoPostPage = lazy(() => import('./pages/AutoPost').then((module) => ({ default: module.AutoPostPage })));
const MarketingRoomPage = lazy(() => import('./pages/MarketingRoom').then((module) => ({ default: module.MarketingRoomPage })));
const loadCustomerMarketingRoom = () => import('./pages/CustomerMarketingRoom').then((module) => ({ default: module.CustomerMarketingRoomPage }));
const CustomerMarketingRoomPage = lazy(loadCustomerMarketingRoom);
const KnowledgeUniversePage = lazy(() => import('./pages/KnowledgeUniverse'));
const QuickCaptureMiniPage = lazy(() =>
  import('./pages/QuickCaptureMini').then((module) => ({ default: module.QuickCaptureMiniPage })),
);
const ScheduledSessionsPage = lazy(() => import('./pages/ScheduledSessions').then((module) => ({ default: module.ScheduledSessionsPage })));
const WorkflowStudioPage = lazy(() => import('./pages/WorkflowStudio').then((module) => ({ default: module.WorkflowStudioPage })));
const FinanceLedgerPage = lazy(() => import('./pages/FinanceLedger').then((module) => ({ default: module.FinanceLedgerPage })));

type Page =
  | 'chat'
  | 'tasks'
  | 'memory'
  | 'status'
  | 'dashboard'
  | 'marketplace'
  | 'agents'
  | 'extensions'
  | 'settings'
  | 'setup'
  | 'costs'
  | 'knowledge'
  | 'connections'
  | 'autopost'
  | 'scheduled-sessions'
  | 'workflow-studio'
  | 'finance-ledger'
  | 'marketing'
  | 'customer-marketing'
  | 'affiliate';

const DEV_USER = {
  name: 'Demo User',
  email: 'demo@izziapi.com',
  plan: 'pro',
  balance: 42.5,
  activeKeys: 3,
  role: 'user',
  avatar: 'D',
};

function PageLoadingFallback() {
  return (
    <div className="app-page-loader" role="status" aria-live="polite">
      <span className="sr-only">Đang tải trang</span>
      <div className="app-page-loader__shell" aria-hidden="true">
        <div className="app-page-loader__header">
          <div className="app-page-loader__mark">
            <AppLogoMark />
          </div>
          <div className="app-page-loader__heading" />
        </div>
        <div className="app-page-loader__grid">
          <div className="app-page-loader__panel app-page-loader__panel--wide" />
          <div className="app-page-loader__panel" />
          <div className="app-page-loader__panel" />
        </div>
      </div>
    </div>
  );
}

export function App() {
  const isQuickCaptureMode =
    typeof window !== 'undefined' && window.location.hash === '#quick-capture';
  if (isQuickCaptureMode) {
    return (
      <ErrorBoundary fallbackTitle="Lỗi hiển thị Quick Capture">
        <Suspense fallback={<PageLoadingFallback />}>
          <QuickCaptureMiniPage />
        </Suspense>
      </ErrorBoundary>
    );
  }
  return <MainApp />;
}

function MainApp() {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [currentPage, setCurrentPage] = useState<Page>('chat');
  const [isShellV2] = useState(() => isUiShellV2Enabled());
  const [isLoading, setIsLoading] = useState(true);
  const [extensionUpdateCount, setExtensionUpdateCount] = useState(0);

  const bootstrapWorkspace = useAgentWorkspaceStore((state) => state.bootstrap);
  const ensureWorkspaceStream = useAgentWorkspaceStore((state) => state.ensureStream);
  const ensureUpdaterStream = useAgentWorkspaceStore((state) => state.ensureUpdaterStream);
  const ensureOnboardingAutoOpen = useAgentWorkspaceStore((state) => state.ensureOnboardingAutoOpen);
  const refreshIntegrations = useAgentWorkspaceStore((state) => state.refreshIntegrations);
  const updaterState = useAgentWorkspaceStore((state) => state.updaterState);
  const checkForUpdates = useAgentWorkspaceStore((state) => state.checkForUpdates);
  const downloadUpdate = useAgentWorkspaceStore((state) => state.downloadUpdate);
  const restartToUpdate = useAgentWorkspaceStore((state) => state.restartToUpdate);
  const resetWorkspace = useAgentWorkspaceStore((state) => state.reset);

  useEffect(() => {
    void checkAuth();
  }, []);

  // V2 project metadata is per account; logout (no id) drops it from memory and
  // cancels any Home handoff started under the previous account.
  const currentUserId: unknown = currentUser?.id;
  useEffect(() => {
    if (!isShellV2) return;
    applyV2Identity(currentUserId);
  }, [isShellV2, currentUserId]);

  // Gateway chat history is scoped to the signed-in account in main; bind it
  // here so logout/switch drops the previous account's chats from memory.
  // Deep Review answers kept in the renderer follow the same account (both shells).
  useEffect(() => {
    useAgentGatewayStore.getState().setGatewayIdentity(currentUserId);
    setDeepReviewIdentity(currentUserId);
    setCustomerCareWorkspaceIdentity(currentUserId);
  }, [currentUserId]);

  useEffect(() => {
    if (!isAuthenticated) {
      resetWorkspace();
      return;
    }

    ensureWorkspaceStream();
    ensureUpdaterStream();
    void bootstrapWorkspace();
    void ensureOnboardingAutoOpen();
    void refreshIntegrations();
    void checkForUpdates();
  }, [
    isAuthenticated,
    bootstrapWorkspace,
    ensureWorkspaceStream,
    ensureUpdaterStream,
    ensureOnboardingAutoOpen,
    refreshIntegrations,
    checkForUpdates,
    resetWorkspace,
  ]);

  useEffect(() => {
    if (!isAuthenticated) {
      return;
    }

    if (currentPage === 'settings' || currentPage === 'status') {
      void checkForUpdates();
    }
  }, [checkForUpdates, currentPage, isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated || currentPage !== 'chat') {
      return undefined;
    }

    const timeout = window.setTimeout(() => {
      void loadCustomerMarketingRoom().catch(() => undefined);
    }, 1200);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [currentPage, isAuthenticated]);

  useEffect(() => {
    const extensionUpdates = window.electronAPI?.extensionUpdates;
    if (!isAuthenticated || !extensionUpdates) {
      return undefined;
    }

    async function pollUpdates() {
      try {
        const result = await extensionUpdates.getPending();
        setExtensionUpdateCount(result?.count || 0);
      } catch {
        setExtensionUpdateCount(0);
      }
    }

    void pollUpdates();
    const interval = window.setInterval(pollUpdates, 10 * 60 * 1000);
    return () => {
      window.clearInterval(interval);
    };
  }, [isAuthenticated]);

  // Subscribe to auto-profile-refresh (syncs balance after user tops up on izziapi.com)
  useEffect(() => {
    if (!isAuthenticated || !window.electronAPI?.auth?.onProfileRefreshed) {
      return undefined;
    }
    const unsubscribe = window.electronAPI.auth.onProfileRefreshed((user: any) => {
      if (user) {
        setCurrentUser(user);
      }
    });
    return unsubscribe;
  }, [isAuthenticated]);

  // Main signed out because Supabase rejected the refresh token: show the login screen.
  useEffect(() => {
    if (!isAuthenticated || !window.electronAPI?.auth?.onSessionExpired) {
      return undefined;
    }
    return window.electronAPI.auth.onSessionExpired(() => {
      resetWorkspace();
      setCurrentUser(null);
      setIsAuthenticated(false);
      setCurrentPage('chat');
    });
  }, [isAuthenticated, resetWorkspace]);

  async function checkAuth() {
    try {
      if (window.electronAPI) {
        const authed = await window.electronAPI.auth.isAuthenticated();
        if (authed) {
          const user = await window.electronAPI.auth.getUser();
          setCurrentUser(user);
          setIsAuthenticated(true);
          setCurrentPage('chat');
        }
      } else {
        setCurrentUser(DEV_USER);
        setIsAuthenticated(true);
        setCurrentPage('chat');
      }
    } catch (error) {
      console.error('Auth check failed:', error);
    } finally {
      setIsLoading(false);
    }
  }

  async function handleLogin(email: string, password: string): Promise<string | null> {
    try {
      if (!window.electronAPI) {
        return 'Bạn chạy thử cần mở trong Electron app.';
      }

      const result = await window.electronAPI.auth.login({ email, password });
      if (result.success) {
        setCurrentUser(result.user);
        setIsAuthenticated(true);
        setCurrentPage('chat');
        return null;
      }
      return result.error || 'Đăng nhập thất bại';
    } catch (error) {
      return error instanceof Error ? error.message : 'Đăng nhập thất bại';
    }
  }

  async function handleSignup(email: string, password: string, name: string): Promise<string | null> {
    try {
      if (!window.electronAPI) {
        return 'Bạn chạy thử cần mở trong Electron app.';
      }

      const result = await window.electronAPI.auth.signup({ email, password, name });
      if (result.success) {
        // Check if auto-login happened (session was returned from signup)
        const user = await window.electronAPI.auth.getUser();
        if (user) {
          setCurrentUser(user);
          setIsAuthenticated(true);
          return null; // No need to show "check email" - user is already logged in
        }

        // If needsConfirmation, return a special message (not an error)
        if (result.needsConfirmation) {
          return null; // Login page will show success message about email confirmation
        }

        return null;
      }
      return result.error || 'Đăng ký thất bại';
    } catch (error) {
      return error instanceof Error ? error.message : 'Đăng ký thất bại';
    }
  }

  async function handleGoogleLogin(): Promise<string | null> {
    try {
      if (!window.electronAPI) {
        return 'Bạn chạy thử cần mở trong Electron app.';
      }

      const result = await window.electronAPI.auth.loginWithGoogle();
      if (result.success) {
        // The popup OAuth flow now returns the user directly
        if (result.user) {
          setCurrentUser(result.user as any);
          setIsAuthenticated(true);
        }
        return null;
      }
      return result.error || 'Đăng nhập Google thất bại';
    } catch (error) {
      return error instanceof Error ? error.message : 'Đăng nhập Google thất bại';
    }
  }

  async function handleLogout() {
    try {
      if (window.electronAPI) {
        await window.electronAPI.auth.logout();
      }
    } catch {
      // ignore
    }

    resetWorkspace();
    setCurrentUser(null);
    setIsAuthenticated(false);
    setCurrentPage('chat');
  }

  async function handleRefreshProfile() {
    try {
      if (window.electronAPI) {
        const user = await window.electronAPI.auth.refreshProfile();
        if (user) {
          setCurrentUser(user);
        }
      }
    } catch (error) {
      console.error('Profile refresh failed:', error);
    }
  }

  async function handleOpenClawQuickInstall() {
    try {
      await window.electronAPI?.system.openclawQuickInstall();
    } catch (error) {
      console.error('OpenClaw quick install failed:', error);
    }
  }

  async function handleBuyApi() {
    try {
      await window.electronAPI?.system.buyApi();
    } catch (error) {
      console.error('Buy API action failed:', error);
    }
  }

  function renderPage() {
    switch (currentPage) {
      case 'chat':
        return (
          <ChatPage
            user={currentUser}
            onBuyApi={handleBuyApi}
            onNavigateToDashboard={() => setCurrentPage('dashboard')}
            onNavigateToAgentHub={() => setCurrentPage('agents')}
            onNavigateToExtensions={() => setCurrentPage('extensions')}
          />
        );
      case 'tasks':
        return <TasksPage />;
      case 'scheduled-sessions':
        return <ScheduledSessionsPage />;
      case 'workflow-studio':
        return <WorkflowStudioPage />;
      case 'finance-ledger':
        return <FinanceLedgerPage />;
      case 'memory':
        return <MemoryPage />;
      case 'status':
        return <StatusPage />;
      case 'dashboard':
        return (
          <DashboardPage
            user={currentUser}
            onRefresh={handleRefreshProfile}
            onOpenClawQuickInstall={handleOpenClawQuickInstall}
            onBuyApi={handleBuyApi}
            onGoChat={() => setCurrentPage('chat')}
            onGoWorkflows={() => setCurrentPage('workflow-studio')}
            onGoFinance={() => setCurrentPage('finance-ledger')}
          />
        );
      case 'marketplace':
        return <MarketplacePage onNavigateToChat={() => setCurrentPage('chat')} />;
      case 'agents':
        return <AgentStorePage onNavigateToChat={() => setCurrentPage('chat')} />;
      case 'extensions':
        return (
          <ExtensionsPage
            onGoMarketplace={() => setCurrentPage('marketplace')}
            onOpenClawQuickInstall={handleOpenClawQuickInstall}
          />
        );
      case 'setup':
        return (
          <SetupWizardPage
            onComplete={() => setCurrentPage('chat')}
          />
        );
      case 'costs':
        return <CostDashboardPage t={vi} />;
      case 'settings':
        return (
          <SettingsPage
            user={currentUser}
            onLogout={handleLogout}
            onRefresh={handleRefreshProfile}
            onOpenClawQuickInstall={handleOpenClawQuickInstall}
            onBuyApi={handleBuyApi}
          />
        );
      case 'knowledge':
        return <KnowledgeUniversePage v2={isShellV2} />;
      case 'connections':
        return <ModelConnectionsPage />;
      case 'autopost':
        return <AutoPostPage />;
      case 'marketing':
        return <MarketingRoomPage />;
      case 'customer-marketing':
        return <CustomerMarketingRoomPage v2={isShellV2} />;
      case 'affiliate':
        return <AffiliatePage v2={isShellV2} />;
      default:
        return <ChatPage />;
    }
  }

  if (isLoading) {
    return (
      <div className="app-loader-paper" style={{ height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <div style={{
          width: 56,
          height: 56,
          animation: 'pulse 2s ease-in-out infinite',
        }}>
          <AppLogoMark />
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <>
        <TitleBar />
        <LoginPage
          onLogin={handleLogin}
          onGoogleLogin={handleGoogleLogin}
          onSignup={handleSignup}
        />
      </>
    );
  }

  if (isShellV2) {
    return (
      <>
        <TitleBar />
        <Suspense fallback={null}>
          <AppShellV2
            currentPage={currentPage}
            onNavigate={setCurrentPage}
            user={currentUser}
            initialSurface="home"
            extensionUpdateCount={extensionUpdateCount}
          >
            <UpdateBanner
              updaterState={updaterState}
              onCheck={() => void checkForUpdates()}
              onDownload={() => void downloadUpdate()}
              onRestart={() => void restartToUpdate()}
            />
            <ErrorBoundary fallbackTitle="Loi hien thi trang">
              <Suspense fallback={<PageLoadingFallback />}>
                {renderPage()}
              </Suspense>
            </ErrorBoundary>
          </AppShellV2>
        </Suspense>
        <OnboardingWizard user={currentUser} />
        <UpdateNotification
          updaterState={updaterState}
          onDownload={() => void downloadUpdate()}
          onRestart={() => void restartToUpdate()}
        />
      </>
    );
  }

  return (
    <>
      <TitleBar />
      <div className="app-layout">
        <Sidebar
          currentPage={currentPage}
          onNavigate={setCurrentPage}
          user={currentUser}
          updateCount={extensionUpdateCount}
          appUpdateAvailable={updaterState.state === 'available'}
          appUpdateDownloaded={updaterState.state === 'downloaded'}
          onUpdateClick={() => {
            if (updaterState.state === 'downloaded') {
              void restartToUpdate();
            } else if (updaterState.state === 'available') {
              void downloadUpdate();
            }
          }}
        />
        <nav className="app-mobile-nav" aria-label="Primary navigation">
          <button
            type="button"
            className={currentPage === 'chat' ? 'is-active' : ''}
            onClick={() => setCurrentPage('chat')}
          >
            <ChatIcon className="app-mobile-nav__icon" />
            <span>Chat</span>
          </button>
          <button
            type="button"
            className={currentPage === 'customer-marketing' ? 'is-active' : ''}
            onClick={() => setCurrentPage('customer-marketing')}
          >
            <OverviewIcon className="app-mobile-nav__icon" />
            <span>Agent Marketing</span>
          </button>
        </nav>
        <main className="main-content" role="main" aria-label="Noi dung chinh">
          <UpdateBanner
            updaterState={updaterState}
            onCheck={() => void checkForUpdates()}
            onDownload={() => void downloadUpdate()}
            onRestart={() => void restartToUpdate()}
          />
          <ErrorBoundary fallbackTitle="Loi hien thi trang">
            <Suspense fallback={<PageLoadingFallback />}>
              {renderPage()}
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>
      <OnboardingWizard user={currentUser} />
      <UpdateNotification
        updaterState={updaterState}
        onDownload={() => void downloadUpdate()}
        onRestart={() => void restartToUpdate()}
      />
    </>
  );
}
