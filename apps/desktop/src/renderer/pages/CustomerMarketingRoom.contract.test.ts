import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const roomPath = fileURLToPath(new URL('./CustomerMarketingRoom.tsx', import.meta.url));
const roomSource = readFileSync(roomPath, 'utf8');
const preloadPath = fileURLToPath(new URL('../../main/preload.ts', import.meta.url));
const preloadSource = readFileSync(preloadPath, 'utf8');
const rendererTypesPath = fileURLToPath(new URL('../types/global.d.ts', import.meta.url));
const rendererTypesSource = readFileSync(rendererTypesPath, 'utf8');
const mainPath = fileURLToPath(new URL('../../main/index.ts', import.meta.url));
const mainSource = readFileSync(mainPath, 'utf8');
const roomStylesPath = fileURLToPath(new URL('../styles/customer-marketing-room.css', import.meta.url));
const roomStylesSource = readFileSync(roomStylesPath, 'utf8');

describe('Customer Marketing Room Product Context editor contract', () => {
  it('paints the fail-closed initial snapshot before refreshing optional media readiness', () => {
    expect(roomSource).toContain('api.getSnapshot()');
    expect(roomSource).toContain('api.refreshSnapshot()');
    expect(roomSource).toContain('snapshotRequestRef.current');
    expect(preloadSource).toContain("ipcRenderer.invoke('customerMarketing:refreshSnapshot')");
    expect(rendererTypesSource).toContain('refreshSnapshot: () => Promise<CustomerMarketingSnapshot>');
  });

  it('exposes bounded Telegram sandbox setup without renderer enable or execute channels', () => {
    expect(preloadSource).toContain("ipcRenderer.invoke('customerMarketing:configureTelegramSandbox', input)");
    expect(rendererTypesSource).toContain('configureTelegramSandbox: (');
    expect(preloadSource).not.toContain("ipcRenderer.invoke('customerMarketing:enableCanary'");
    expect(preloadSource).not.toContain("ipcRenderer.invoke('customerMarketing:executeCanary'");
  });

  it('exposes Telegram candidate preview without renderer text, chat or execute channels', () => {
    expect(preloadSource).toContain("ipcRenderer.invoke('customerMarketing:prepareTelegramCanaryCandidate', input)");
    expect(rendererTypesSource).toContain('prepareTelegramCanaryCandidate: (');
    expect(preloadSource).not.toContain("ipcRenderer.invoke('customerMarketing:enableCanary'");
    expect(preloadSource).not.toContain("ipcRenderer.invoke('customerMarketing:executeCanary'");
  });

  it('exposes named approval without renderer-owned reviewer', () => {
    expect(preloadSource).toContain("ipcRenderer.invoke('customerMarketing:approveTelegramCanaryCandidate', input)");
    expect(rendererTypesSource).toContain('approveTelegramCanaryCandidate: (');
    expect(preloadSource).not.toContain("ipcRenderer.invoke('customerMarketing:executeCanary'");
  });

  it('exposes bounded enable-only canary control without a generic execute channel', () => {
    expect(preloadSource).toContain("ipcRenderer.invoke('customerMarketing:enableTelegramCanary', input)");
    expect(rendererTypesSource).toContain('enableTelegramCanary: (');
    expect(preloadSource).not.toContain("ipcRenderer.invoke('customerMarketing:executeCanary'");
    expect(preloadSource).not.toContain("ipcRenderer.invoke('customerMarketing:sendTelegram',");
  });

  it('exposes bounded rollback control without renderer-owned reason or generic send channel', () => {
    expect(preloadSource).toContain("ipcRenderer.invoke('customerMarketing:rollbackTelegramCanary', input)");
    expect(rendererTypesSource).toContain('rollbackTelegramCanary: (');
    expect(preloadSource).not.toContain("ipcRenderer.invoke('customerMarketing:executeCanary'");
    expect(preloadSource).not.toContain("ipcRenderer.invoke('customerMarketing:sendTelegram',");
  });

  it('exposes exactly one bounded one-shot Telegram canary send bridge', () => {
    expect(preloadSource).toContain("ipcRenderer.invoke('customerMarketing:sendTelegramCanary', input)");
    expect(rendererTypesSource).toContain('sendTelegramCanary: (');
    expect(preloadSource.match(/customerMarketing:sendTelegramCanary/g)).toHaveLength(1);
    expect(preloadSource).not.toContain("ipcRenderer.invoke('customerMarketing:executeCanary'");
    expect(preloadSource).not.toContain("ipcRenderer.invoke('customerMarketing:sendTelegram',");
  });

  it('keeps BrandView mounted while another workspace view is active', () => {
    expect(roomSource).toMatch(
      /<div\s+hidden=\{activeView !== 'brand'\}\s+aria-hidden=\{activeView !== 'brand'\}\s*>[\s\S]*?<BrandView[\s\S]*?<\/div>/,
    );
    expect(roomSource).not.toContain("{activeView === 'brand' && (\n            <BrandView");
  });

  it('labels the monthly quota as credits instead of a number of months', () => {
    expect(roomSource).toContain("monthlyQuota.toLocaleString('vi-VN')} credit/tháng");
    expect(roomSource).not.toContain("monthlyQuota.toLocaleString('vi-VN')} tháng");
  });

  it('renders director replies and approval summaries without raw markdown markers', () => {
    expect(roomSource).toContain('<DirectorReplyText className="cmr-director-result__body" reply={latestWithReply.directorReply} />');
    expect(roomSource).toContain('<DirectorReplyText className="cmr-approval-card__summary" reply={approval.summary} />');
    expect(roomSource).not.toContain('{latestWithReply.directorReply}</div>');
    expect(roomSource).not.toContain('<p>{approval.summary}</p>');
  });

  it('keeps the director blocker on the latest plan card instead of only a transient banner', () => {
    expect(roomSource).toContain(
      "{latestWithReply.status === 'blocked' && latestWithReply.blockedReason && <div className=\"cmr-alert cmr-alert--error\" role=\"alert\">{latestWithReply.blockedReason}</div>}",
    );
  });

  it('shows an operator-readable Marketing bridge diagnosis', () => {
    expect(roomSource).toContain("tunnel_unavailable: 'Tunnel staging mất kết nối'");
    expect(roomSource).toContain("auth_required: 'Cần đăng nhập môi trường Marketing'");
    expect(roomSource).toContain("route_missing: 'Backend chưa có Marketing Workspace'");
    expect(roomSource).toContain('snapshot.workspace.bridgeHealth');
    expect(roomSource).toContain('<WorkspaceBridgeStatus snapshot={snapshot} />');
    expect(roomSource).toContain('<OnboardingRoom snapshot={snapshot}');
    expect(roomSource).toContain("disabled: 'Marketing Workspace chưa bật'");
    expect(roomSource).not.toContain('Cầu nối Marketing chưa bật');
    expect(roomSource).not.toContain('Bật Auto Post');
  });

  it('shows the main-process context signer before save and keeps reviewer authority outside the form', () => {
    expect(roomSource).toContain('Revision mới sẽ được ký bằng tài khoản');
    expect(roomSource).toContain('contextAuthority.reviewerName');
    expect(roomSource).toContain('https://izziapi.com/dashboard/settings');
    expect(roomSource).toContain('|| !contextAuthority.canSave');
    expect(roomSource).toContain('authorityToken: contextAuthority.authorityToken');
    expect(roomSource).toContain("contextAuthority.status === 'confirmed'");
    expect(roomSource).toContain('key={snapshot.productMarketingContextAuthority.scopeToken}');
    expect(roomSource).toContain('aria-describedby="cmr-context-signer"');
    expect(roomSource).not.toContain('reviewer: contextAuthority.reviewerName');
  });

  it('keeps the renderer strict-typecheck path free of stale capability wiring', () => {
    expect(roomSource).not.toContain('customer-marketing-voice-preview');
    expect(roomSource).toContain('onOpen={openCapabilityView}');
    expect(roomSource).not.toContain("openCapabilityView(action, 'apps')");
  });

  it('repairs Voice Studio only through the zero-payload Customer Marketing API', () => {
    expect(roomSource).toContain('api.repairVoiceStudio()');
    expect(roomSource).toContain('Khởi động Voice Studio');
    expect(roomSource).not.toContain("extensionRuntime.start('ext-voice-studio')");
    expect(roomSource).not.toContain("repairVoiceStudio('ext-voice-studio')");
  });

  it('creates voice previews through the renderer-safe job-id-only bridge', () => {
    expect(roomSource).toContain('api.createMediaVoicePreview({ jobId })');
    expect(roomSource).toContain('Tạo voice preview');
    expect(roomSource).toContain('Tạo lại voice preview');
    expect(roomSource).toContain('job.voicePreview.provider');
    expect(roomSource).toContain('job.voicePreview.voiceId');
    expect(roomSource).toContain('job.voicePreview.clipCount');
    expect(roomSource).toContain('job.voicePreview.totalBytes');
    expect(roomSource).toContain('job.voicePreview.commercialUseAllowed');
    expect(roomSource).not.toMatch(/createMediaVoicePreview\(\{[^}]*\b(text|voice|path|workspaceId)\b/);
    expect(roomSource).toContain('voicePreviewBlockedMessage');
    expect(roomSource).toContain('aria-describedby={voicePreviewBlockedMessage ? voicePreviewDescriptionId : undefined}');
    expect(roomSource).toContain('Biên nhận voice preview');
    expect(roomSource).toContain('} đoạn · {formatBytes(job.voicePreview.totalBytes)}');
    expect(roomSource).not.toContain('} clip · {formatBytes(job.voicePreview.totalBytes)}');
    expect(roomStylesSource).toMatch(/\.cmr-media-receipt > div \{[\s\S]*?min-width: 0;/);
    expect(roomStylesSource).toMatch(/\.cmr-media-receipt strong,[\s\S]*?overflow-wrap: anywhere;/);

    expect(preloadSource).toContain('CustomerMediaVoicePreviewInput');
    expect(preloadSource).toContain("ipcRenderer.invoke('customerMarketing:createMediaVoicePreview', input)");
    expect(rendererTypesSource).toContain('createMediaVoicePreview: (input: CustomerMediaVoicePreviewInput)');
    expect(mainSource).toContain('createCustomerVoiceStudioSynthesizer');
    expect(mainSource).toContain("extensionLoader.executeCommand(VOICE_STUDIO_EXTENSION_ID, 'voice-studio.tts', input)");
    expect(mainSource).toContain("extension.id === VOICE_STUDIO_EXTENSION_ID && extension.name === 'voice-studio'");
    expect(mainSource).not.toContain("extension.id === 'ext-voice-studio' || extension.name === 'voice-studio'");
  });

  it('creates local video previews through the renderer-safe job-id-only bridge', () => {
    expect(roomSource).toContain('api.createMediaVideoPreview({ jobId })');
    expect(roomSource).toContain('api.openMediaVideoPreview({ jobId })');
    expect(roomSource).toContain('Tạo local video preview');
    expect(roomSource).toContain('Tạo lại local video');
    expect(roomSource).toContain('Mở video');
    expect(roomSource).toContain('job.videoPreview.width');
    expect(roomSource).toContain('job.videoPreview.height');
    expect(roomSource).toContain('job.videoPreview.fps');
    expect(roomSource).toContain('job.videoPreview.durationSeconds');
    expect(roomSource).toContain('job.videoPreview.voiceId');
    expect(roomSource).toContain('job.videoPreview.audioSampleRate');
    expect(roomSource).toContain('job.videoPreview.audioChannels');
    expect(roomSource).toContain('job.videoPreview.fileName');
    expect(roomSource).toContain('job.videoPreview.runId?.slice(-8)');
    expect(roomSource).toContain('job.videoPreview.totalBytes');
    expect(roomSource).toContain('job.videoPreview.commercialUseAllowed');
    expect(roomSource).not.toMatch(/createMediaVideoPreview\(\{[^}]*\b(path|output|workspaceId|runtimeProjectId)\b/);
    expect(roomSource).not.toMatch(/openMediaVideoPreview\(\{[^}]*\b(path|output|workspaceId|runtimeProjectId)\b/);
    expect(roomSource).toContain('videoPreviewBlockedMessage');
    expect(roomSource).toContain('aria-describedby={videoPreviewBlockedMessage ? videoPreviewDescriptionId : undefined}');
    expect(roomSource).toContain('Biên nhận local video preview');
    expect(roomSource).toContain('role="note" tabIndex={0}');
    expect(roomSource).toContain("snapshot.media.jobs.some((job) => Boolean(job.videoPreview))");
    expect(roomStylesSource).toMatch(/\.cmr-media-gate-strip \{[\s\S]*?grid-template-columns: repeat\(4,/);
    expect(roomStylesSource).toContain('.cmr-permission-note:focus-visible');

    expect(preloadSource).toContain('CustomerMediaVideoPreviewInput');
    expect(preloadSource).toContain("ipcRenderer.invoke('customerMarketing:createMediaVideoPreview', input)");
    expect(preloadSource).toContain("ipcRenderer.invoke('customerMarketing:openMediaVideoPreview', input)");
    expect(rendererTypesSource).toContain('createMediaVideoPreview: (input: CustomerMediaVideoPreviewInput)');
    expect(rendererTypesSource).toContain('openMediaVideoPreview: (input: CustomerMediaVideoPreviewInput)');
    expect(mainSource).toContain('openLocalFile: (candidate) => shell.openPath(candidate)');
  });

  it('shows the local schedule and drafts and refreshes when the scheduler changes them', () => {
    expect(roomSource).toContain('function ScheduledWorkPanel');
    expect(roomSource).toContain('api.runScheduledJobNow({ jobId })');
    expect(roomSource).toContain('api.onChanged(');
    expect(roomSource).toContain('Hệ thống không tự đăng bài');
    expect(preloadSource).toContain("ipcRenderer.invoke('customerMarketing:runScheduledJobNow', input)");
    expect(preloadSource).toContain("ipcRenderer.on('customerMarketing:changed', handler)");
    expect(rendererTypesSource).toContain('runScheduledJobNow: (input: { jobId: string }) => Promise<CustomerMutationResult>;');
    expect(rendererTypesSource).toContain('onChanged: (listener: () => void) => () => void;');
    expect(mainSource).toContain("webContents.send('customerMarketing:changed')");
  });

  it('checks channel connections for scheduled work and sends a blocked job to the channel login', () => {
    expect(roomSource).toContain('function ScheduleReadinessNotice');
    expect(roomSource).toContain('api.checkScheduleReadiness()');
    expect(roomSource).toContain("blocked_connection: { label: 'Cần đăng nhập', tone: 'negative' }");
    expect(roomSource).toContain("job.status === 'blocked_connection' && (");
    expect(roomSource).toContain("onOpenChannels={() => setV2Tab('channels')}");
    expect(roomSource).toContain("onOpenChannels={() => selectView('channels')}");
    expect(preloadSource).toContain("ipcRenderer.invoke('customerMarketing:checkScheduleReadiness')");
    expect(rendererTypesSource).toContain('checkScheduleReadiness: () => Promise<CustomerChannelReadiness[]>;');
    expect(mainSource).toContain('customerMarketingService.setChannelReadinessCheck(createScheduledChannelReadinessCheck({');
  });

  it('surfaces imported SKILL.md knowledge as read-only metadata only', () => {
    expect(roomSource).toContain('SKILL.md · chỉ đọc');
    expect(roomSource).toContain("catalogStatus === 'synced'");
    expect(roomSource).toContain("capability.knowledge?.mode === 'read_only'");
    expect(roomSource).toContain('Nguồn ngoài chỉ đọc; không phải công cụ và không tự chạy.');
    expect(roomSource).toContain('knowledgeDescriptionId');
    expect(roomSource).toContain('{capability.knowledge.license} · {capability.knowledge.version} · chỉ đọc');
    expect(roomSource).not.toContain('<dd>MIT · {capability.knowledge.version}');
    expect(roomSource).not.toContain('title="Nguồn kiến thức chỉ đọc');
    expect(roomSource).not.toContain('knowledgeSkill.execute');
  });
});

describe('Customer Marketing Room narrow inspector', () => {
  it('drops the status pill below card titles instead of splitting words in the 260px inspector', () => {
    expect(roomStylesSource).toMatch(/\.v2-agent-marketing__inspector \.cmr-approval-card__top \{[^}]*flex-wrap: wrap;/);
    expect(roomStylesSource).toMatch(
      /\.v2-agent-marketing__inspector \.cmr-panel,\s*\.v2-agent-marketing__inspector \.cmr-approval-card h3 \{[^}]*overflow-wrap: break-word;/,
    );
  });
});
