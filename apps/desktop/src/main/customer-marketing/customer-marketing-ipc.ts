import { dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { isTrustedMarketingSender } from '../marketing/marketing-ipc';
import type {
  CustomerDirectorInput,
  CustomerGoalInput,
  CustomerMarketingSnapshot,
  CustomerMarketingAnalyticsResult,
  CustomerMarketingAssetSelectionResult,
  CustomerMarketingAssetUploadResult,
  CustomerProductMarketingContextMutationResult,
  CustomerProductMarketingContextV1,
  CustomerMarketingResourceArchiveResult,
  CustomerMarketingResourceAuditResult,
  CustomerMarketingResourceListResult,
  CustomerMarketingResourceMutationResult,
  CustomerMarketingWorkflowListResult,
  CustomerMarketingWorkflowMutationResult,
  CustomerMarketingWorkflowSourceListResult,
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
  CustomerWorkspaceInvitationInput,
  CustomerWorkspaceInvitationResult,
  CustomerWorkspaceInvitationAcceptanceResult,
  CustomerVoiceStudioRepairResult,
} from '../../shared/customer-marketing-types';
import type { CampaignAddChannelInput, CampaignCellDoneInput, CampaignCellUnmarkInput } from '../../shared/customer-marketing-campaign-map';
import { parseCustomerMarketingAssetUploadInput } from './customer-marketing-asset-files';
import {
  parseCustomerProductMarketingContextSaveInput,
} from '../../shared/customer-marketing-product-context';
import type { CustomerMarketingService } from './customer-marketing-service';
import type {
  CustomerMarketingTelegramCanaryCandidateResult,
  CustomerMarketingTelegramCanaryEnableResult,
  CustomerMarketingTelegramCanaryNamedApprovalResult,
  CustomerMarketingTelegramCanaryRollbackResult,
  CustomerMarketingTelegramCanarySendResult,
} from '../../shared/customer-marketing-canary-types';
import {
  parseCustomerMarketingTelegramCanaryCandidateRequest,
} from './customer-marketing-telegram-canary-candidate';
import { parseCustomerMarketingCanaryNamedApprovalRequest } from './customer-marketing-canary-named-approval';
import type {
  CustomerMarketingCredentialListResult,
  CustomerMarketingCredentialRevokeResult,
} from '../../shared/customer-marketing-credential-types';
import { parseCustomerMarketingCredentialRevokeInput } from '../../shared/customer-marketing-credential-types';
import {
  parseCustomerMarketingConnectorProviderInput,
  type CustomerMarketingConnectorHealthResult,
  type CustomerMarketingConnectorOperationListResult,
} from '../../shared/customer-marketing-connector-operation-types';
import {
  parseCustomerMarketingTelegramCanaryEnableRequest,
  parseCustomerMarketingTelegramCanaryRollbackRequest,
  parseCustomerMarketingTelegramCanarySendRequest,
  parseCustomerMarketingTelegramSandboxSetupInput,
  type CustomerMarketingCanaryReadinessResult,
  type CustomerMarketingTelegramSandboxSetupResult,
} from '../../shared/customer-marketing-canary-types';
import {
  parseCustomerMarketingPageSpeedInput,
  type CustomerMarketingPageSpeedResult,
} from '../../shared/customer-marketing-pagespeed';
import {
  parseCustomerMarketingDeepReviewInput,
  type CustomerMarketingDeepReviewResult,
} from '../../shared/customer-marketing-deep-review';
import {
  parseCustomerMarketingLegacyImportConfirmedInput,
  type CustomerMarketingLegacyImportMutationResult,
  type CustomerMarketingLegacyImportSelectionResult,
} from '../../shared/customer-marketing-legacy-import-types';
import {
  parseCustomerMarketingActionGateRequest,
  type CustomerMarketingActionGateResult,
} from '../../shared/customer-marketing-action-gate-types';
import {
  parseMarketingCalendarInput,
  parseMarketingAnalyticsWindow,
  parseMarketingResourceArchiveInput,
  parseMarketingResourceAuditInput,
  parseMarketingResourceCreateInput,
  parseMarketingResourceKind,
  parseMarketingResourceReviewInput,
  parseMarketingResourceUpdateInput,
} from './customer-marketing-workspace-client';
import {
  parseCustomerMarketingWorkflowPrepareRequest,
  parseCustomerMarketingWorkflowReviewRequest,
  parseCustomerMarketingWorkflowTarget,
} from './customer-marketing-workflow-wrappers';

function trusted(event: IpcMainInvokeEvent): void {
  if (!isTrustedMarketingSender(event)) throw new Error('Customer Marketing IPC sender không hợp lệ.');
}

function objectPayload<T>(value: unknown): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Payload customer marketing không hợp lệ.');
  }
  return value as T;
}

function memberRolePayload(value: unknown): CustomerWorkspaceMemberRoleInput {
  const payload = objectPayload<Record<string, unknown>>(value);
  const keys = Object.keys(payload);
  if (
    keys.length !== 2
    || !keys.includes('memberUserId')
    || !keys.includes('role')
    || typeof payload.memberUserId !== 'string'
    || typeof payload.role !== 'string'
  ) {
    throw new Error('Payload cập nhật thành viên không hợp lệ.');
  }
  return {
    memberUserId: payload.memberUserId,
    role: payload.role as CustomerWorkspaceMemberRoleInput['role'],
  };
}

function invitationPayload(value: unknown): CustomerWorkspaceInvitationInput {
  const payload = objectPayload<Record<string, unknown>>(value);
  const keys = Object.keys(payload);
  if (
    keys.length !== 2
    || !keys.includes('email')
    || !keys.includes('role')
    || typeof payload.email !== 'string'
    || typeof payload.role !== 'string'
  ) {
    throw new Error('Payload lời mời không hợp lệ.');
  }
  return {
    email: payload.email,
    role: payload.role as CustomerWorkspaceInvitationInput['role'],
  };
}

function mediaVoicePreviewPayload(value: unknown): CustomerMediaVoicePreviewInput {
  const payload = objectPayload<Record<string, unknown>>(value);
  const keys = Object.keys(payload);
  if (
    keys.length !== 1
    || keys[0] !== 'jobId'
    || typeof payload.jobId !== 'string'
    || payload.jobId.length < 1
    || payload.jobId.length > 120
  ) {
    throw new Error('Payload voice preview không hợp lệ.');
  }
  return { jobId: payload.jobId };
}

function mediaVideoPreviewPayload(value: unknown): CustomerMediaVideoPreviewInput {
  const payload = objectPayload<Record<string, unknown>>(value);
  const keys = Object.keys(payload);
  if (
    keys.length !== 1
    || keys[0] !== 'jobId'
    || typeof payload.jobId !== 'string'
    || payload.jobId.length < 1
    || payload.jobId.length > 120
  ) {
    throw new Error('Payload video preview không hợp lệ.');
  }
  return { jobId: payload.jobId };
}

const SCHEDULED_JOB_ID_PATTERN = /^job-[0-9a-f-]{36}$/;

function scheduledJobPayload(value: unknown): { jobId: string } {
  const payload = objectPayload<Record<string, unknown>>(value);
  const keys = Object.keys(payload);
  if (
    keys.length !== 1
    || keys[0] !== 'jobId'
    || typeof payload.jobId !== 'string'
    || !SCHEDULED_JOB_ID_PATTERN.test(payload.jobId)
  ) {
    throw new Error('Payload lịch chạy không hợp lệ.');
  }
  return { jobId: payload.jobId };
}

const DRAFT_ID_PATTERN = /^draft-[0-9a-f-]{36}$/;

function draftPayload(value: unknown): { draftId: string } {
  const payload = objectPayload<Record<string, unknown>>(value);
  const keys = Object.keys(payload);
  if (
    keys.length !== 1
    || keys[0] !== 'draftId'
    || typeof payload.draftId !== 'string'
    || !DRAFT_ID_PATTERN.test(payload.draftId)
  ) {
    throw new Error('Payload bản nháp không hợp lệ.');
  }
  return { draftId: payload.draftId };
}

export interface CustomerMarketingIpcOptions {
  consumeInvitationStatus?: () => CustomerWorkspaceInvitationAcceptanceResult | null;
}

export function registerCustomerMarketingIpc(
  service: CustomerMarketingService,
  options: CustomerMarketingIpcOptions = {},
): void {
  ipcMain.handle('customerMarketing:getSnapshot', async (
    event,
    payload?: unknown,
  ): Promise<CustomerMarketingSnapshot> => {
    trusted(event);
    if (payload !== undefined) throw new Error('Payload snapshot không được phép.');
    return service.getInitialSnapshot();
  });

  ipcMain.handle('customerMarketing:refreshSnapshot', async (
    event,
    payload?: unknown,
  ): Promise<CustomerMarketingSnapshot> => {
    trusted(event);
    if (payload !== undefined) throw new Error('Payload snapshot không được phép.');
    return service.getSnapshot();
  });

  ipcMain.handle('customerMarketing:measurePageSpeed', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingPageSpeedResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingPageSpeedInput(payload);
    if (!parsed) throw new Error('Payload PageSpeed không hợp lệ.');
    return service.measurePageSpeed(parsed);
  });

  ipcMain.handle('customerMarketing:deepReview', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingDeepReviewResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingDeepReviewInput(payload);
    if (!parsed) throw new Error('Payload Deep Review không hợp lệ.');
    return service.deepReview(parsed);
  });

  ipcMain.handle('customerMarketing:getProductMarketingContext', async (
    event,
    payload?: unknown,
  ): Promise<CustomerProductMarketingContextV1 | null> => {
    trusted(event);
    if (payload !== undefined) {
      throw new Error('Payload Product Marketing Context không được phép.');
    }
    return service.getProductMarketingContext();
  });

  ipcMain.handle('customerMarketing:saveProductMarketingContext', async (
    event,
    payload: unknown,
  ): Promise<CustomerProductMarketingContextMutationResult> => {
    trusted(event);
    const parsed = parseCustomerProductMarketingContextSaveInput(payload);
    if (!parsed) throw new Error('Payload Product Marketing Context không hợp lệ.');
    return service.saveProductMarketingContext(parsed);
  });

  ipcMain.handle('customerMarketing:listIntegrationCredentials', async (
    event,
    payload?: unknown,
  ): Promise<CustomerMarketingCredentialListResult> => {
    trusted(event);
    if (payload !== undefined) throw new Error('Payload credential không được phép.');
    return service.listIntegrationCredentials();
  });

  ipcMain.handle('customerMarketing:revokeIntegrationCredential', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingCredentialRevokeResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingCredentialRevokeInput(payload);
    if (!parsed) throw new Error('Payload thu hồi credential không hợp lệ.');
    return service.revokeIntegrationCredential(parsed);
  });

  ipcMain.handle('customerMarketing:listConnectorOperations', async (
    event,
    payload?: unknown,
  ): Promise<CustomerMarketingConnectorOperationListResult> => {
    trusted(event);
    if (payload !== undefined) throw new Error('Payload connector operation không được phép.');
    return service.listConnectorOperations();
  });

  ipcMain.handle('customerMarketing:checkIntegrationHealth', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingConnectorHealthResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingConnectorProviderInput(payload);
    if (!parsed) throw new Error('Payload connector health không hợp lệ.');
    return service.checkIntegrationHealth(parsed);
  });

  ipcMain.handle('customerMarketing:getCanaryReadiness', async (
    event,
    payload?: unknown,
  ): Promise<CustomerMarketingCanaryReadinessResult> => {
    trusted(event);
    if (payload !== undefined) throw new Error('Payload canary không được phép.');
    return service.getCanaryReadiness();
  });

  ipcMain.handle('customerMarketing:configureTelegramSandbox', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingTelegramSandboxSetupResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingTelegramSandboxSetupInput(payload);
    if (!parsed) throw new Error('Payload Telegram sandbox không hợp lệ.');
    return service.configureTelegramSandbox(parsed);
  });

  ipcMain.handle('customerMarketing:prepareTelegramCanaryCandidate', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingTelegramCanaryCandidateResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingTelegramCanaryCandidateRequest(payload);
    if (!parsed) throw new Error('Payload Telegram canary candidate không hợp lệ.');
    return service.prepareTelegramCanaryCandidate(parsed);
  });

  ipcMain.handle('customerMarketing:approveTelegramCanaryCandidate', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingTelegramCanaryNamedApprovalResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingCanaryNamedApprovalRequest(payload);
    if (!parsed) throw new Error('Payload named approval không hợp lệ.');
    return service.approveTelegramCanaryCandidate(parsed);
  });

  ipcMain.handle('customerMarketing:enableTelegramCanary', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingTelegramCanaryEnableResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingTelegramCanaryEnableRequest(payload);
    if (!parsed) throw new Error('Payload bật Telegram canary không hợp lệ.');
    return service.enableTelegramCanary(parsed);
  });

  ipcMain.handle('customerMarketing:rollbackTelegramCanary', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingTelegramCanaryRollbackResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingTelegramCanaryRollbackRequest(payload);
    if (!parsed) throw new Error('Payload rollback Telegram canary không hợp lệ.');
    return service.rollbackTelegramCanary(parsed);
  });

  ipcMain.handle('customerMarketing:sendTelegramCanary', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingTelegramCanarySendResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingTelegramCanarySendRequest(payload);
    if (!parsed) throw new Error('Payload gửi Telegram canary không hợp lệ.');
    return service.sendTelegramCanary(parsed);
  });

  ipcMain.handle('customerMarketing:listMarketingResources', async (
    event,
    kind: unknown,
  ): Promise<CustomerMarketingResourceListResult> => {
    trusted(event);
    const parsed = parseMarketingResourceKind(kind);
    if (!parsed) throw new Error('Payload loại tài nguyên marketing không hợp lệ.');
    return service.listMarketingResources(parsed);
  });

  ipcMain.handle('customerMarketing:selectLegacyAutoPostManifest', async (
    event,
  ): Promise<CustomerMarketingLegacyImportSelectionResult> => {
    trusted(event);
    const selection = await dialog.showOpenDialog({
      title: 'Chọn bản xuất từ Izzi Auto Post',
      properties: ['openFile'],
      filters: [{ name: 'Auto Post migration', extensions: ['json'] }],
    });
    if (selection.canceled || !selection.filePaths[0]) return { canceled: true };
    const result = await service.previewLegacyAutoPostImport(selection.filePaths[0]);
    return { canceled: false, ...result };
  });

  ipcMain.handle('customerMarketing:importLegacyAutoPostManifest', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingLegacyImportMutationResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingLegacyImportConfirmedInput(payload);
    if (!parsed) throw new Error('Payload nhập Auto Post không hợp lệ.');
    return service.importLegacyAutoPost(parsed);
  });

  ipcMain.handle('customerMarketing:listMarketingCalendar', async (
    event,
    payload?: unknown,
  ): Promise<CustomerMarketingResourceListResult> => {
    trusted(event);
    if (payload === undefined) return service.listMarketingCalendar();
    const parsed = parseMarketingCalendarInput(payload);
    if (!parsed) throw new Error('Payload lịch marketing không hợp lệ.');
    return service.listMarketingCalendar(parsed);
  });

  ipcMain.handle('customerMarketing:getMarketingAnalytics', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingAnalyticsResult> => {
    trusted(event);
    const parsed = parseMarketingAnalyticsWindow(payload);
    if (!parsed) throw new Error('Payload analytics marketing khong hop le.');
    return service.getMarketingAnalytics(parsed);
  });

  ipcMain.handle('customerMarketing:listMarketingResourceAudit', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingResourceAuditResult> => {
    trusted(event);
    const parsed = parseMarketingResourceAuditInput(payload);
    if (!parsed) throw new Error('Payload audit marketing không hợp lệ.');
    return service.listMarketingResourceAudit(parsed);
  });

  ipcMain.handle('customerMarketing:listMarketingWorkflowSources', async (
    event,
    target: unknown,
  ): Promise<CustomerMarketingWorkflowSourceListResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingWorkflowTarget(target);
    if (!parsed) throw new Error('Payload kênh workflow không hợp lệ.');
    return service.listMarketingWorkflowSources(parsed);
  });

  ipcMain.handle('customerMarketing:listMarketingWorkflows', async (
    event,
    target: unknown,
  ): Promise<CustomerMarketingWorkflowListResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingWorkflowTarget(target);
    if (!parsed) throw new Error('Payload kênh workflow không hợp lệ.');
    return service.listMarketingWorkflows(parsed);
  });

  ipcMain.handle('customerMarketing:prepareMarketingWorkflow', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingWorkflowMutationResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingWorkflowPrepareRequest(payload);
    if (!parsed) throw new Error('Payload tạo dry-run không hợp lệ.');
    return service.prepareMarketingWorkflow(parsed);
  });

  ipcMain.handle('customerMarketing:reviewMarketingWorkflow', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingWorkflowMutationResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingWorkflowReviewRequest(payload);
    if (!parsed) throw new Error('Payload duyệt dry-run không hợp lệ.');
    return service.reviewMarketingWorkflow(parsed);
  });

  ipcMain.handle('customerMarketing:checkExternalActionGate', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingActionGateResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingActionGateRequest(payload);
    if (!parsed) throw new Error('Payload external action gate khong hop le.');
    return service.checkExternalActionGate(parsed);
  });

  ipcMain.handle('customerMarketing:createMarketingResource', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingResourceMutationResult> => {
    trusted(event);
    const parsed = parseMarketingResourceCreateInput(payload);
    if (!parsed) throw new Error('Payload tài nguyên marketing không hợp lệ.');
    return service.createMarketingResource(parsed);
  });

  ipcMain.handle('customerMarketing:selectMarketingAssetVideo', async (
    event,
  ): Promise<CustomerMarketingAssetSelectionResult> => {
    trusted(event);
    const selection = await dialog.showOpenDialog({
      title: 'Chọn video để tải riêng tư lên IzziAPI',
      properties: ['openFile'],
      filters: [{ name: 'Video', extensions: ['mp4', 'm4v', 'mov', 'webm'] }],
    });
    if (selection.canceled || !selection.filePaths[0]) return { canceled: true };
    try {
      return await service.selectMarketingAssetVideo(selection.filePaths[0]);
    } catch {
      return { canceled: false, error: 'Không thể kiểm tra video đã chọn.' };
    }
  });

  ipcMain.handle('customerMarketing:uploadMarketingAssetVideo', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingAssetUploadResult> => {
    trusted(event);
    const parsed = parseCustomerMarketingAssetUploadInput(payload);
    if (!parsed) throw new Error('Payload upload video marketing không hợp lệ.');
    return service.uploadMarketingAssetVideo(parsed);
  });

  ipcMain.handle('customerMarketing:updateMarketingResource', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingResourceMutationResult> => {
    trusted(event);
    const parsed = parseMarketingResourceUpdateInput(payload);
    if (!parsed) throw new Error('Payload cập nhật marketing không hợp lệ.');
    return service.updateMarketingResource(parsed);
  });

  ipcMain.handle('customerMarketing:reviewMarketingResource', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingResourceMutationResult> => {
    trusted(event);
    const parsed = parseMarketingResourceReviewInput(payload);
    if (!parsed) throw new Error('Payload review marketing không hợp lệ.');
    return service.reviewMarketingResource(parsed);
  });

  ipcMain.handle('customerMarketing:archiveMarketingResource', async (
    event,
    payload: unknown,
  ): Promise<CustomerMarketingResourceArchiveResult> => {
    trusted(event);
    const parsed = parseMarketingResourceArchiveInput(payload);
    if (!parsed) throw new Error('Payload archive marketing không hợp lệ.');
    return service.archiveMarketingResource(parsed);
  });

  ipcMain.handle('customerMarketing:listWorkspaceMembers', async (event): Promise<CustomerWorkspaceMembersResult> => {
    trusted(event);
    return service.listWorkspaceMembers();
  });

  ipcMain.handle('customerMarketing:updateWorkspaceMemberRole', async (event, payload: unknown): Promise<CustomerWorkspaceMembersResult> => {
    trusted(event);
    return service.updateWorkspaceMemberRole(memberRolePayload(payload));
  });

  ipcMain.handle('customerMarketing:createWorkspaceInvitation', async (event, payload: unknown): Promise<CustomerWorkspaceInvitationResult> => {
    trusted(event);
    return service.createWorkspaceInvitation(invitationPayload(payload));
  });

  ipcMain.handle('customerMarketing:retryWorkspaceInvitationCopy', async (event): Promise<CustomerWorkspaceInvitationResult> => {
    trusted(event);
    return service.retryWorkspaceInvitationCopy();
  });

  ipcMain.handle('customerMarketing:consumeWorkspaceInvitationStatus', async (event): Promise<CustomerWorkspaceInvitationAcceptanceResult | null> => {
    trusted(event);
    return options.consumeInvitationStatus?.() ?? null;
  });

  ipcMain.handle('customerMarketing:saveOnboarding', async (event, payload: unknown): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.saveOnboarding(objectPayload<CustomerOnboardingInput>(payload));
  });

  ipcMain.handle('customerMarketing:createGoal', async (event, payload: unknown): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.createGoal(objectPayload<CustomerGoalInput>(payload));
  });

  ipcMain.handle('customerMarketing:askDirector', async (event, payload: unknown): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.askDirector(objectPayload<CustomerDirectorInput>(payload));
  });

  ipcMain.handle('customerMarketing:markCampaignCell', async (event, payload: unknown): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.markCampaignCell(objectPayload<CampaignCellDoneInput>(payload));
  });

  ipcMain.handle('customerMarketing:unmarkCampaignCell', async (event, payload: unknown): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.unmarkCampaignCell(objectPayload<CampaignCellUnmarkInput>(payload));
  });

  ipcMain.handle('customerMarketing:addCampaignChannel', async (event, payload: unknown): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.addCampaignChannel(objectPayload<CampaignAddChannelInput>(payload));
  });

  ipcMain.handle('customerMarketing:selectMediaProject', async (event): Promise<CustomerMediaProjectSelectionResult> => {
    trusted(event);
    const selection = await dialog.showOpenDialog({
      title: 'Chọn HyperFrames project đáng tin cậy',
      properties: ['openDirectory'],
    });
    if (selection.canceled || !selection.filePaths[0]) return { canceled: true };
    try {
      return { canceled: false, result: await service.importMediaProject(selection.filePaths[0]) };
    } catch {
      return { canceled: false, error: 'Không import được media project.' };
    }
  });

  ipcMain.handle('customerMarketing:repairVoiceStudio', async (
    event,
    payload?: unknown,
  ): Promise<CustomerVoiceStudioRepairResult> => {
    trusted(event);
    if (payload !== undefined) throw new Error('Payload Voice Studio không được phép.');
    return service.repairVoiceStudio();
  });

  ipcMain.handle('customerMarketing:runMediaPreview', async (event, payload: unknown): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.runMediaPreview(objectPayload<CustomerMediaPreviewInput>(payload));
  });
  ipcMain.handle('customerMarketing:createMediaVoicePreview', async (
    event,
    payload: unknown,
  ): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.createMediaVoicePreview(mediaVoicePreviewPayload(payload));
  });
  ipcMain.handle('customerMarketing:createMediaVideoPreview', async (
    event,
    payload: unknown,
  ): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.createMediaVideoPreview(mediaVideoPreviewPayload(payload));
  });
  ipcMain.handle('customerMarketing:openMediaVideoPreview', async (
    event,
    payload: unknown,
  ): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.openMediaVideoPreview(mediaVideoPreviewPayload(payload));
  });
  ipcMain.handle('customerMarketing:reviewApproval', async (event, payload: unknown): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.reviewApproval(objectPayload<CustomerReviewInput>(payload));
  });
  ipcMain.handle('customerMarketing:runScheduledJobNow', async (event, payload: unknown): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.runScheduledJobNow(scheduledJobPayload(payload).jobId);
  });
  ipcMain.handle('customerMarketing:cancelScheduledJob', async (event, payload: unknown): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.cancelScheduledJob(scheduledJobPayload(payload).jobId);
  });
  ipcMain.handle('customerMarketing:approveDraft', async (event, payload: unknown): Promise<CustomerMutationResult> => {
    trusted(event);
    return service.approveDraft(draftPayload(payload).draftId);
  });
  ipcMain.handle('customerMarketing:checkScheduleReadiness', async (event): Promise<CustomerChannelReadiness[]> => {
    trusted(event);
    return service.checkScheduleReadiness();
  });
}
