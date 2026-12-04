import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ADS_SCHEDULE_TEMPLATE_PREVIEWS,
  diagnoseAdsSnapshot,
  filterAdsSkillSummariesForChannel,
  getAdsChannelProfileMeta,
  getAdsOneClickPromptsForChannel,
  resolveEffectiveAdsPlatform,
  type AdsCampaignMutationProposal,
  type AdsDraftActionCard,
  type AdsOptimizationAnalysisResult,
  type AdsOptimizerSkillSummary,
  type AdsWorkspaceOptimizerConfig,
} from '../../shared/marketing-ads-optimizer';
import {
  isGoogleAdsMutationLocked,
  isYouTubeVideoCampaign,
  type AdsOverviewPayload,
  type AdsProvider,
  type GoogleAdsSubView,
} from '../../shared/marketing-ads-types';
import { CloseIcon, SparkIcon, StatusIcon } from '../components/AppIcons';

export interface AdsOptimizerDrawerProps {
  open: boolean;
  suppressEscape?: boolean;
  platform?: AdsProvider | 'all';
  googleSubView?: GoogleAdsSubView;
  canAnalyze: boolean;
  canManage?: boolean;
  canMutateByProvider?: Partial<Record<AdsProvider, boolean>>;
  overview: AdsOverviewPayload | null;
  selectedCampaignIds: string[];
  config: AdsWorkspaceOptimizerConfig;
  skills: AdsOptimizerSkillSummary[];
  analyzing: boolean;
  analysisResult: AdsOptimizationAnalysisResult | null;
  analysisError: string | null;
  savingLessonId: string | null;
  savedLessonIds: ReadonlySet<string>;
  onClose: () => void;
  onRunPrompt: (prompt: string) => Promise<void>;
  onSaveLesson: (card: AdsDraftActionCard) => Promise<void>;
  onExecuteProposal?: (proposal: AdsCampaignMutationProposal) => void;
  onReconnectProvider?: (provider: AdsProvider) => void;
  onOpenKpiConfig: () => void;
}

function stateBadgeMeta(state: 'pass' | 'fail' | 'unknown' | 'not_applicable'): {
  label: string;
  tone: 'good' | 'warn' | 'danger' | 'neutral';
} {
  if (state === 'pass') return { label: 'Đạt', tone: 'good' };
  if (state === 'fail') return { label: 'Chưa đạt', tone: 'danger' };
  if (state === 'unknown') return { label: 'Thiếu dữ liệu', tone: 'warn' };
  return { label: 'Không áp dụng', tone: 'neutral' };
}

function priorityMeta(priority: AdsDraftActionCard['priority']): {
  label: string;
  tone: 'danger' | 'warn' | 'neutral';
} {
  if (priority === 'critical') return { label: 'Ưu tiên 1 - Khẩn', tone: 'danger' };
  if (priority === 'high') return { label: 'Ưu tiên 2 - Cao', tone: 'warn' };
  return { label: 'Ưu tiên 3 - Nên làm', tone: 'neutral' };
}

function learningRiskLabel(risk: AdsDraftActionCard['learningPhaseRisk']): string {
  if (risk === 'none') return 'Không ảnh hưởng Learning Phase';
  if (risk === 'low') return 'Rủi ro Learning Phase thấp';
  if (risk === 'medium') return 'Rủi ro Learning Phase trung bình';
  return 'Cảnh báo có thể reset Learning Phase';
}

export function AdsOptimizerDrawer({
  open,
  suppressEscape = false,
  platform,
  googleSubView = 'all',
  canAnalyze,
  canManage = false,
  canMutateByProvider = {},
  overview,
  selectedCampaignIds,
  config,
  skills,
  analyzing,
  analysisResult,
  analysisError,
  savingLessonId,
  savedLessonIds,
  onClose,
  onRunPrompt,
  onSaveLesson,
  onExecuteProposal,
  onReconnectProvider,
  onOpenKpiConfig,
}: AdsOptimizerDrawerProps) {
  const [promptText, setPromptText] = useState<string>('');
  const [showSchedules, setShowSchedules] = useState<boolean>(false);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (open) {
      window.setTimeout(() => closeBtnRef.current?.focus(), 0);
    }
  }, [open]);

  useEffect(() => {
    if (!open || suppressEscape) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open, suppressEscape]);

  // Immediate deterministic diagnosis so the customer sees zero-latency 5-layer evidence even before sending a prompt.
  const instantDiagnosis = useMemo(() => {
    if (!overview) return null;
    return diagnoseAdsSnapshot(overview, selectedCampaignIds, config);
  }, [config, overview, selectedCampaignIds]);

  if (!open) return null;

  const activeSummary = analysisResult?.accountSummary ?? instantDiagnosis?.accountSummary ?? null;
  const activeFindings = analysisResult?.findings ?? instantDiagnosis?.findings ?? [];
  const activeDrafts = analysisResult?.draftActions ?? instantDiagnosis?.draftActions ?? [];
  const activeScopeLabel = analysisResult?.scopeLabel ?? instantDiagnosis?.scopeLabel ?? 'Chưa có dữ liệu chiến dịch';

  // Derive active channel & Google sub-view via shared resolver (closes F6).
  const selectedCampaigns = overview && selectedCampaignIds.length > 0
    ? overview.campaigns.filter((c) => selectedCampaignIds.includes(c.id))
    : [];
  const effectivePlatform = resolveEffectiveAdsPlatform(platform ?? overview?.platform, selectedCampaigns);
  const effectiveGoogleSubView: GoogleAdsSubView =
    effectivePlatform === 'youtube_ads'
      ? (selectedCampaigns.length > 0
          ? (selectedCampaigns.every(isYouTubeVideoCampaign) ? 'youtube_video' : 'search_pmax')
          : googleSubView)
      : 'all';

  const hasRunAi = Boolean(analysisResult?.skillsUsed && analysisResult.skillsUsed.length > 0);
  const activeSkills = hasRunAi
    ? analysisResult!.skillsUsed
    : filterAdsSkillSummariesForChannel(skills, effectivePlatform, overview?.connectedProviders);
  const channelProfile = getAdsChannelProfileMeta(effectivePlatform, config, effectiveGoogleSubView);
  const channelPrompts = getAdsOneClickPromptsForChannel(effectivePlatform, effectiveGoogleSubView);
  const isGoogleWriteLocked = isGoogleAdsMutationLocked(effectivePlatform);
  const schedules = analysisResult?.scheduleTemplates ?? [...ADS_SCHEDULE_TEMPLATE_PREVIEWS];

  const handlePromptSubmit = async (raw: string) => {
    const cleaned = raw.trim();
    if (!cleaned || !canAnalyze || analyzing || !overview) return;
    setPromptText(cleaned);
    await onRunPrompt(cleaned);
  };

  return (
    <div
      className="v2-ads__drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="v2-ads-drawer-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="v2-ads__drawer">
        <header className="v2-ads__drawer-head">
          <div className="v2-ads__drawer-title-wrap">
            <div className="v2-ads__title-row">
              <h3 id="v2-ads-drawer-title">
                <SparkIcon className="v2-ads__btn-icon" /> {channelProfile.drawerTitle}
              </h3>
              <span className="v2-ads__meta-chip">
                {isGoogleWriteLocked
                  ? 'Chỉ đọc · Khóa ghi an toàn (Pha 0)'
                  : canManage
                    ? 'AI đề xuất · Duyệt 1 chạm (+30%)'
                    : 'Chỉ xem'}
              </span>
            </div>
            <p className="v2-ads__subtitle">{activeScopeLabel}</p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="v2-button v2-button--ghost v2-ads__modal-close"
            aria-label="Đóng bảng tối ưu AI"
            onClick={onClose}
          >
            <CloseIcon className="v2-ads__btn-icon" />
            Đóng
          </button>
        </header>

        <div className="v2-ads__drawer-body">
          {/* Verified SHA-256 Skills Strip (strictly scoped to active channel) */}
          <section className="v2-ads__drawer-section" aria-label="Skill tối ưu đã xác thực">
            <div className="v2-ads__drawer-section-head">
              <span className="v2-ads__kpi-label">
                {hasRunAi
                  ? 'Skill đã nạp cho phân tích này (SHA-256 verified)'
                  : effectivePlatform === 'all'
                    ? 'Bộ skill đa kênh sẵn có (tự chọn đúng kênh khi chạy AI)'
                    : 'Skill sẵn sàng cho kênh (SHA-256 verified)'}
              </span>
              <button type="button" className="v2-ads__link-btn" onClick={onOpenKpiConfig}>
                Chỉnh KPI &amp; Giá vốn
              </button>
            </div>
            <div className="v2-ads__skill-chips">
              {activeSkills.length === 0 ? (
                <span className="v2-ads__pill">Đang chạy engine tất định nội bộ</span>
              ) : (
                activeSkills.map((sk) => (
                  <span
                    key={sk.id}
                    className="v2-ads__pill v2-ads__pill--good"
                    title={`${sk.description} (v${sk.version}, ${sk.license}, sha256:${sk.sha256Short})`}
                  >
                    {sk.id} v{sk.version}
                  </span>
                ))
              )}
            </div>
          </section>

          {/* Auto-injected context & 4-state Evidence Coverage */}
          {activeSummary && (
            <section className="v2-ads__drawer-section v2-ads__coverage-box" aria-label="Độ phủ dữ liệu và bối cảnh">
              <div className="v2-ads__drawer-section-head">
                <strong>Độ phủ dữ liệu đối soát: {activeSummary.dataCoveragePct}%</strong>
                <span className="v2-ads__sync-meta">
                  Hồ sơ: {channelProfile.label}
                </span>
              </div>
              <div className="v2-ads__coverage-bar" aria-hidden="true">
                <div className="v2-ads__coverage-fill" style={{ width: `${activeSummary.dataCoveragePct}%` }} />
              </div>
              <div className="v2-ads__coverage-meta">
                <span>Chưa đạt: <strong>{activeSummary.counts.not_met}</strong></span>
                <span>Đạt: <strong>{activeSummary.counts.met}</strong></span>
                <span>Tốt: <strong>{activeSummary.counts.good}</strong></span>
                <span>Thiếu mẫu: <strong>{activeSummary.counts.insufficient_data}</strong></span>
                <span>
                  Hòa vốn ROAS: <strong>{activeSummary.economics.breakEvenRoas !== null ? `${activeSummary.economics.breakEvenRoas}x` : '-'}</strong>
                </span>
              </div>
            </section>
          )}

          {/* 1-Prompt Command Area */}
          <section className="v2-ads__drawer-section" aria-label="1-Prompt tối ưu chiến dịch">
            <span className="v2-ads__kpi-label">1-Prompt Tối ưu tức thì (tự động nạp số liệu &amp; KPI)</span>
            <div className="v2-ads__prompt-chips">
              {channelPrompts.map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  className="v2-ads__filter-chip v2-ads__prompt-chip"
                  disabled={!canAnalyze || analyzing || !overview}
                  onClick={() => { void handlePromptSubmit(chip.prompt); }}
                >
                  {chip.label}
                </button>
              ))}
            </div>
            <form
              className="v2-ads__prompt-form"
              onSubmit={(e) => {
                e.preventDefault();
                void handlePromptSubmit(promptText);
              }}
            >
              <textarea
                className="v2-ads__prompt-input"
                rows={2}
                maxLength={1000}
                disabled={!canAnalyze || analyzing || !overview}
                placeholder={canAnalyze
                  ? channelProfile.inputPlaceholder
                  : 'Vai trò Chỉ xem không chạy phân tích AI.'}
                value={promptText}
                onChange={(e) => setPromptText(e.currentTarget.value)}
              />
              <div className="v2-ads__prompt-actions">
                <span className="v2-ads__sync-meta">Không nhập SĐT hay token vào prompt.</span>
                <button
                  type="submit"
                  className="v2-button v2-button--primary v2-ads__btn"
                  disabled={!canAnalyze || analyzing || !overview || promptText.trim().length < 2}
                >
                  <SparkIcon className="v2-ads__btn-icon" />
                  {analyzing ? 'Đang phân tích...' : 'Phân tích AI'}
                </button>
              </div>
            </form>

            {analysisError && (
              <div className="cmr-alert cmr-alert--error" role="alert">{analysisError}</div>
            )}
          </section>

          {/* AI Narrative Synthesis */}
          {analysisResult && (
            <section className="v2-ads__drawer-section v2-ads__ai-card" aria-label="Tổng hợp từ Agent Tối ưu">
              <div className="v2-ads__drawer-section-head">
                <strong>
                  <StatusIcon className="v2-ads__btn-icon" /> Phân tích chuyên sâu từ Agent
                </strong>
                {analysisResult.fallbackUsed && (
                  <span className="v2-ads__pill v2-ads__pill--warn">Chế độ tất định</span>
                )}
              </div>
              {analysisResult.aiSynthesis ? (
                <div className="v2-ads__ai-text">{analysisResult.aiSynthesis}</div>
              ) : (
                <p className="v2-ads__subtitle">
                  {analysisResult.fallbackReason ?? 'Đang hiển thị kết quả chẩn đoán tất định 5 tầng bên dưới.'}
                </p>
              )}
            </section>
          )}

          {/* Action Proposal Cards (AI drafts + 1-click Human-Approved Execution) */}
          <section className="v2-ads__drawer-section" aria-label="Thẻ đề xuất hành động AI">
            <div className="v2-ads__drawer-section-head">
              <span className="v2-ads__kpi-label">Đề xuất hành động AI ({activeDrafts.length})</span>
              <span className="v2-ads__sync-meta">Chỉ sửa thật sau khi bạn xác nhận</span>
            </div>
            {activeDrafts.length === 0 ? (
              <div className="v2-ads__empty-inline">
                Chưa có hành động khẩn nào được kích hoạt trên nhóm chiến dịch đang chọn.
              </div>
            ) : (
              <div className="v2-ads__cards-stack">
                {activeDrafts.map((card) => {
                  const pMeta = priorityMeta(card.priority);
                  const isSaved = savedLessonIds.has(card.id);
                  const proposal = card.executableAction ?? null;
                  const needsWriteScope = Boolean(
                    proposal && canMutateByProvider[proposal.provider] !== true,
                  );
                  const shortProviderLabel =
                    proposal?.provider === 'facebook_ads'
                      ? 'Meta'
                      : proposal?.provider === 'youtube_ads'
                        ? 'Google'
                        : 'TikTok';
                  return (
                    <article key={card.id} className="v2-ads__action-card">
                      <div className="v2-ads__action-card-head">
                        <span className={`v2-ads__pill v2-ads__pill--${pMeta.tone}`}>{pMeta.label}</span>
                        <span className="v2-ads__pill">
                          {proposal ? 'Sẵn sàng duyệt 1 chạm' : 'Bản nháp (--draft)'}
                        </span>
                      </div>
                      <h4 className="v2-ads__action-title">{card.title}</h4>
                      <p className="v2-ads__action-line"><strong>Quan sát:</strong> {card.observation}</p>
                      <p className="v2-ads__action-line"><strong>Nguyên nhân:</strong> {card.diagnosis}</p>
                      <p className="v2-ads__action-line"><strong>Đề xuất:</strong> {card.proposedChange}</p>
                      <p className="v2-ads__action-line"><strong>Tác động dự kiến:</strong> {card.expectedImpact}</p>
                      <div className="v2-ads__action-card-foot">
                        <small>{learningRiskLabel(card.learningPhaseRisk)} · Hoàn tác: {card.rollbackNote}</small>
                        <div className="v2-ads__row-actions">
                          {proposal && canManage && onExecuteProposal && !isGoogleAdsMutationLocked(proposal.provider) && (
                            needsWriteScope && onReconnectProvider ? (
                              <button
                                type="button"
                                className="v2-button v2-button--primary v2-ads__reset-btn"
                                onClick={() => onReconnectProvider(proposal.provider)}
                              >
                                Cấp quyền sửa ({shortProviderLabel})
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="v2-button v2-button--primary v2-ads__reset-btn"
                                onClick={() => onExecuteProposal(proposal)}
                              >
                                <SparkIcon className="v2-ads__btn-icon" />
                                Duyệt &amp; Áp dụng
                              </button>
                            )
                          )}
                          {canAnalyze && (
                            <button
                              type="button"
                              className="v2-button v2-button--ghost v2-ads__reset-btn"
                              disabled={savingLessonId === card.id || isSaved}
                              onClick={() => { void onSaveLesson(card); }}
                            >
                              {isSaved ? 'Đã lưu Hộp duyệt' : savingLessonId === card.id ? 'Đang lưu...' : 'Lưu bài học'}
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* 5-Layer Root-Cause Findings */}
          <section className="v2-ads__drawer-section" aria-label="Chẩn đoán 5 tầng nguyên nhân gốc">
            <span className="v2-ads__kpi-label">Cây chẩn đoán 5 tầng ({activeFindings.length})</span>
            <div className="v2-ads__cards-stack">
              {activeFindings.map((finding, idx) => {
                const badge = stateBadgeMeta(finding.state);
                return (
                  <article key={`${finding.layer}-${idx}`} className="v2-ads__finding-card">
                    <div className="v2-ads__action-card-head">
                      <small>{finding.layerLabel}</small>
                      <span className={`v2-ads__pill ${badge.tone !== 'neutral' ? `v2-ads__pill--${badge.tone}` : ''}`}>
                        {badge.label}
                      </span>
                    </div>
                    <strong className="v2-ads__finding-title">{finding.title}</strong>
                    <p className="v2-ads__action-line"><strong>Thấy gì:</strong> {finding.observation}</p>
                    <p className="v2-ads__action-line"><strong>Nghĩa là gì:</strong> {finding.diagnosis}</p>
                    <p className="v2-ads__action-line"><strong>Làm gì tiếp:</strong> {finding.recommendation}</p>
                  </article>
                );
              })}
            </div>
          </section>

          {/* Schedule Templates Preview */}
          <section className="v2-ads__drawer-section" aria-label="Mẫu lịch giám sát định kỳ">
            <button
              type="button"
              className="v2-ads__collapse-toggle"
              aria-expanded={showSchedules}
              onClick={() => setShowSchedules((v) => !v)}
            >
              {showSchedules ? 'Ẩn 3 mẫu lịch giám sát tự động (Pha 3)' : 'Xem 3 mẫu lịch giám sát tự động (Pha 3)'}
            </button>
            {showSchedules && (
              <div className="v2-ads__cards-stack">
                {schedules.map((tpl) => (
                  <article key={tpl.id} className="v2-ads__finding-card">
                    <div className="v2-ads__action-card-head">
                      <strong>{tpl.name}</strong>
                      <span className="v2-ads__pill">{tpl.cadenceLabel}</span>
                    </div>
                    <p className="v2-ads__action-line">{tpl.description}</p>
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>
      </aside>
    </div>
  );
}
