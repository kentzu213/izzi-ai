import type { GraphNode, GraphLink, MemoryItemDTO } from '../../shared/graph-types';
import type {
  WorkflowDefinition,
  WorkflowExecutionResult,
  WorkflowPendingApprovalSummary,
} from '../../shared/workflow-types';
import type {
  BankTransactionRecord,
  DepartmentEventEnvelope,
  DepartmentEventTopic,
  FounderCommandCenterSnapshot,
  FxRateProvenance,
  JournalEntryRecord,
  LedgerIntegrityReport,
  PostJournalEntryInput,
  ReconciliationDraftRecord,
  TrueUnitEconomicsSummary,
} from '../../shared/finance-types';
import type {
  CaptureSessionResult,
  SessionMemoryWriteInput,
  UnifiedRecallResult,
} from '../../shared/memory-loop-types';
import type {
  KnowledgeCaptureInput,
  KnowledgePromoteInput,
  KnowledgeRecord,
  KnowledgeScope,
  KnowledgeSensitivity,
  KnowledgeState,
  KnowledgeStats,
} from '../../shared/knowledge-types';
import type {
  VaultImportResult,
  VaultSearchHit,
  VaultSyncStatus,
} from '../../shared/vault-sync-types';
import type { AgentProfileActionInput, AgentProfilesResult } from '../../shared/agent-profile-types';
import type { CustomerCareAssistInput, CustomerCareAssistResult, CustomerCareAutoReplyInput, CustomerCareAutoReplyResult, CustomerCareBackfillStatusResult, CustomerCareCrmBulkAssignInput, CustomerCareCrmBulkAssignResult, CustomerCareCrmIdentityActionInput, CustomerCareCrmIdentityActionResult, CustomerCareCrmIdentityRefreshInput, CustomerCareCrmIdentityRefreshResult, CustomerCareCrmListInput, CustomerCareCrmListResult, CustomerCareCrmSaveInput, CustomerCareCrmSaveResult, CustomerCareCrmSearchInput, CustomerCareCrmSearchResult, CustomerCareCrmTeamSaveInput, CustomerCareCrmTeamSaveResult, CustomerCareFacebookActionResult, CustomerCareFacebookChoicesEvent, CustomerCareFacebookConnectResult, CustomerCareFacebookSelectInput, CustomerCareInboxInput, CustomerCareInboxResult, CustomerCareLeadListInput, CustomerCareLeadListResult, CustomerCareLeadPurgeInput, CustomerCareLeadPurgeResult, CustomerCareLeadStatusInput, CustomerCareLeadStatusResult, CustomerCareMutationResult, CustomerCareSetup, CustomerCareSnapshot, CustomerCareSyncRecentResult } from '../../shared/customer-care-types';
import type {
  AdsDatePreset,
  AdsWatchTelegramResult,
  AdsWatchTelegramSaveInput,
  MarketingAdsAuditListResult,
  MarketingAdsConnectResult,
  MarketingAdsDisconnectResult,
  MarketingAdsExecuteActionInput,
  MarketingAdsExecuteActionResult,
  MarketingAdsGoogleDrilldownInput,
  MarketingAdsGoogleKeywordsResult,
  MarketingAdsGooglePaidOrganicResult,
  MarketingAdsGooglePlacementsResult,
  MarketingAdsGoogleSearchTermsResult,
  MarketingAdsMetaAdSetsResult,
  MarketingAdsMetaAdsResult,
  MarketingAdsMetaDrilldownInput,
  MarketingAdsOAuthEvent,
  MarketingAdsOverviewInput,
  MarketingAdsOverviewResult,
  MarketingAdsSaveMetaAccountsInput,
  MarketingAdsSaveMetaAccountsResult,
  MarketingAdsSaveProviderAccountsInput,
  MarketingAdsSaveProviderAccountsResult,
  MarketingAdsStatusResult,
} from '../../shared/marketing-ads-types';
import type {
  MarketingSeoGeoAuditResult,
  MarketingSeoGeoConfigInput,
  MarketingSeoGeoConnectResult,
  MarketingSeoGeoDisconnectResult,
  MarketingSeoGeoOAuthEvent,
  MarketingSeoGeoOverviewInput,
  MarketingSeoGeoOverviewResult,
  MarketingSeoGeoStatusResult,
} from '../../shared/marketing-seo-geo-types';
import type {
  AdsOptimizationAnalysisResult,
  AdsOptimizerConfigResult,
  AdsOptimizerFailure,
  AdsOptimizerSkillSummary,
  AdsPancakePosConnectInput,
  AdsPancakePosConnectionSummary,
  AdsPancakePosConnectResult,
  AdsPancakePosSyncInput,
  AdsPancakePosSyncResult,
  AdsPromptAnalysisInput,
  AdsScheduleTemplateId,
  AdsWatchEvent,
  AdsWatchRunRecord,
  AdsWatchSaveScheduleInput,
  AdsWatchSchedulerSnapshot,
  AdsOptimizerConfigSaveInput,
  AdsWorkspaceOptimizerConfig,
} from '../../shared/marketing-ads-optimizer';
import type {
  LiveProfileReadResult,
  LiveProfileWriteResult,
} from '../../shared/memory-trace/live-profile';
import type { BranchClassification } from './graph-workspace';
import type { UniverseNodeDetail } from '../../shared/universe-adapter';
import type {
  MarketingPathSelectionResult,
  MarketingWorkspaceSnapshot,
} from '../../shared/marketing-types';
import type {
  CustomerDirectorInput,
  CustomerGoalInput,
  CustomerMarketingSnapshot,
  CustomerMarketingAnalyticsResult,
  CustomerMarketingAssetSelectionResult,
  CustomerMarketingAssetUploadInput,
  CustomerMarketingAssetUploadResult,
  CustomerProductMarketingContextMutationResult,
  CustomerProductMarketingContextSaveInput,
  CustomerProductMarketingContextV1,
  CustomerMarketingAnalyticsWindow,
  CustomerMarketingCalendarInput,
  CustomerMarketingResourceArchiveInput,
  CustomerMarketingResourceArchiveResult,
  CustomerMarketingResourceAuditInput,
  CustomerMarketingResourceAuditResult,
  CustomerMarketingResourceCreateInput,
  CustomerMarketingResourceKind,
  CustomerMarketingResourceListResult,
  CustomerMarketingResourceMutationResult,
  CustomerMarketingResourceReviewInput,
  CustomerMarketingResourceUpdateInput,
  CustomerMarketingWorkflowListResult,
  CustomerMarketingWorkflowMutationResult,
  CustomerMarketingWorkflowPrepareRequest,
  CustomerMarketingWorkflowReviewRequest,
  CustomerMarketingWorkflowSourceListResult,
  CustomerMarketingWorkflowTarget,
  CustomerMediaPreviewInput,
  CustomerMediaVideoPreviewInput,
  CustomerMediaVoicePreviewInput,
  CustomerMediaProjectSelectionResult,
  CustomerChannelReadiness,
  CustomerMutationResult,
  CustomerOnboardingInput,
  CustomerReviewInput,
  CustomerWorkspaceMemberRoleInput,
  CustomerWorkspaceMembersResult,
  CustomerWorkspaceInvitationAcceptanceResult,
  CustomerWorkspaceInvitationInput,
  CustomerWorkspaceInvitationResult,
  CustomerVoiceStudioRepairResult,
} from '../../shared/customer-marketing-types';
import type { SalesCoachFeedbackInput, SalesCoachResult } from '../../shared/sales-script-guard';
import type { DistilledSalesLessonCandidate } from '../../shared/sales-outcome-distiller';
import type { CampaignAddChannelInput, CampaignCellDoneInput, CampaignCellUnmarkInput } from '../../shared/customer-marketing-campaign-map';
import type {
  CustomerMarketingCredentialListResult,
  CustomerMarketingCredentialRevokeInput,
  CustomerMarketingCredentialRevokeResult,
} from '../../shared/customer-marketing-credential-types';
import type {
  CustomerMarketingConnectorHealthInput,
  CustomerMarketingConnectorHealthResult,
  CustomerMarketingConnectorOperationListResult,
} from '../../shared/customer-marketing-connector-operation-types';
import type {
  CustomerMarketingCanaryReadinessResult,
  CustomerMarketingTelegramCanaryCandidateRequest,
  CustomerMarketingTelegramCanaryCandidateResult,
  CustomerMarketingTelegramCanaryEnableRequest,
  CustomerMarketingTelegramCanaryEnableResult,
  CustomerMarketingTelegramCanaryNamedApprovalRequest,
  CustomerMarketingTelegramCanaryNamedApprovalResult,
  CustomerMarketingTelegramCanaryRollbackRequest,
  CustomerMarketingTelegramCanaryRollbackResult,
  CustomerMarketingTelegramCanarySendRequest,
  CustomerMarketingTelegramCanarySendResult,
  CustomerMarketingTelegramSandboxSetupInput,
  CustomerMarketingTelegramSandboxSetupResult,
} from '../../shared/customer-marketing-canary-types';
import type {
  CustomerMarketingActionGateRequest,
  CustomerMarketingActionGateResult,
} from '../../shared/customer-marketing-action-gate-types';
import type {
  CustomerMarketingPageSpeedInput,
  CustomerMarketingPageSpeedResult,
} from '../../shared/customer-marketing-pagespeed';
import type {
  CustomerMarketingDeepReviewInput,
  CustomerMarketingDeepReviewResult,
} from '../../shared/customer-marketing-deep-review';
import type {
  CustomerMarketingLegacyImportConfirmedInput,
  CustomerMarketingLegacyImportMutationResult,
  CustomerMarketingLegacyImportSelectionResult,
} from '../../shared/customer-marketing-legacy-import-types';

export {};

declare global {
  /** Renderer-facing graph IPC surface — mirrors the preload `graph` namespace (Req 7.1, 7.5). */
  interface ElectronGraphApi {
    list: () => Promise<GraphNode[]>;
    universe: () => Promise<{ nodes: GraphNode[]; links: GraphLink[] }>;
    nodeDetail: (id: string) => Promise<UniverseNodeDetail | null>;
    create: (input: Partial<GraphNode> & { title: string }) => Promise<GraphNode | { error: string }>;
    update: (
      id: string,
      patch: Partial<GraphNode> & { isPublic?: boolean },
    ) => Promise<{ ok: true } | { error: string }>;
    remove: (id: string) => Promise<{ ok: boolean; error?: string }>;
    links: () => Promise<GraphLink[]>;
    createLink: (
      sourceId: string,
      targetId: string,
      label?: string,
      color?: string,
    ) => Promise<GraphLink | { error: string }>;
    removeLink: (id: string) => Promise<{ ok: boolean; error?: string }>;
    openMyGraphWeb: () => Promise<{ ok: boolean; url?: string }>;
  }

  /** Renderer-facing memory IPC surface — mirrors the preload `memory` namespace (Req 7.2, 7.5). */
  interface ElectronMemoryApi {
    list: (agentId: string, limit?: number) => Promise<MemoryItemDTO[]>;
    recall?: (opts?: {
      queryText?: string;
      featureSpec?: string;
      limit?: number;
    }) => Promise<UnifiedRecallResult>;
    captureSession?: (input: SessionMemoryWriteInput) => Promise<CaptureSessionResult>;
    deleteSession?: (nodeId: string) => Promise<{ ok: boolean; error?: string }>;
    cloudHealth?: () => Promise<import('../../shared/memory-loop-types').CloudHealthResult>;
    curateCloud?: () => Promise<import('../../shared/memory-loop-types').CloudCurateResult>;
    listProcedures?: (limit?: number) => Promise<import('../../shared/memory-loop-types').ProcedureListResult>;
    deleteProcedure?: (procedureId: string) => Promise<{ ok: boolean; error?: string }>;
  }

  interface ElectronKnowledgeApi {
    capture: (input: KnowledgeCaptureInput) => Promise<{ ok: boolean; record?: KnowledgeRecord; error?: string }>;
    promote: (input: KnowledgePromoteInput) => Promise<{ ok: boolean; record?: KnowledgeRecord; error?: string }>;
    promoteBatch?: (input: {
      ids: string[];
      sensitivity?: KnowledgeSensitivity;
    }) => Promise<{
      ok: boolean;
      promoted?: KnowledgeRecord[];
      skipped?: Array<{ id: string; reason: string }>;
      error?: string;
    }>;
    supersede: (input: {
      oldId: string;
      newId: string;
      reviewer?: string;
      reason: string;
    }) => Promise<{ ok: boolean; record?: KnowledgeRecord; error?: string }>;
    retract: (input: {
      id: string;
      actor?: string;
      reason: string;
    }) => Promise<{ ok: boolean; record?: KnowledgeRecord; error?: string }>;
    retractBatch?: (input: {
      ids: string[];
      reason?: string;
    }) => Promise<{
      ok: boolean;
      retracted?: KnowledgeRecord[];
      skipped?: Array<{ id: string; reason: string }>;
      error?: string;
    }>;
    pruneStaleCandidates?: (input?: {
      maxAgeDays?: number;
    }) => Promise<{ ok: boolean; pruned?: number; ids?: string[]; error?: string }>;
    renewReview?: (input: {
      id: string;
      nextReviewAfter: string;
    }) => Promise<{ ok: boolean; record?: KnowledgeRecord; error?: string }>;
    list: (filter?: {
      state?: KnowledgeState;
      scope?: KnowledgeScope;
      workspaceId?: string;
      sensitivity?: KnowledgeSensitivity;
      includeInactive?: boolean;
      limit?: number;
    }) => Promise<KnowledgeRecord[]>;
    recall: (opts?: {
      workspaceId?: string;
      agent?: string;
      query?: string;
      limit?: number;
    }) => Promise<KnowledgeRecord[]>;
    search: (query: string, limit?: number) => Promise<KnowledgeRecord[]>;
    stats: () => Promise<KnowledgeStats>;
    embeddingStatus?: () => Promise<import('../../shared/knowledge-types').NeuralEmbeddingStatus | null>;
    configureEmbeddings?: (input: {
      enabled?: boolean;
      includeLocal?: boolean;
    }) => Promise<{
      ok: boolean;
      status?: import('../../shared/knowledge-types').NeuralEmbeddingStatus;
      error?: string;
    }>;
    syncEmbeddings?: (input?: {
      limit?: number;
    }) => Promise<import('../../shared/knowledge-types').NeuralEmbeddingSyncResult>;
    localHealth?: (input?: {
      maxAgeDays?: number;
    }) => Promise<import('../../shared/knowledge-types').LocalKnowledgeHealthSummary | null>;
    runLocalCurator?: (input?: {
      maxAgeDays?: number;
    }) => Promise<import('../../shared/knowledge-types').LocalCuratorResult>;
  }

  interface ElectronVaultApi {
    status: () => Promise<VaultSyncStatus>;
    sync: () => Promise<VaultSyncStatus>;
    nodes: () => Promise<GraphNode[]>;
    links: () => Promise<GraphLink[]>;
    search: (query: string, limit?: number) => Promise<VaultSearchHit[]>;
    openFolder: () => Promise<{ ok: boolean; path: string; error?: string }>;
    chooseFolder: () => Promise<{ ok: boolean; canceled?: boolean; path: string; status?: VaultSyncStatus }>;
    setWatch: (enabled: boolean) => Promise<VaultSyncStatus>;
    importMarkdownFolder: () => Promise<VaultImportResult>;
    importCodexExports: () => Promise<VaultImportResult>;
  }

  interface ElectronQuickCaptureApi {
    open: () => Promise<{ ok: boolean; shortcut?: string; registered?: boolean }>;
    hide: () => Promise<{ ok: boolean }>;
    openMain: () => Promise<{ ok: boolean }>;
  }

  /**
   * Renderer-facing Live.md surface — mirrors the preload `liveProfile`
   * namespace (CMR-224 Slice 2). Local only: `live_profile` egress is forbidden,
   * so nothing here reaches the shared backend.
   */
  interface ElectronLiveProfileApi {
    read: () => Promise<LiveProfileReadResult>;
    write: (body: string) => Promise<LiveProfileWriteResult>;
    reveal: () => Promise<{ ok: boolean; filePath: string }>;
  }

  /**
   * Renderer-facing graph-agent IPC surface — mirrors the preload `graphAgent`
   * namespace. The Izzi key stays in main; the renderer only sees the reply +
   * branch classification. `classification` is structurally the renderer
   * `BranchClassification` (same 5-type union, same fields).
   */
  interface ElectronGraphAgentApi {
    chat: (payload: {
      node: GraphNode;
      ancestors: GraphNode[];
      message: string;
    }) => Promise<{ reply: string; classification: BranchClassification | null }>;
  }

  /** Renderer-facing izzi-native agent IPC (Socrates/Orchestrator). Key stays in main. */
  interface ElectronIzziAgentApi {
    chat: (payload: {
      systemPrompt: string;
      message: string;
      history?: { role: 'system' | 'user' | 'assistant'; content: string }[];
      model?: string;
      maxTokens?: number;
    }) => Promise<{ reply: string; error?: string; truncated?: boolean }>;
  }

  /** Affiliate DTOs — mirror the main-process AffiliateClient (money flow). */
  interface AffiliateStats {
    code: string;
    referralLink: string;
    totalReferrals: number;
    pendingVnd: number;
    availableVnd: number;
    paidVnd: number;
    totalEarningsVnd: number;
  }
  interface AffiliateCommission {
    id: string;
    referred_email: string;
    amount_vnd: number;
    commission_vnd: number;
    status: string;
    available_at: string;
    created_at: string;
  }
  interface AffiliateWithdrawal {
    id: string;
    amount_vnd: number;
    method: string;
    status: string;
    created_at: string;
    admin_note?: string;
  }
  interface AffiliateWithdrawInput {
    amount: number;
    method: 'bank_transfer' | 'credit_convert';
    bankInfo?: { bank: string; accountNo: string; accountName: string };
  }
  type AffiliateMutationResult =
    | { success: true; creditsAdded?: number }
    | { success: false; error: string };

  /** Renderer-facing affiliate IPC surface — mirrors the preload `affiliate` namespace. */
  interface ElectronAffiliateApi {
    stats: () => Promise<AffiliateStats | null>;
    commissions: () => Promise<AffiliateCommission[]>;
    withdrawals: () => Promise<AffiliateWithdrawal[]>;
    withdraw: (input: AffiliateWithdrawInput) => Promise<AffiliateMutationResult>;
    convertCredit: (amount: number) => Promise<AffiliateMutationResult>;
    openWeb: () => Promise<{ ok: boolean; url?: string }>;
  }

  /** Izzi account DTOs — mirror the main-process IzziAccountClient (Settings → API & Usage). */
  type IzziOverviewFailure = 'not-signed-in' | 'unauthorized' | 'forbidden' | 'network';
  interface IzziApiKey {
    id: string;
    name: string;
    prefix: string;
    status: string;
    lastUsedAt: string | null;
    createdAt: string;
  }
  interface IzziUsageStats {
    totalCost: number;
    totalRequests: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    daily: Array<{ day: string; cost: number }>;
    byModel: Array<{ model: string; cost: number; requests: number }>;
  }
  interface IzziOverview {
    ok: boolean;
    reason?: IzziOverviewFailure;
    balance: number | null;
    plan: string | null;
    stats: IzziUsageStats | null;
    keys: IzziApiKey[] | null;
    inUseKeyId: string | null;
    managedKeyId: string | null;
  }
  interface IzziUsageRow {
    id: string;
    createdAt: string;
    model: string;
    keyName: string;
    inputTokens: number;
    outputTokens: number;
    cost: number;
    durationMs: number;
    statusCode: number;
  }
  interface IzziUsagePage {
    ok: boolean;
    reason?: IzziOverviewFailure;
    rows: IzziUsageRow[];
    hasMore: boolean;
  }
  type IzziCreateKeyResult =
    | { success: true; key: string; id: string; name: string; savedLocally: boolean }
    | { success: false; error: string };
  type IzziRevokeKeyResult =
    | { success: true; wasInUse: boolean; wasManaged: boolean }
    | { success: false; error: string };

  /** Renderer-facing Izzi account IPC surface — mirrors the preload `izziAccount` namespace. */
  interface ElectronIzziAccountApi {
    overview: () => Promise<IzziOverview>;
    recentUsage: (offset: number) => Promise<IzziUsagePage>;
    createKey: (name: string) => Promise<IzziCreateKeyResult>;
    revokeKey: (id: string) => Promise<IzziRevokeKeyResult>;
    openDashboard: () => Promise<{ ok: boolean }>;
    openTopUp: () => Promise<{ ok: boolean }>;
  }

  interface ElectronMarketingApi {
    getSnapshot: () => Promise<MarketingWorkspaceSnapshot>;
    selectWorkspace: () => Promise<MarketingPathSelectionResult>;
    selectVideoTemplate: () => Promise<MarketingPathSelectionResult>;
    openPath: (relativePath: string) => Promise<{ ok: boolean; error?: string }>;
  }

  interface ElectronCustomerMarketingApi {
    getSnapshot: () => Promise<CustomerMarketingSnapshot>;
    refreshSnapshot: () => Promise<CustomerMarketingSnapshot>;
    measurePageSpeed: (
      input: CustomerMarketingPageSpeedInput,
    ) => Promise<CustomerMarketingPageSpeedResult>;
    deepReview: (
      input: CustomerMarketingDeepReviewInput,
    ) => Promise<CustomerMarketingDeepReviewResult>;
    getProductMarketingContext: () => Promise<CustomerProductMarketingContextV1 | null>;
    saveProductMarketingContext: (
      input: CustomerProductMarketingContextSaveInput,
    ) => Promise<CustomerProductMarketingContextMutationResult>;
    listIntegrationCredentials: () => Promise<CustomerMarketingCredentialListResult>;
    revokeIntegrationCredential: (
      input: CustomerMarketingCredentialRevokeInput,
    ) => Promise<CustomerMarketingCredentialRevokeResult>;
    listConnectorOperations: () => Promise<CustomerMarketingConnectorOperationListResult>;
    checkIntegrationHealth: (
      input: CustomerMarketingConnectorHealthInput,
    ) => Promise<CustomerMarketingConnectorHealthResult>;
    getCanaryReadiness: () => Promise<CustomerMarketingCanaryReadinessResult>;
    configureTelegramSandbox: (
      input: CustomerMarketingTelegramSandboxSetupInput,
    ) => Promise<CustomerMarketingTelegramSandboxSetupResult>;
    prepareTelegramCanaryCandidate: (
      input: CustomerMarketingTelegramCanaryCandidateRequest,
    ) => Promise<CustomerMarketingTelegramCanaryCandidateResult>;
    approveTelegramCanaryCandidate: (
      input: CustomerMarketingTelegramCanaryNamedApprovalRequest,
    ) => Promise<CustomerMarketingTelegramCanaryNamedApprovalResult>;
    enableTelegramCanary: (
      input: CustomerMarketingTelegramCanaryEnableRequest,
    ) => Promise<CustomerMarketingTelegramCanaryEnableResult>;
    rollbackTelegramCanary: (
      input: CustomerMarketingTelegramCanaryRollbackRequest,
    ) => Promise<CustomerMarketingTelegramCanaryRollbackResult>;
    sendTelegramCanary: (
      input: CustomerMarketingTelegramCanarySendRequest,
    ) => Promise<CustomerMarketingTelegramCanarySendResult>;
    listMarketingResources: (kind: CustomerMarketingResourceKind) => Promise<CustomerMarketingResourceListResult>;
    selectLegacyAutoPostManifest: () => Promise<CustomerMarketingLegacyImportSelectionResult>;
    importLegacyAutoPostManifest: (
      input: CustomerMarketingLegacyImportConfirmedInput,
    ) => Promise<CustomerMarketingLegacyImportMutationResult>;
    listMarketingCalendar: (input?: CustomerMarketingCalendarInput) => Promise<CustomerMarketingResourceListResult>;
    getMarketingAnalytics: (input: CustomerMarketingAnalyticsWindow) => Promise<CustomerMarketingAnalyticsResult>;
    /** Read-only lifecycle receipts; the workspace is derived in main, never sent from here. */
    listMarketingResourceAudit: (input: CustomerMarketingResourceAuditInput) => Promise<CustomerMarketingResourceAuditResult>;
    listMarketingWorkflowSources: (target: CustomerMarketingWorkflowTarget) => Promise<CustomerMarketingWorkflowSourceListResult>;
    listMarketingWorkflows: (target: CustomerMarketingWorkflowTarget) => Promise<CustomerMarketingWorkflowListResult>;
    prepareMarketingWorkflow: (input: CustomerMarketingWorkflowPrepareRequest) => Promise<CustomerMarketingWorkflowMutationResult>;
    reviewMarketingWorkflow: (input: CustomerMarketingWorkflowReviewRequest) => Promise<CustomerMarketingWorkflowMutationResult>;
    checkExternalActionGate: (input: CustomerMarketingActionGateRequest) => Promise<CustomerMarketingActionGateResult>;
    createMarketingResource: (input: CustomerMarketingResourceCreateInput) => Promise<CustomerMarketingResourceMutationResult>;
    selectMarketingAssetVideo: () => Promise<CustomerMarketingAssetSelectionResult>;
    uploadMarketingAssetVideo: (
      input: CustomerMarketingAssetUploadInput,
    ) => Promise<CustomerMarketingAssetUploadResult>;
    updateMarketingResource: (input: CustomerMarketingResourceUpdateInput) => Promise<CustomerMarketingResourceMutationResult>;
    reviewMarketingResource: (input: CustomerMarketingResourceReviewInput) => Promise<CustomerMarketingResourceMutationResult>;
    archiveMarketingResource: (input: CustomerMarketingResourceArchiveInput) => Promise<CustomerMarketingResourceArchiveResult>;
    listWorkspaceMembers: () => Promise<CustomerWorkspaceMembersResult>;
    updateWorkspaceMemberRole: (input: CustomerWorkspaceMemberRoleInput) => Promise<CustomerWorkspaceMembersResult>;
    createWorkspaceInvitation: (input: CustomerWorkspaceInvitationInput) => Promise<CustomerWorkspaceInvitationResult>;
    retryWorkspaceInvitationCopy: () => Promise<CustomerWorkspaceInvitationResult>;
    consumeWorkspaceInvitationStatus: () => Promise<CustomerWorkspaceInvitationAcceptanceResult | null>;
    onWorkspaceInvitationStatus: (
      listener: (result: CustomerWorkspaceInvitationAcceptanceResult) => void,
    ) => () => void;
    saveOnboarding: (input: CustomerOnboardingInput) => Promise<CustomerMutationResult>;
    createGoal: (input: CustomerGoalInput) => Promise<CustomerMutationResult>;
    askDirector: (input: CustomerDirectorInput) => Promise<CustomerMutationResult>;
    markCampaignCell: (input: CampaignCellDoneInput) => Promise<CustomerMutationResult>;
    unmarkCampaignCell: (input: CampaignCellUnmarkInput) => Promise<CustomerMutationResult>;
    addCampaignChannel: (input: CampaignAddChannelInput) => Promise<CustomerMutationResult>;
    selectMediaProject: () => Promise<CustomerMediaProjectSelectionResult>;
    repairVoiceStudio: () => Promise<CustomerVoiceStudioRepairResult>;
    runMediaPreview: (input: CustomerMediaPreviewInput) => Promise<CustomerMutationResult>;
    createMediaVoicePreview: (input: CustomerMediaVoicePreviewInput) => Promise<CustomerMutationResult>;
    createMediaVideoPreview: (input: CustomerMediaVideoPreviewInput) => Promise<CustomerMutationResult>;
    openMediaVideoPreview: (input: CustomerMediaVideoPreviewInput) => Promise<CustomerMutationResult>;
    reviewApproval: (input: CustomerReviewInput) => Promise<CustomerMutationResult>;
    runScheduledJobNow: (input: { jobId: string }) => Promise<CustomerMutationResult>;
    cancelScheduledJob: (input: { jobId: string }) => Promise<CustomerMutationResult>;
    approveDraft: (input: { draftId: string }) => Promise<CustomerMutationResult>;
    checkScheduleReadiness: () => Promise<CustomerChannelReadiness[]>;
    onChanged: (listener: () => void) => () => void;
  }

  type AutopostConnectPlatform = 'facebook' | 'youtube';

  interface AutopostAccountSummary {
    id: string;
    platform: string;
    name: string;
    status: string;
    active: boolean;
  }

  interface ElectronAutopostApi {
    getStatus: () => Promise<{
      enabled: boolean;
      connected: boolean;
      backendUrl: string;
      workspaceId: string | null;
      accounts: number | null;
    }>;
    setEnabled: (enabled: boolean) => Promise<{ ok: boolean; enabled: boolean; error?: string }>;
    listAccounts: () => Promise<{ ok: boolean; accounts?: AutopostAccountSummary[]; error?: string }>;
    beginConnect: (platform: AutopostConnectPlatform) => Promise<{ ok: boolean; error?: string }>;
    listPosts: (status?: string) => Promise<{ ok: boolean; posts?: unknown[]; error?: string }>;
    createDraft: (input: { content: string; title?: string }) => Promise<{ ok: boolean; error?: string }>;
    openWeb: () => Promise<{ ok: boolean; url: string }>;
  }

  /**
   * Native Marketing (native-marketing, Phase 1) — the in-app surface backed by
   * IzziAPI `/api/marketing`. These mirror the main-process allowlists in
   * `main/marketing/native-marketing-client`: every field here is one the main
   * process explicitly rebuilt, so no token, cookie or provider credential can
   * appear on this side. Failures are bounded codes, never server error text.
   */
  type NativeMarketingPlatform = 'facebook' | 'instagram' | 'threads' | 'youtube' | 'tiktok' | 'linkedin' | 'x';

  type NativeMarketingPostStatus = 'draft' | 'scheduled' | 'publishing' | 'published' | 'failed' | 'cancelled';

  type NativeMarketingOperatingMode = 'copilot' | 'semi_autonomous' | 'guarded_autonomous';

  type NativeMarketingRole = 'owner' | 'manager' | 'editor' | 'reviewer' | 'viewer';

  type NativeMarketingPlan = 'free' | 'starter' | 'pro' | 'max' | 'ultra';

  type NativeMarketingAccountStatus =
    | 'connected'
    | 'pending'
    | 'expired'
    | 'needs_reauth'
    | 'revoked'
    | 'error'
    | 'disconnected';

  type NativeMarketingErrorCode =
    | 'configuration-required'
    | 'not-signed-in'
    | 'invalid-workspace-id'
    | 'invalid-workspace-name'
    | 'invalid-operating-mode'
    | 'unsupported-platform'
    | 'invalid-post-status'
    | 'invalid-draft'
    | 'invalid-response'
    | 'auth-required'
    | 'forbidden'
    | 'not-found'
    | 'conflict'
    | 'rate-limited'
    | 'server-error'
    | 'request-rejected'
    | 'network-error';

  interface NativeMarketingFailure {
    ok: false;
    error: NativeMarketingErrorCode;
  }

  interface NativeMarketingWorkspaceSummary {
    id: string;
    name: string;
    role: NativeMarketingRole;
    plan: NativeMarketingPlan;
    creditsLimit: number | null;
    creditsUsed: number | null;
  }

  interface NativeMarketingAccountSummary {
    id: string;
    platform: NativeMarketingPlatform;
    name: string;
    status: NativeMarketingAccountStatus;
    active: boolean;
  }

  type NativeMarketingBackendAccountStatus = 'connected' | 'needs_reauth' | 'revoked';
  type NativeMarketingAccountReadiness = 'ready' | 'expired' | 'needs_reauth' | 'revoked';
  type NativeMarketingAccountReadinessReason =
    | 'account_connected'
    | 'token_expired'
    | 'access_token_missing'
    | 'account_needs_reauth'
    | 'account_revoked';

  interface NativeMarketingAccountHealthSummary {
    id: string;
    platform: NativeMarketingPlatform;
    name: string;
    accountStatus: NativeMarketingBackendAccountStatus;
    tokenExpiresAt: string | null;
    hasAccessToken: boolean;
    hasRefreshToken: boolean;
    readiness: NativeMarketingAccountReadiness;
    reason: NativeMarketingAccountReadinessReason;
  }

  interface NativeMarketingAccountHealthSnapshot {
    workspaceId: string;
    checkedAt: string;
    authority: 'backend_oauth';
    externalActionPerformed: false;
    accounts: NativeMarketingAccountHealthSummary[];
  }

  type NativeMarketingProviderConnectionState =
    | 'ready'
    | 'expired'
    | 'needs_reauth'
    | 'revoked'
    | 'invalid'
    | 'disconnected';

  interface NativeMarketingProviderConnectionCounts {
    total: number;
    ready: number;
    expired: number;
    needsReauth: number;
    revoked: number;
    invalid: number;
  }

  interface NativeMarketingProviderRouteDefinition {
    id: 'marketing.workspace.campaign.v1' | 'marketing.workspace.content.v1' | 'marketing.workspace.asset.v1' | 'marketing.workspace.knowledge.v1';
    resource: 'campaign' | 'content' | 'asset' | 'knowledge';
    operations: Array<'read' | 'draft' | 'validate'>;
  }

  interface NativeMarketingProviderSummary {
    platform: NativeMarketingPlatform;
    adapter: 'implemented' | 'not_implemented';
    connection: {
      state: NativeMarketingProviderConnectionState;
      counts: NativeMarketingProviderConnectionCounts;
    };
    routeIds: NativeMarketingProviderRouteDefinition['id'][];
    workflowReady: true;
    liveReady: false;
  }

  interface NativeMarketingProviderRouteSnapshot {
    contractVersion: 'marketing-provider-routes.v1';
    workspaceId: string;
    checkedAt: string;
    authority: 'backend_oauth';
    policy: {
      allowedOperations: Array<'read' | 'draft' | 'validate'>;
      deniedOperations: Array<'publish' | 'schedule' | 'send' | 'bulk' | 'spend' | 'integration.write' | 'contacts.write'>;
      externalExecution: 'blocked';
    };
    routes: NativeMarketingProviderRouteDefinition[];
    providers: NativeMarketingProviderSummary[];
    externalActionPerformed: false;
  }

  interface NativeMarketingPostSummary {
    id: string;
    title: string;
    status: NativeMarketingPostStatus;
    excerpt: string;
    scheduledAt: string | null;
    updatedAt: string | null;
  }

  type NativeMarketingWorkspaceListResult =
    | { ok: true; workspaces: NativeMarketingWorkspaceSummary[] }
    | NativeMarketingFailure;

  type NativeMarketingWorkspaceResult =
    | { ok: true; workspace: NativeMarketingWorkspaceSummary }
    | NativeMarketingFailure;

  type NativeMarketingAccountListResult =
    | { ok: true; accounts: NativeMarketingAccountSummary[] }
    | NativeMarketingFailure;

  type NativeMarketingAccountHealthResult =
    | { ok: true; health: NativeMarketingAccountHealthSnapshot }
    | NativeMarketingFailure;

  type NativeMarketingProviderRouteResult =
    | { ok: true; providerRoutes: NativeMarketingProviderRouteSnapshot }
    | NativeMarketingFailure;

  type NativeMarketingPostListResult =
    | { ok: true; posts: NativeMarketingPostSummary[] }
    | NativeMarketingFailure;

  type NativeMarketingPostResult =
    | { ok: true; post: NativeMarketingPostSummary }
    | NativeMarketingFailure;

  interface NativeMarketingOAuthSession {
    state: string;
    authorizeUrl: string;
    expiresAt: string | null;
  }

  type NativeMarketingOAuthStateResult =
    | { ok: true; platform: NativeMarketingPlatform; state: NativeMarketingOAuthSession }
    | NativeMarketingFailure;

  type NativeMarketingOAuthCallbackResult =
    | { ok: true; platform: NativeMarketingPlatform; exchange: 'linked'; account: NativeMarketingAccountSummary }
    | { ok: true; platform: NativeMarketingPlatform; exchange: 'not_configured' | 'not_requested' | 'not_implemented'; account: null }
    | NativeMarketingFailure;

  interface ElectronNativeMarketingApi {
    listWorkspaces: () => Promise<NativeMarketingWorkspaceListResult>;
    createWorkspace: (
      input: { name: string; operatingMode?: NativeMarketingOperatingMode },
    ) => Promise<NativeMarketingWorkspaceResult>;
    listAccounts: (workspaceId: string) => Promise<NativeMarketingAccountListResult>;
    listAccountHealth: (workspaceId: string) => Promise<NativeMarketingAccountHealthResult>;
    listProviderRoutes: (workspaceId: string) => Promise<NativeMarketingProviderRouteResult>;
    createOAuthState: (
      workspaceId: string,
      platform: NativeMarketingPlatform,
    ) => Promise<NativeMarketingOAuthStateResult>;
    beginConnect: (
      workspaceId: string,
      platform: NativeMarketingPlatform,
    ) => Promise<{ ok: boolean; error?: string }>;
    onOAuthStatus: (listener: (result: NativeMarketingOAuthCallbackResult) => void) => () => void;
    listPosts: (workspaceId: string, status?: string) => Promise<NativeMarketingPostListResult>;
    createDraftPost: (
      workspaceId: string,
      input: { platform: NativeMarketingPlatform; content: string; title?: string },
    ) => Promise<NativeMarketingPostResult>;
  }
  /**
   * The renderer view of the preload `electronAPI`. The new graph/memory
   * namespaces are typed precisely from the shared models (Req 7.4); all other
   * existing namespaces stay loosely typed via the index signature so this
   * change is purely additive and never regresses existing call sites.
   */
  interface ElectronApi {
    graph?: ElectronGraphApi;
    memory?: ElectronMemoryApi;
    liveProfile?: ElectronLiveProfileApi;
    graphAgent?: ElectronGraphAgentApi;
    izziAgent?: ElectronIzziAgentApi;
    affiliate?: ElectronAffiliateApi;
    izziAccount?: ElectronIzziAccountApi;
    marketing?: ElectronMarketingApi;
    customerCare?: {
      getSnapshot(): Promise<CustomerCareSnapshot>;
      saveSetup(input: CustomerCareSetup): Promise<CustomerCareMutationResult>;
      assist(input: CustomerCareAssistInput): Promise<CustomerCareAssistResult>;
      connectFacebookPage(): Promise<CustomerCareFacebookConnectResult>;
      selectFacebookPage(input: CustomerCareFacebookSelectInput): Promise<CustomerCareFacebookActionResult>;
      getBackfillStatus(): Promise<CustomerCareBackfillStatusResult>;
      disconnectFacebookPage(): Promise<CustomerCareFacebookActionResult>;
      takeFacebookPageChoices(): Promise<CustomerCareFacebookChoicesEvent | null>;
      onFacebookPageChoices(listener: (event: CustomerCareFacebookChoicesEvent) => void): () => void;
      getFacebookInbox(): Promise<CustomerCareInboxResult>;
      setFacebookInbox(input: CustomerCareInboxInput): Promise<CustomerCareInboxResult>;
      listLeads(input: CustomerCareLeadListInput): Promise<CustomerCareLeadListResult>;
      setLeadStatus(input: CustomerCareLeadStatusInput): Promise<CustomerCareLeadStatusResult>;
      purgeLead(input: CustomerCareLeadPurgeInput): Promise<CustomerCareLeadPurgeResult>;
      syncRecentLeads(): Promise<CustomerCareSyncRecentResult>;
      getAutoReply(): Promise<CustomerCareAutoReplyResult>;
      setAutoReply(input: CustomerCareAutoReplyInput): Promise<CustomerCareAutoReplyResult>;
      listCrm(input: CustomerCareCrmListInput): Promise<CustomerCareCrmListResult>;
      searchCrm?(input: CustomerCareCrmSearchInput): Promise<CustomerCareCrmSearchResult>;
      saveCrmProfile(input: CustomerCareCrmSaveInput): Promise<CustomerCareCrmSaveResult>;
      saveCrmTeam(input: CustomerCareCrmTeamSaveInput): Promise<CustomerCareCrmTeamSaveResult>;
      bulkAssignCrm(input: CustomerCareCrmBulkAssignInput): Promise<CustomerCareCrmBulkAssignResult>;
      identityAction(input: CustomerCareCrmIdentityActionInput): Promise<CustomerCareCrmIdentityActionResult>;
      refreshIdentity(input: CustomerCareCrmIdentityRefreshInput): Promise<CustomerCareCrmIdentityRefreshResult>;
    };
    salesCoach?: {
      generateScript(input: {
        row: unknown;
        products?: unknown[];
        identityEnabled?: boolean;
      }): Promise<SalesCoachResult>;
      saveLesson(input: {
        title: string;
        summary: string;
        topicKey?: string;
        kind?: 'lesson' | 'procedure' | 'pitfall';
      }): Promise<{ ok: true; recordId: string } | { ok: false; error: string }>;
      distillFromCrm(input: {
        rows: unknown[];
        products?: unknown[];
        identityEnabled?: boolean;
        expectedWorkspaceId?: string;
      }): Promise<{ ok: true; queuedCount: number; candidates: DistilledSalesLessonCandidate[] } | { ok: false; error: string }>;
      recordFeedback?(input: SalesCoachFeedbackInput): Promise<{ ok: true } | { ok: false; error: string }>;
    };
    marketingAds?: {
      getStatus(): Promise<MarketingAdsStatusResult>;
      connectMetaAds(): Promise<MarketingAdsConnectResult>;
      saveMetaAccounts(input: MarketingAdsSaveMetaAccountsInput): Promise<MarketingAdsSaveMetaAccountsResult>;
      disconnectMetaAds(): Promise<MarketingAdsDisconnectResult>;
      connectGoogleAds?(): Promise<MarketingAdsConnectResult>;
      saveGoogleAccounts?(input: MarketingAdsSaveProviderAccountsInput): Promise<MarketingAdsSaveProviderAccountsResult>;
      disconnectGoogleAds?(): Promise<MarketingAdsDisconnectResult>;
      connectTikTokAds?(): Promise<MarketingAdsConnectResult>;
      saveTikTokAccounts?(input: MarketingAdsSaveProviderAccountsInput): Promise<MarketingAdsSaveProviderAccountsResult>;
      disconnectTikTokAds?(): Promise<MarketingAdsDisconnectResult>;
      getOverview(input?: MarketingAdsOverviewInput): Promise<MarketingAdsOverviewResult>;
      executeCampaignAction?(input: MarketingAdsExecuteActionInput): Promise<MarketingAdsExecuteActionResult>;
      listCampaignActionAudits?(input?: { limit?: number }): Promise<MarketingAdsAuditListResult>;
      getGoogleSearchTerms?(input?: MarketingAdsGoogleDrilldownInput): Promise<MarketingAdsGoogleSearchTermsResult>;
      getGoogleKeywords?(input?: MarketingAdsGoogleDrilldownInput): Promise<MarketingAdsGoogleKeywordsResult>;
      getGooglePlacements?(input?: MarketingAdsGoogleDrilldownInput): Promise<MarketingAdsGooglePlacementsResult>;
      getGooglePaidOrganic?(input?: MarketingAdsGoogleDrilldownInput): Promise<MarketingAdsGooglePaidOrganicResult>;
      getMetaAdSets?(input?: MarketingAdsMetaDrilldownInput): Promise<MarketingAdsMetaAdSetsResult>;
      getMetaAds?(input?: MarketingAdsMetaDrilldownInput): Promise<MarketingAdsMetaAdsResult>;
      takeOAuthEvent(): Promise<MarketingAdsOAuthEvent | null>;
      onOAuthEvent(listener: (event: MarketingAdsOAuthEvent) => void): () => void;
      getOptimizerConfig(): Promise<AdsOptimizerConfigResult | AdsOptimizerFailure>;
      saveOptimizerConfig(input: AdsOptimizerConfigSaveInput): Promise<AdsOptimizerConfigResult | AdsOptimizerFailure>;
      listOptimizerSkills(): Promise<{ ok: true; skills: AdsOptimizerSkillSummary[] } | AdsOptimizerFailure>;
      analyzeWithPrompt(input: AdsPromptAnalysisInput): Promise<AdsOptimizationAnalysisResult | AdsOptimizerFailure>;
      saveOptimizerLesson(input: {
        title: string;
        summary: string;
        topicKey?: string;
        kind?: 'lesson' | 'procedure' | 'pitfall';
      }): Promise<{ ok: true; recordId: string } | AdsOptimizerFailure>;
      getPancakePosStatus?(): Promise<{ ok: true; summary: AdsPancakePosConnectionSummary } | AdsOptimizerFailure>;
      connectPancakePos?(input: AdsPancakePosConnectInput): Promise<AdsPancakePosConnectResult>;
      syncPancakePos?(input: AdsPancakePosSyncInput): Promise<AdsPancakePosSyncResult>;
      disconnectPancakePos?(): Promise<
        { ok: true; summary: AdsPancakePosConnectionSummary; config: AdsWorkspaceOptimizerConfig } | AdsOptimizerFailure
      >;
      getWatchSchedules?(): Promise<{ ok: true; snapshot: AdsWatchSchedulerSnapshot } | AdsOptimizerFailure>;
      saveWatchSchedule?(
        input: AdsWatchSaveScheduleInput,
      ): Promise<{ ok: true; snapshot: AdsWatchSchedulerSnapshot } | AdsOptimizerFailure>;
      runWatchScheduleNow?(input: {
        id: AdsScheduleTemplateId;
        datePreset?: AdsDatePreset;
      }): Promise<{ ok: true; snapshot: AdsWatchSchedulerSnapshot; run: AdsWatchRunRecord } | AdsOptimizerFailure>;
      onWatchEvent?(listener: (event: AdsWatchEvent) => void): () => void;
      getWatchTelegramStatus?(): Promise<AdsWatchTelegramResult>;
      saveWatchTelegramConfig?(input: AdsWatchTelegramSaveInput): Promise<AdsWatchTelegramResult>;
      testWatchTelegramAlert?(): Promise<AdsWatchTelegramResult>;
      disconnectWatchTelegram?(): Promise<AdsWatchTelegramResult>;
    };
    marketingSeoGeo?: {
      getStatus(): Promise<MarketingSeoGeoStatusResult>;
      connectGoogle(): Promise<MarketingSeoGeoConnectResult>;
      updateConfig(input: MarketingSeoGeoConfigInput): Promise<MarketingSeoGeoStatusResult>;
      disconnect(): Promise<MarketingSeoGeoDisconnectResult>;
      getOverview(input?: MarketingSeoGeoOverviewInput): Promise<MarketingSeoGeoOverviewResult>;
      auditUrl(input: { url: string }): Promise<MarketingSeoGeoAuditResult>;
      takeOAuthEvent(): Promise<MarketingSeoGeoOAuthEvent | null>;
      onOAuthEvent(listener: (event: MarketingSeoGeoOAuthEvent) => void): () => void;
    };
    agentProfiles?: {
      get(): Promise<AgentProfilesResult>;
      refresh(): Promise<AgentProfilesResult>;
      approve(input: AgentProfileActionInput): Promise<AgentProfilesResult>;
      discard(input: AgentProfileActionInput): Promise<AgentProfilesResult>;
      forget(input: AgentProfileActionInput): Promise<AgentProfilesResult>;
    };
    workflows?: {
      listTemplates(): Promise<Array<{ template: WorkflowDefinition; graphDigest: string }>>;
      listSaved(): Promise<Array<{ id: string; version: number; graphDigest: string; definition: WorkflowDefinition }>>;
      listPendingApprovals(): Promise<WorkflowPendingApprovalSummary[]>;
      getRun(runId: string): Promise<WorkflowExecutionResult | null>;
      save(definition: WorkflowDefinition): Promise<{
        ok: boolean;
        saved?: { id: string; version: number; graphDigest: string; definition: WorkflowDefinition };
        revokedGrantsCount?: number;
        strippedHostToolsCount?: number;
        errors?: string[];
      }>;
      importJson(rawJson: string): Promise<{
        ok: boolean;
        saved?: { id: string; version: number; graphDigest: string; definition: WorkflowDefinition };
        revokedGrantsCount?: number;
        strippedHostToolsCount?: number;
        errors?: string[];
      }>;
      exportJson(workflowId: string): Promise<{ ok: boolean; json?: string; graphDigest?: string; error?: string }>;
      run(input: {
        workflowId: string;
        businessKey?: string;
        triggerPayload?: Record<string, unknown>;
        triggerTainted?: boolean;
      }): Promise<{ ok: boolean; result?: WorkflowExecutionResult; error?: string }>;
      onRunProgress(listener: (snapshot: WorkflowExecutionResult) => void): () => void;
      resolveApproval(input: {
        runId: string;
        nodeId: string;
        expectedGraphDigest: string;
        expectedArtifactDigest: string;
        approved: boolean;
        reviewerNote?: string;
      }): Promise<{ ok: boolean; result?: WorkflowExecutionResult; error?: string }>;
      cancelRun(runId: string, reason?: string): Promise<{ ok: boolean; result?: WorkflowExecutionResult; error?: string }>;
      listGrants(workflowId?: string): Promise<unknown[]>;
      reconcileInDoubt(input: {
        grantId: string;
        outcome: 'confirmed_applied' | 'confirmed_not_applied';
        reconciliationMarker: string;
      }): Promise<{ ok: boolean; grant?: unknown; runResult?: WorkflowExecutionResult | null; error?: string }>;
    };
    finance?: {
      getOverview(input?: {
        fromDate?: string;
        toDate?: string;
        fx?: FxRateProvenance;
      }): Promise<{ ok: boolean; overview?: TrueUnitEconomicsSummary; complianceNotice?: string; error?: string }>;
      listEntries(limit?: number): Promise<JournalEntryRecord[]>;
      postEntry(input: Omit<PostJournalEntryInput, 'approvedBy'>): Promise<{ ok: boolean; entry?: JournalEntryRecord; error?: string }>;
      reverseEntry(input: { entryId: string; reason: string; entryDate?: string }): Promise<{ ok: boolean; entry?: JournalEntryRecord; error?: string }>;
      importBankCsv(input: { bankAccount: string; rawCsv: string }): Promise<{
        ok: boolean;
        importedCount?: number;
        duplicateCount?: number;
        skippedRows?: number;
        error?: string;
      }>;
      listBankTransactions(limit?: number): Promise<BankTransactionRecord[]>;
      listReconciliationDrafts(status?: ReconciliationDraftRecord['status']): Promise<ReconciliationDraftRecord[]>;
      proposeReconciliation(
        candidates: Array<{ orderRef: string; expectedAmountVnd: number; productSku?: string | null; cogsVnd?: number }>,
      ): Promise<{ ok: boolean; drafts?: ReconciliationDraftRecord[]; error?: string }>;
      confirmReconciliation(input: {
        draftId: string;
        approve: boolean;
        productSku?: string | null;
        cogsVnd?: number;
      }): Promise<{ ok: boolean; draft?: ReconciliationDraftRecord; entry?: JournalEntryRecord | null; error?: string }>;
      verifyIntegrity(): Promise<LedgerIntegrityReport>;
      listEvents(input?: { limit?: number; topic?: DepartmentEventTopic }): Promise<DepartmentEventEnvelope[]>;
      commandCenterSnapshot(input?: {
        fromDate?: string;
        toDate?: string;
        fx?: FxRateProvenance;
      }): Promise<{ ok: boolean; snapshot?: FounderCommandCenterSnapshot; error?: string }>;
    };
    knowledge?: ElectronKnowledgeApi;
    vault?: ElectronVaultApi;
    quickCapture?: ElectronQuickCaptureApi;
    customerMarketing?: ElectronCustomerMarketingApi;
    autopost?: ElectronAutopostApi;
    nativeMarketing?: ElectronNativeMarketingApi;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [key: string]: any;
  }

  interface Window {
    electronAPI?: ElectronApi;
  }
}
