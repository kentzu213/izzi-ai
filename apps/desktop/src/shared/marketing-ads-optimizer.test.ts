import { describe, expect, it } from 'vitest';
import {
  isGoogleAdsMutationLocked,
  isValidAdsCampaignId,
  maxAllowedAdsDailyBudget,
  normalizeLegacyAdsProvider,
  quantizeAdsBudgetAmount,
  resolveGoogleChannelType,
  type AdsOverviewPayload,
} from './marketing-ads-types';
import {
  buildAdsOptimizerLlmPrompt,
  computeAdsUnitEconomics,
  computeDueAdsScheduleSlot,
  computePhoneCirSummary,
  diagnoseAdsSnapshot,
  evaluateAccountKpiSummary,
  evaluateCampaignKpi,
  filterAdsSkillSummariesForChannel,
  formatNextAdsScheduleRun,
  getAdsOneClickPromptsForChannel,
  getDefaultAdsOptimizerConfig,
  getDefaultAdsWatchScheduleRules,
  isPancakeReturnRateMature,
  resolveEffectiveAdsPlatform,
  resolveEffectiveCostPerPhoneCap,
  resolveManualOrdersDatePreset,
  validateAdsOptimizerConfig,
  validatePancakePosSnapshot,
} from './marketing-ads-optimizer';

function buildRealisticOverview(): AdsOverviewPayload {
  return {
    workspaceId: '11111111-1111-4111-8111-111111111111',
    datePreset: 'last_7d',
    platform: 'facebook_ads',
    accountId: null,
    pageId: null,
    reportingCurrency: 'VND',
    fxRates: { USD: 25450 },
    hasMixedCurrencies: true,
    syncedAt: '2026-12-01T09:15:00.000Z',
    cached: true,
    connectedProviders: ['facebook_ads'],
    blended: {
      spend: 6_419_231,
      impressions: 44_589,
      clicks: 1_012,
      reach: 26_000,
      ctr: 2.27,
      cpc: 6_342,
      cpm: 143_964,
      messagingConversations: 139,
      costPerMessagingConversation: 46_182,
      crmPhoneLeads: 121,
      costPerPhoneLead: 53_051,
      phoneCaptureRate: 87.1,
      attributedCrmPhoneLeads: 31,
      unattributedCrmPhoneLeads: 90,
      attributedCostPerPhoneLead: 207_072,
      attributedPhoneCaptureRate: 22.3,
      crmDeposits: 0,
      costPerDeposit: null,
    },
    channels: [],
    accounts: [],
    pages: [
      {
        pageId: '100001',
        pageName: 'Đông Thờ Hồng Hưng',
        spend: 4_534_012,
        impressions: 24_000,
        clicks: 520,
        messagingConversations: 79,
        costPerMessagingConversation: 57_392,
        crmPhoneLeads: 14,
        costPerPhoneLead: 323_858,
        phoneCaptureRate: 17.7,
        crmDeposits: 0,
        costPerDeposit: null,
        campaignsCount: 16,
      },
      {
        pageId: '100002',
        pageName: 'Xưởng Tranh Đồng Đại Long Nam Định',
        spend: 1_545_853,
        originalSpendByCurrency: { USD: 60.74 },
        impressions: 15_000,
        clicks: 276,
        messagingConversations: 58,
        costPerMessagingConversation: 26_652,
        crmPhoneLeads: 17,
        costPerPhoneLead: 90_931,
        phoneCaptureRate: 29.3,
        crmDeposits: 0,
        costPerDeposit: null,
        campaignsCount: 22,
      },
      {
        pageId: '229830',
        pageName: null,
        spend: 339_386,
        impressions: 5_589,
        clicks: 249,
        messagingConversations: 2,
        costPerMessagingConversation: 169_693,
        crmPhoneLeads: 0,
        costPerPhoneLead: null,
        phoneCaptureRate: 0,
        crmDeposits: 0,
        costPerDeposit: null,
        campaignsCount: 3,
      },
    ],
    campaigns: [
      {
        id: '10000001',
        adAccountId: 'act_1',
        adAccountName: 'SLINE 3',
        provider: 'facebook_ads',
        name: 'TN HH - CN Khung Đồng T11',
        status: 'ACTIVE',
        effectiveStatus: 'ACTIVE',
        objective: 'OUTCOME_ENGAGEMENT',
        dailyBudget: 500_000,
        lifetimeBudget: null,
        pageId: '100001',
        pageName: 'Đông Thờ Hồng Hưng',
        spend: 2_168_757,
        impressions: 12_000,
        clicks: 323,
        reach: 7_200,
        ctr: 2.69,
        cpc: 6_714,
        cpm: 180_730,
        frequency: 1.65,
        messagingConversations: 32,
        costPerMessagingConversation: 67_774,
        health: 'good',
        healthReasons: [],
      },
      {
        id: '10000002',
        adAccountId: 'act_2',
        adAccountName: 'Đồng ĐL',
        provider: 'facebook_ads',
        name: 'TN Đồng ĐL 9/11 camp cũ tốt',
        status: 'PAUSED',
        effectiveStatus: 'PAUSED',
        objective: 'OUTCOME_ENGAGEMENT',
        dailyBudget: 400_000,
        lifetimeBudget: null,
        pageId: '100002',
        pageName: 'Xưởng Tranh Đồng Đại Long Nam Định',
        currency: 'USD',
        originalSpend: 60.74,
        originalCostPerMessagingConversation: 1.05,
        spend: 1_545_853,
        impressions: 15_000,
        clicks: 276,
        reach: 9_100,
        ctr: 1.84,
        cpc: 5_601,
        cpm: 103_057,
        frequency: 1.65,
        messagingConversations: 58,
        costPerMessagingConversation: 26_652,
        health: 'paused',
        healthReasons: [],
      },
      {
        id: '10000003',
        adAccountId: 'act_1',
        adAccountName: 'SLINE 3',
        provider: 'facebook_ads',
        name: 'VNC | SLINE 3 | Tổng kết T10/2026',
        status: 'ACTIVE',
        effectiveStatus: 'ACTIVE',
        objective: 'OUTCOME_ENGAGEMENT',
        dailyBudget: 300_000,
        lifetimeBudget: null,
        pageId: '229830',
        pageName: null,
        spend: 339_386,
        impressions: 5_589,
        clicks: 249,
        reach: 3_287,
        ctr: 4.45,
        cpc: 1_363,
        cpm: 60_724,
        frequency: 1.7,
        messagingConversations: 2,
        costPerMessagingConversation: 169_693,
        health: 'high_cost',
        healthReasons: ['high_cost'],
      },
    ],
    daily: [],
  };
}

describe('Deterministic Ads Optimizer Engine (Phase 1)', () => {
  it('validates config bounds strictly and rejects delivered > confirmed or danger < warn frequency', () => {
    const base = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    expect(validateAdsOptimizerConfig(base)).not.toBeNull();

    expect(validateAdsOptimizerConfig({
      ...base,
      kpi: { ...base.kpi, maxFrequencyWarn: 3.5, maxFrequencyDanger: 2.5 },
    })).toBeNull();

    expect(validateAdsOptimizerConfig({
      ...base,
      kpi: { ...base.kpi, minSpendSampleVnd: 0 },
    })).toBeNull();

    expect(validateAdsOptimizerConfig({
      ...base,
      economics: { ...base.economics, manualConfirmedOrders: 5, manualDeliveredOrders: 8 },
    })).toBeNull();
  });

  it('computes honest missing_sales_data when deposits=0 and calculates exact Break-Even ROAS, Net ROAS, POAS, ROI when orders match datePreset', () => {
    const overview = buildRealisticOverview();
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');

    const emptySales = computeAdsUnitEconomics(overview, cfg.economics);
    expect(emptySales.dataCoverageStatus).toBe('missing_sales_data');
    expect(emptySales.poas).toBeNull();
    expect(emptySales.netRoas).toBeNull();
    expect(emptySales.mer).toBeNull();
    expect(emptySales.breakEvenRoas).toBeGreaterThan(2.5);

    const withOrders = computeAdsUnitEconomics({ ...overview, platform: 'all' }, {
      ...cfg.economics,
      grossMarginPct: 45,
      avgOrderValueVnd: 3_000_000,
      shippingAndCodFeePerOrderVnd: 50_000,
      returnRatePct: 10,
      returnCostPerOrderVnd: 80_000,
      salesCommissionPct: 4,
      taxAndPaymentFeePct: 1,
      manualOrdersDatePreset: 'last_7d',
      manualConfirmedOrders: 12,
      manualDeliveredOrders: 10,
      manualShopTotalRevenueVnd: 45_000_000,
    });
    expect(withOrders.dataCoverageStatus).toBe('complete');
    expect(withOrders.estimatedGrossRevenueVnd).toBe(36_000_000);
    expect(withOrders.estimatedNetRevenueVnd).toBe(30_000_000);
    // Contribution margin = 30M - (16.5M COGS + 1.5M comm/tax + 600k ship + 160k return) = 11.24M
    expect(withOrders.contributionMarginPreAdsVnd).toBe(11_240_000);
    expect(withOrders.netProfitAfterAdsVnd).toBe(11_240_000 - 6_419_231);
    expect(withOrders.poas).toBe(1.75);
    expect(withOrders.netRoas).toBe(4.67);
    expect(withOrders.mer).toBe(7.01);
    expect(withOrders.trueRoiPct).toBeGreaterThan(0);

    // MER must remain null when manualShopTotalRevenueVnd is absent (never aliased to Net ROAS)
    const noShopRev = computeAdsUnitEconomics(overview, {
      ...cfg.economics,
      manualOrdersDatePreset: 'last_7d',
      manualConfirmedOrders: 12,
      manualDeliveredOrders: 10,
      manualShopTotalRevenueVnd: null,
    });
    expect(noShopRev.netRoas).not.toBeNull();
    expect(noShopRev.mer).toBeNull();

    // Window mismatch: manual orders entered for last_7d must NOT be divided by last_30d spend
    const wrongWindow = computeAdsUnitEconomics(
      { ...overview, datePreset: 'last_30d' },
      {
        ...cfg.economics,
        manualOrdersDatePreset: 'last_7d',
        manualConfirmedOrders: 12,
        manualDeliveredOrders: 10,
        manualShopTotalRevenueVnd: 45_000_000,
      },
    );
    expect(wrongWindow.dataCoverageStatus).toBe('missing_sales_data');
    expect(wrongWindow.poas).toBeNull();
    expect(wrongWindow.mer).toBeNull();
  });

  it('guards against non-VND reporting currency without FX rate, ARCHIVED campaigns, over-target good tier, and scaling while POAS < 1', () => {
    const overview = buildRealisticOverview();
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');

    // Non-VND reporting without FX rate fails closed to insufficient_data and null POAS
    const usdOverview = {
      ...overview,
      reportingCurrency: 'USD',
      fxRates: undefined,
    };
    const usdEval = evaluateCampaignKpi(usdOverview.campaigns[1], usdOverview.pages[1], cfg, {
      reportingCurrency: 'USD',
    });
    expect(usdEval.status).toBe('insufficient_data');
    expect(computeAdsUnitEconomics(usdOverview, {
      ...cfg.economics,
      manualOrdersDatePreset: 'last_7d',
      manualConfirmedOrders: 10,
      manualDeliveredOrders: 9,
    }).poas).toBeNull();

    // Cost/Message at 1.2x target CANNOT reach 'good' even with low frequency & strong page capture
    const overTargetCamp = {
      ...overview.campaigns[1],
      effectiveStatus: 'ACTIVE',
      costPerMessagingConversation: 60_000, // 1.2x target (50,000)
    };
    expect(evaluateCampaignKpi(overTargetCamp, overview.pages[1], cfg).status).toBe('met');

    // ARCHIVED campaign must NOT be proposed as a paused winner
    const archivedOverview: AdsOverviewPayload = {
      ...overview,
      campaigns: overview.campaigns.map((c) => (
        c.id === '10000002' ? { ...c, effectiveStatus: 'ARCHIVED' } : c
      )),
    };
    const archivedDiag = diagnoseAdsSnapshot(archivedOverview, [], cfg);
    expect(archivedDiag.draftActions.some((a) => a.id.startsWith('draft-revive-'))).toBe(false);

    // When POAS < 1.0, suppress scale cards even if an active campaign looks cheap per message
    const unprofitableOverview: AdsOverviewPayload = {
      ...overview,
      campaigns: overview.campaigns.map((c) => (
        c.id === '10000002' ? { ...c, effectiveStatus: 'ACTIVE' } : c
      )),
    };
    const losingCfg = {
      ...cfg,
      economics: {
        ...cfg.economics,
        avgOrderValueVnd: 1_000_000,
        manualOrdersDatePreset: 'last_7d' as const,
        manualConfirmedOrders: 2,
        manualDeliveredOrders: 2,
      },
    };
    const losingDiag = diagnoseAdsSnapshot(unprofitableOverview, [], losingCfg);
    expect(losingDiag.accountSummary.economics.poas).toBeLessThan(1.0);
    expect(losingDiag.draftActions.some((a) => a.category === 'scale')).toBe(false);
  });

  it('preserves manualOrdersDatePreset when only margin changes and formats non-VND currency honestly in LLM prompt', () => {
    const prev = {
      manualOrdersDatePreset: 'last_7d' as const,
      manualConfirmedOrders: 40,
      manualDeliveredOrders: 36,
      manualShopTotalRevenueVnd: null,
    };
    // Saving a margin edit while viewing last_30d must NOT relabel 7-day orders as 30-day orders!
    expect(resolveManualOrdersDatePreset(prev, {
      manualConfirmedOrders: 40,
      manualDeliveredOrders: 36,
      manualShopTotalRevenueVnd: null,
    }, 'last_30d')).toBe('last_7d');

    // Editing order counts while viewing last_30d binds them to last_30d.
    expect(resolveManualOrdersDatePreset(prev, {
      manualConfirmedOrders: 95,
      manualDeliveredOrders: 88,
      manualShopTotalRevenueVnd: null,
    }, 'last_30d')).toBe('last_30d');

    // Clearing all manual inputs resets preset to null.
    expect(resolveManualOrdersDatePreset(prev, {
      manualConfirmedOrders: null,
      manualDeliveredOrders: null,
      manualShopTotalRevenueVnd: null,
    }, 'last_30d')).toBeNull();

    // Non-VND LLM prompt must NOT label raw USD spend as VND
    const overview = buildRealisticOverview();
    const usdNoFx = { ...overview, reportingCurrency: 'USD', fxRates: undefined };
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const diag = diagnoseAdsSnapshot(usdNoFx, [], cfg);
    const prompt = buildAdsOptimizerLlmPrompt({
      userPrompt: 'Phân tích tổng quan',
      scopeLabel: diag.scopeLabel,
      overview: usdNoFx,
      selectedCampaigns: usdNoFx.campaigns,
      accountSummary: diag.accountSummary,
      findings: diag.findings,
      draftActions: diag.draftActions,
      skillsReferenceBlock: '',
    });
    expect(prompt.userMessage).toContain('Tiền tệ báo cáo: USD');
    expect(prompt.userMessage).toContain('USD');
    expect(prompt.userMessage).not.toContain('spendVnd');
  });

  it('enforces Minimum Sample Gate so low-spend VNC campaign is marked insufficient_data instead of false-positive kill', () => {
    const overview = buildRealisticOverview();
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const vnc = overview.campaigns[2]; // 339k spend, 2 messages, CTR 4.45%
    const evalVnc = evaluateCampaignKpi(vnc, overview.pages[2], cfg);
    expect(evalVnc.sampleSufficient).toBe(false);
    expect(evalVnc.status).toBe('insufficient_data');

    const winner = overview.campaigns[1]; // 1.54M spend, 58 msgs, 26.6k/msg, Page capture 29.3%
    const evalWinner = evaluateCampaignKpi(winner, overview.pages[1], cfg);
    expect(evalWinner.sampleSufficient).toBe(true);
    expect(evalWinner.status).toBe('good');
  });

  it('diagnoses all 5 layers accurately on the real screenshot scenario with strictly draft_only non-destructive cards', () => {
    const overview = buildRealisticOverview();
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const result = diagnoseAdsSnapshot(overview, [], cfg);

    expect(result.accountSummary.unattributedLeads).toBe(90);
    expect(result.accountSummary.unattributedRatioPct).toBe(74.4);

    // Layer 0 detects DATA_GAP
    expect(result.findings.some((f) => f.layer === 'tracking_attribution' && f.state === 'unknown')).toBe(true);
    // Layer 1 detects High-CTR + High-Cost paradox on VNC | SLINE 3
    expect(result.findings.some((f) => f.layer === 'creative_attention' && f.title.includes('CTR cao'))).toBe(true);
    // Layer 2 detects Paused Winner (TN Đồng ĐL 26.6k/tin) + Active Not Met (Khung Đồng T11)
    expect(result.findings.some((f) => f.layer === 'auction_targeting' && f.title.includes('Tạm dừng'))).toBe(true);
    // Layer 3 pauses Page/Sale bottleneck blame when unattributed CRM leads >= 40% (74.4% here)
    expect(result.findings.some((f) => f.layer === 'messenger_crm_funnel' && f.state === 'unknown')).toBe(true);
    expect(result.draftActions.some((c) => c.id.startsWith('draft-funnel-'))).toBe(false);
    // Layer 4 flags missing sales data honestly
    expect(result.findings.some((f) => f.layer === 'sales_profit_poas' && f.state === 'unknown')).toBe(true);

    // All action cards must be strictly read-only drafts and non-destructive
    expect(result.draftActions.length).toBeGreaterThanOrEqual(3);
    expect(result.draftActions.every((c) => c.executionMode === 'draft_only')).toBe(true);
    expect(result.draftActions.some((c) => /xóa vĩnh viễn|delete campaign/i.test(c.proposedChange))).toBe(false);
  });

  it('derives Cách B Cost/Phone ceiling from AOV x closeRate x 15% CIR, enforces FX safety, and migrates legacy configs cleanly', () => {
    const overview = buildRealisticOverview();
    const baseCfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');

    // Legacy beta.139 saved config missing the 3 new CIR fields must still validate with defaults (15%, null, true)
    const legacyRaw = JSON.parse(JSON.stringify(baseCfg)) as Record<string, Record<string, unknown>>;
    delete legacyRaw.economics.targetMarketingCostPct;
    delete legacyRaw.economics.phoneCloseRatePct;
    delete legacyRaw.economics.useCirPhoneCap;
    const migrated = validateAdsOptimizerConfig(legacyRaw);
    expect(migrated).not.toBeNull();
    expect(migrated!.economics.targetMarketingCostPct).toBe(15);
    expect(migrated!.economics.phoneCloseRatePct).toBeNull();
    expect(migrated!.economics.useCirPhoneCap).toBe(true);

    // Invalid CIR / close rate bounds must be rejected
    expect(validateAdsOptimizerConfig({
      ...baseCfg,
      economics: { ...baseCfg.economics, targetMarketingCostPct: 95 },
    })).toBeNull();
    expect(validateAdsOptimizerConfig({
      ...baseCfg,
      economics: { ...baseCfg.economics, phoneCloseRatePct: 0 },
    })).toBeNull();

    // Cách B math for Xưởng Đồng Đại Long: AOV 5,000,000 x 20% close x 15% MKT = 150,000 đ/SĐT cap
    const cirCfg = {
      ...baseCfg,
      economics: {
        ...baseCfg.economics,
        avgOrderValueVnd: 5_000_000,
        phoneCloseRatePct: 20,
        targetMarketingCostPct: 15,
        useCirPhoneCap: true,
      },
    };
    const cap = resolveEffectiveCostPerPhoneCap(cirCfg);
    expect(cap.expectedRevenuePerPhoneVnd).toBe(1_000_000);
    expect(cap.derivedCostPerPhoneCapVnd).toBe(150_000);
    expect(cap.effectiveCostPerPhoneCapVnd).toBe(150_000);
    expect(cap.failCostPerPhoneCapVnd).toBe(150_000);
    expect(cap.goodCostPerPhoneCapVnd).toBe(105_000);
    expect(cap.capSource).toBe('cir_formula');

    // Manual cap uses unified +25% fail threshold across account, campaign, and UI
    const manualCap = resolveEffectiveCostPerPhoneCap(baseCfg);
    expect(manualCap.capSource).toBe('manual_kpi');
    expect(manualCap.failCostPerPhoneCapVnd).toBe(Math.round(baseCfg.kpi.targetCostPerPhoneLeadVnd * 1.25));

    // Socrates honesty gate: 74.4% unattributed leads (>=40%) must mark overallStatus as insufficient_data
    const cirSummary = computePhoneCirSummary(overview, cirCfg);
    expect(cirSummary.requiredRevenueAtTargetCirVnd).toBe(Math.round(6_419_231 / 0.15));
    expect(cirSummary.actualCostPerPhoneVnd).toBe(Math.round(6_419_231 / 31));
    expect(cirSummary.estimatedRevenueFromPhonesVnd).toBe(31_000_000);
    expect(cirSummary.estimatedMarketingCostPct).toBe(20.7);
    expect(cirSummary.overallStatus).toBe('insufficient_data');

    // Once attribution coverage is healthy (<40% unattributed), 207k/SĐT > 150k cap accurately flags not_met
    const cleanAttrOverview = {
      ...overview,
      blended: {
        ...overview.blended,
        crmPhoneLeads: 33,
        attributedCrmPhoneLeads: 31,
        unattributedCrmPhoneLeads: 2,
      },
    };
    expect(computePhoneCirSummary(cleanAttrOverview, cirCfg).overallStatus).toBe('not_met');

    // Socrates gate extends to campaign-level CRM phone flags when account attribution >=40% incomplete
    const firstCampId = overview.campaigns[0].id;
    const incompleteAcctEval = evaluateAccountKpiSummary(overview, cirCfg);
    expect(incompleteAcctEval.evaluationsById[firstCampId].reasons.some((r) => r.includes('>=40% SĐT CRM'))).toBe(true);
    expect(incompleteAcctEval.evaluationsById[firstCampId].reasons.some((r) => r.includes('trần MKT 15%'))).toBe(false);

    // Under healthy attribution (<40% unattributed), campaign on Đồ Thờ Hồng Hưng (323k/SĐT > 150k cap) flags not_met citing 15% MKT cap
    const cleanAcctEval = evaluateAccountKpiSummary(cleanAttrOverview, cirCfg);
    expect(cleanAcctEval.evaluationsById[firstCampId].status).toBe('not_met');
    expect(cleanAcctEval.evaluationsById[firstCampId].reasons.some((r) => r.includes('trần MKT 15%'))).toBe(true);

    // Non-VND without FX rate must NOT fabricate VND required revenue or Cost/Phone
    const usdNoFx = { ...overview, reportingCurrency: 'USD', fxRates: undefined };
    const usdCir = computePhoneCirSummary(usdNoFx, cirCfg);
    expect(usdCir.requiredRevenueAtTargetCirVnd).toBeNull();
    expect(usdCir.actualCostPerPhoneVnd).toBeNull();
    expect(usdCir.estimatedMarketingCostPct).toBeNull();
    expect(usdCir.overallStatus).toBe('insufficient_data');
  });

  it('computes whole-shop Blended MER and Blended POAS from fresh Pancake POS sync (synced before or after overview same UTC+7 day) while rejecting stale, immature, filtered, out-of-range margin, or cross-window data', () => {
    // Overview synced at 2026-12-01T09:15:00Z (= 16:15 UTC+7); wall-clock now = 10:00Z (= 17:00 UTC+7).
    const overview = { ...buildRealisticOverview(), platform: 'all' as const }; // unfiltered whole-shop spend = 6,419,231 VND
    const refNowMs = Date.parse('2026-12-01T10:00:00.000Z');
    const baseCfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const freshSnap = {
      shopId: '6036602',
      shopName: 'Xưởng Đồng Đại Long',
      datePreset: 'last_7d' as const,
      syncedAt: '2026-12-01T08:00:00.000Z',
      totalOrdersFetched: 12,
      truncated: false,
      confirmedOrders: 10,
      deliveredOrders: 9,
      returningOrReturnedOrders: 1,
      canceledOrders: 2,
      grossRevenueVnd: 50_000_000,
      deliveredRevenueVnd: 45_000_000,
      totalCogsVnd: 22_500_000,
      cogsCoveredOrders: 10,
      avgOrderValueVnd: 5_000_000,
      observedReturnRatePct: 10,
      observedGrossMarginPct: 55,
    };
    const syncedCfg = validateAdsOptimizerConfig({
      ...baseCfg,
      pancakeSync: freshSnap,
      pancakeSnapshotsByPreset: { last_7d: freshSnap },
    });
    expect(syncedCfg).not.toBeNull();

    const econ = computeAdsUnitEconomics(overview, syncedCfg!.economics, syncedCfg!.pancakeSync, refNowMs);
    expect(econ.orderSource).toBe('pancake_pos');
    expect(econ.revenueScope).toBe('whole_shop_blended');
    expect(econ.dataCoverageStatus).toBe('complete'); // 10/10 matured (100% >= 85%) & last_7d >= 5d maturity
    expect(econ.confirmedOrdersUsed).toBe(10);
    expect(econ.deliveredOrdersUsed).toBe(9);
    expect(econ.estimatedGrossRevenueVnd).toBe(50_000_000);
    expect(econ.estimatedNetRevenueVnd).toBe(45_000_000);
    // Whole-shop POS populates Blended MER / Blended POAS, NEVER ad-attributed ROAS/POAS
    expect(econ.mer).toBeGreaterThan(7);
    expect(econ.blendedNetMer).toBeGreaterThan(6.5);
    expect(econ.blendedPoas).toBeGreaterThan(2.5);
    expect(econ.grossRoas).toBeNull();
    expect(econ.netRoas).toBeNull();
    expect(econ.poas).toBeNull();

    // Pancake synced 30 minutes AFTER overview on the same UTC+7 day (09:45Z vs 09:15Z) MUST be accepted!
    const newerThanOverviewEcon = computeAdsUnitEconomics(
      overview,
      syncedCfg!.economics,
      { ...freshSnap, syncedAt: '2026-12-01T09:45:00.000Z' },
      refNowMs,
    );
    expect(newerThanOverviewEcon.orderSource).toBe('pancake_pos');
    expect(newerThanOverviewEcon.mer).toBeGreaterThan(7);

    // Immature COD orders (5 of 10 still in-transit -> 50% matured < 85%) MUST be marked partial
    const inTransitEcon = computeAdsUnitEconomics(overview, syncedCfg!.economics, {
      ...freshSnap,
      deliveredOrders: 4,
      deliveredRevenueVnd: 20_000_000,
      returningOrReturnedOrders: 1,
    }, refNowMs);
    expect(inTransitEcon.dataCoverageStatus).toBe('partial');

    // Stale POS snapshot from previous UTC+7 day MUST be rejected
    const staleEcon = computeAdsUnitEconomics(overview, syncedCfg!.economics, {
      ...freshSnap,
      syncedAt: '2026-11-30T08:00:00.000Z',
    }, refNowMs);
    expect(staleEcon.orderSource).toBe('none');
    expect(staleEcon.assumptions.some((a) => a.includes('đã cũ'))).toBe(true);

    // Cross-window mismatch (overview is last_30d while Pancake snapshot is last_7d) must NOT mix windows
    const mismatched = computeAdsUnitEconomics({ ...overview, datePreset: 'last_30d' }, syncedCfg!.economics, syncedCfg!.pancakeSync, refNowMs);
    expect(mismatched.orderSource).toBe('none');
    expect(mismatched.assumptions.some((a) => a.includes('không khớp kỳ'))).toBe(true);

    // Fresh POS snapshot today paired with a previous-day cached overview MUST reject and blame overview (not POS)
    const staleOverviewEcon = computeAdsUnitEconomics(
      { ...overview, syncedAt: '2026-11-30T09:00:00.000Z' },
      syncedCfg!.economics,
      syncedCfg!.pancakeSync,
      refNowMs,
    );
    expect(staleOverviewEcon.orderSource).toBe('none');
    expect(staleOverviewEcon.assumptions.some((a) => a.includes('báo cáo Quảng cáo đang dùng bản lưu ngày trước'))).toBe(true);
    expect(staleOverviewEcon.assumptions.some((a) => a.includes('đã cũ'))).toBe(false);

    // POS snapshot > 5 minutes in the future MUST be rejected with clock-skew explanation
    const futurePosEcon = computeAdsUnitEconomics(
      overview,
      syncedCfg!.economics,
      { ...freshSnap, syncedAt: '2026-12-01T10:15:00.000Z' }, // 15m ahead of refNowMs (10:00Z)
      refNowMs,
    );
    expect(futurePosEcon.orderSource).toBe('none');
    expect(futurePosEcon.assumptions.some((a) => a.includes('vượt trước đồng hồ'))).toBe(true);

    // M2: Observed POS margin outside plausible 5-95% bounds (e.g. 99% from SKU unit typo) MUST fall back to economics.grossMarginPct
    const implausibleMarginEcon = computeAdsUnitEconomics(
      overview,
      { ...syncedCfg!.economics, grossMarginPct: 45 },
      { ...freshSnap, observedGrossMarginPct: 99 },
      refNowMs,
    );
    expect(implausibleMarginEcon.orderSource).toBe('pancake_pos');
    expect(implausibleMarginEcon.assumptions.some((a) => a.includes('nằm ngoài dải hợp lệ -100% đến 95%'))).toBe(true);
    expect(implausibleMarginEcon.assumptions.some((a) => a.includes('Biên gộp 45%'))).toBe(true);
    expect(implausibleMarginEcon.blendedPoas).not.toBeNull();
    expect(implausibleMarginEcon.blendedPoas!).toBeLessThan(econ.blendedPoas!);

    // M3: Filtered overview (platform !== 'all', accountId, or pageId) MUST NOT divide whole-shop POS revenue by partial spend
    for (const filteredOverview of [
      { ...overview, platform: 'facebook_ads' as const },
      { ...overview, accountId: 'act_100001' },
      { ...overview, pageId: '100001' },
    ]) {
      const filteredEcon = computeAdsUnitEconomics(filteredOverview, syncedCfg!.economics, syncedCfg!.pancakeSync, refNowMs);
      expect(filteredEcon.mer).toBeNull();
      expect(filteredEcon.blendedNetMer).toBeNull();
      expect(filteredEcon.blendedPoas).toBeNull();
      expect(filteredEcon.netProfitAfterAdsVnd).toBeNull();
      expect(filteredEcon.trueRoiPct).toBeNull();
      expect(filteredEcon.dataCoverageStatus).toBe('partial');
      expect(filteredEcon.assumptions.some((a) => a.includes('chỉ tính khi xem Tất cả kênh'))).toBe(true);
      // Filtered diagnoseAdsSnapshot with a live today snapshot MUST NEVER render fabricated "0 đ" whole-shop net profit
      const liveNowIso = new Date().toISOString();
      const liveFilteredOverview = { ...filteredOverview, syncedAt: liveNowIso };
      const liveSnap = { ...freshSnap, syncedAt: liveNowIso };
      const liveSyncedCfg = {
        ...syncedCfg!,
        pancakeSync: liveSnap,
        pancakeSnapshotsByPreset: { last_7d: liveSnap },
      };
      const filteredDiag = diagnoseAdsSnapshot(liveFilteredOverview, [], liveSyncedCfg);
      const posFinding = filteredDiag.findings.find((f) => f.layer === 'sales_profit_poas');
      expect(posFinding?.observation).toContain('N/A (đang bật bộ lọc)');
      expect(posFinding?.observation).not.toContain('ước tính 0 đ');
    }

    // L4: Unparseable syncedAt AND midnight-crossing <=5m future skew get accurate non-misleading messages
    const invalidTsEcon = computeAdsUnitEconomics(
      overview,
      syncedCfg!.economics,
      { ...freshSnap, syncedAt: 'not-a-timestamp' },
      refNowMs,
    );
    expect(invalidTsEcon.orderSource).toBe('none');
    expect(invalidTsEcon.assumptions.some((a) => a.includes('mốc thời gian không hợp lệ'))).toBe(true);

    // 23:59 UTC+7 (= 16:59Z) vs snapshot 2 minutes ahead at 00:01 next day UTC+7 (= 17:01Z)
    const preMidnightNowMs = Date.parse('2026-12-01T16:59:00.000Z');
    const midnightSkewEcon = computeAdsUnitEconomics(
      overview,
      syncedCfg!.economics,
      { ...freshSnap, syncedAt: '2026-12-01T17:01:00.000Z' },
      preMidnightNowMs,
    );
    expect(midnightSkewEcon.orderSource).toBe('none');
    expect(midnightSkewEcon.assumptions.some((a) => a.includes('lệch mốc ngày'))).toBe(true);

    // L5: Channel-aware LLM system prompt reflects YouTube / TikTok instead of hardcoding Facebook Ads
    const ytPrompt = buildAdsOptimizerLlmPrompt({
      userPrompt: 'Tối ưu chiến dịch YouTube',
      scopeLabel: 'YouTube Ads',
      overview: { ...overview, platform: 'youtube_ads' },
      selectedCampaigns: [],
      accountSummary: evaluateAccountKpiSummary({ ...overview, platform: 'youtube_ads' }, syncedCfg!),
      findings: [],
      draftActions: [],
      skillsReferenceBlock: '',
    });
    expect(ytPrompt.systemPrompt).toContain('Google & YouTube Ads');
    expect(ytPrompt.systemPrompt).not.toContain('Tối ưu Quảng cáo Facebook Ads');
  });

  it('evaluates due Watchdog schedule slots idempotently and formats next run cleanly', () => {
    const [pacing, morning, weekly] = getDefaultAdsWatchScheduleRules();
    const enabledPacing = { ...pacing, enabled: true };
    const t1005 = new Date(2026, 11, 2, 10, 5, 0); // Wed Dec 2 2026 10:05
    const due1 = computeDueAdsScheduleSlot(enabledPacing, t1005);
    expect(due1).toEqual({ slotKey: '2026-12-02@10:00', scheduledHour: '10:00' });

    // Once executed for this slotKey, same window does not re-fire
    expect(computeDueAdsScheduleSlot({ ...enabledPacing, lastSlotKey: '2026-12-02@10:00' }, t1005)).toBeNull();
    expect(formatNextAdsScheduleRun({ ...enabledPacing, lastSlotKey: '2026-12-02@10:00' }, t1005)).toBe('Hôm nay 15:00');

    // Weekly Monday rule does NOT fire on Wednesday
    const enabledWeekly = { ...weekly, enabled: true };
    expect(computeDueAdsScheduleSlot(enabledWeekly, new Date(2026, 11, 2, 9, 5, 0))).toBeNull();
    // Fires on Monday Dec 7 09:05
    expect(computeDueAdsScheduleSlot(enabledWeekly, new Date(2026, 11, 7, 9, 5, 0))).toEqual({
      slotKey: '2026-12-07@09:00',
      scheduledHour: '09:00',
    });
    expect(formatNextAdsScheduleRun({ ...morning, enabled: false }, t1005)).toBe('Đang tắt');
  });

  it('attaches structured guarded executableAction proposals while preserving draft_only mode and floor-bounded +30% currency caps', () => {
    const overview = buildRealisticOverview();
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const result = diagnoseAdsSnapshot(overview, [], cfg);

    // Every card remains draft_only (autonomous loop never executes) and never proposes delete
    expect(result.draftActions.every((c) => c.executionMode === 'draft_only')).toBe(true);
    const proposals = result.draftActions.map((c) => c.executableAction).filter(Boolean);
    expect(proposals.length).toBeGreaterThanOrEqual(2);
    expect(proposals.some((p) => p!.action === 'update_daily_budget' && p!.deltaPct === -20)).toBe(true);
    expect(proposals.some((p) => p!.action === 'enable_campaign')).toBe(true);
    expect(proposals.every((p) => ['pause_campaign', 'enable_campaign', 'update_daily_budget'].includes(p!.action))).toBe(true);

    // ABO/no-daily-budget over-KPI campaign proposes pause_campaign instead of broken budget edit
    const noBudgetOverview: AdsOverviewPayload = {
      ...overview,
      campaigns: overview.campaigns.map((c) => ({ ...c, dailyBudget: null })),
    };
    const noBudgetDiag = diagnoseAdsSnapshot(noBudgetOverview, [], cfg);
    expect(noBudgetDiag.draftActions.some((c) => c.executableAction?.action === 'pause_campaign')).toBe(true);

    // Currency-aware quantization and floor-bounded +30% cap never overshoot 1.3x
    expect(quantizeAdsBudgetAmount(10.156, 'USD')).toBe(10.16);
    expect(quantizeAdsBudgetAmount(100_000.6, 'VND')).toBe(100_001);
    expect(maxAllowedAdsDailyBudget(100_003, 'VND')).toBe(130_003);
    expect(maxAllowedAdsDailyBudget(100_003, 'VND')).toBeLessThanOrEqual(100_003 * 1.3);
    expect(maxAllowedAdsDailyBudget(10.03, 'USD')).toBe(13.03);
    expect(maxAllowedAdsDailyBudget(10.03, 'USD')).toBeLessThanOrEqual(10.03 * 1.3 + 1e-9);
  });

  it('closes H1/H2/H4/R2/R3/R6: isolates Google/YouTube & TikTok from Meta Messenger false-red, false-green, executable mutations, and Page copy', () => {
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const googleVideoCamp = {
      id: 'gads_9012345',
      adAccountId: 'gads_1317776474',
      adAccountName: 'Google Ads 1317776474',
      provider: 'youtube_ads' as const,
      name: 'Video đồ đồng Long',
      status: 'ACTIVE',
      effectiveStatus: 'ACTIVE',
      objective: 'VIDEO',
      dailyBudget: 500_000,
      lifetimeBudget: null,
      pageId: null,
      pageName: null,
      spend: 1_500_000,
      impressions: 24_000,
      clicks: 310,
      reach: 0,
      ctr: 1.29,
      cpc: 4_839,
      cpm: 62_500,
      frequency: 0,
      messagingConversations: 0,
      costPerMessagingConversation: null,
      health: 'good' as const,
      healthReasons: [],
    };
    const googleSearchCamp = {
      ...googleVideoCamp,
      id: 'gads_9012346',
      name: 'QC NT Tiến Dũng',
      objective: 'SEARCH',
      spend: 1_200_000,
      impressions: 8_000,
      clicks: 420,
      ctr: 5.25,
      cpc: 2_857,
    };
    const tiktokCamp = {
      ...googleVideoCamp,
      id: 'tt_7712345',
      adAccountId: 'tt_888999',
      adAccountName: 'TikTok Shop 1',
      provider: 'tiktok_ads' as const,
      name: 'TikTok Hook 3s Test',
      objective: 'TRAFFIC',
      spend: 900_000,
      impressions: 15_000,
      clicks: 240,
      ctr: 1.6,
      cpc: 3_750,
    };

    // R3: provider normalization + channelType derivation + campaign ID validation
    expect(normalizeLegacyAdsProvider('google_ads')).toBe('youtube_ads');
    expect(normalizeLegacyAdsProvider('youtube_ads')).toBe('youtube_ads');
    expect(normalizeLegacyAdsProvider('unknown_provider')).toBeNull();
    expect(resolveGoogleChannelType(googleVideoCamp)).toBe('VIDEO');
    expect(resolveGoogleChannelType(googleSearchCamp)).toBe('SEARCH');
    expect(isValidAdsCampaignId('gads_9012345', 'youtube_ads')).toBe(true);
    expect(isValidAdsCampaignId('tt_7712345', 'tiktok_ads')).toBe(true);
    expect(isValidAdsCampaignId('gads_9012345', 'facebook_ads')).toBe(false);

    const googleOverview: AdsOverviewPayload = {
      workspaceId: '11111111-1111-4111-8111-111111111111',
      datePreset: 'last_7d',
      platform: 'youtube_ads',
      accountId: null,
      pageId: null,
      reportingCurrency: 'VND',
      syncedAt: '2026-12-04T09:00:00.000Z',
      cached: false,
      connectedProviders: ['youtube_ads'],
      blended: {
        spend: 2_700_000,
        impressions: 32_000,
        clicks: 730,
        reach: 0,
        ctr: 2.28,
        cpc: 3_699,
        cpm: 84_375,
        messagingConversations: 0,
        costPerMessagingConversation: null,
        crmPhoneLeads: 0,
        costPerPhoneLead: null,
        phoneCaptureRate: null,
        crmDeposits: 0,
        costPerDeposit: null,
      },
      channels: [],
      accounts: [],
      pages: [],
      campaigns: [googleVideoCamp, googleSearchCamp],
      daily: [],
    };

    // H1 + R2: spending Google/YouTube & TikTok campaigns with 0 messages NEVER become false-red or emit executableAction
    expect(evaluateCampaignKpi(googleVideoCamp, undefined, cfg).status).toBe('insufficient_data');
    expect(evaluateCampaignKpi(googleSearchCamp, undefined, cfg).status).toBe('insufficient_data');
    expect(evaluateCampaignKpi(tiktokCamp, undefined, cfg).status).toBe('insufficient_data');

    // H2: account-level Phone CIR summary NEVER stamps false-green 'met' when 0 messages & 0 CRM leads
    expect(computePhoneCirSummary(googleOverview, cfg).overallStatus).toBe('insufficient_data');

    // Pure YouTube Video single-campaign diagnosis (like clicking AI on "Video đồ đồng Long")
    const ytDiag = diagnoseAdsSnapshot(googleOverview, ['gads_9012345'], cfg);
    expect(ytDiag.draftActions.every((d) => d.executableAction === null)).toBe(true);
    const ytText = JSON.stringify({ findings: ytDiag.findings, drafts: ytDiag.draftActions });
    expect(ytText).not.toContain('Meta Ads Manager');
    expect(ytText).not.toContain('Page đối soát');
    expect(ytText).not.toContain('Giá/Tin');
    expect(ytDiag.findings.find((f) => f.layer === 'creative_attention')?.state).toBe('unknown');

    // R6: mixed 3-channel 'all' overview keeps Meta rules strictly on facebook_ads; never flags Google/TikTok as unmapped Pages or Giá/Tin 0 đ
    const baseMeta = buildRealisticOverview();
    const mixedOverview: AdsOverviewPayload = {
      ...baseMeta,
      platform: 'all',
      connectedProviders: ['facebook_ads', 'youtube_ads', 'tiktok_ads'],
      campaigns: [...baseMeta.campaigns, googleVideoCamp, googleSearchCamp, tiktokCamp],
    };
    const mixedDiag = diagnoseAdsSnapshot(mixedOverview, [], cfg);
    const nonMetaProposals = mixedDiag.draftActions.filter(
      (d) => d.executableAction && d.executableAction.provider !== 'facebook_ads',
    );
    expect(nonMetaProposals).toHaveLength(0);
    const layer0 = mixedDiag.findings.find((f) => f.layer === 'tracking_attribution');
    expect(layer0?.affectedCampaignIds).not.toContain('gads_9012345');
    expect(layer0?.affectedCampaignIds).not.toContain('tt_7712345');

    // H4: LLM prompt for Google/YouTube sends channel-native metrics without Meta Messenger/Page leakage
    const llmPrompt = buildAdsOptimizerLlmPrompt({
      userPrompt: 'Phân tích video YouTube này',
      scopeLabel: ytDiag.scopeLabel,
      overview: googleOverview,
      selectedCampaigns: [googleVideoCamp],
      accountSummary: ytDiag.accountSummary,
      findings: ytDiag.findings,
      draftActions: ytDiag.draftActions,
      skillsReferenceBlock: '### SKILL: google-youtube-ads-audit',
    });
    expect(llmPrompt.userMessage).toContain('"channelType":"VIDEO"');
    expect(llmPrompt.userMessage).not.toContain('"pageMapped"');
    expect(llmPrompt.userMessage).not.toContain('Tỷ lệ ra SĐT=');

    // Channel-scoped skills & prompts helpers
    const mockSkills = [
      { id: 'meta-ads-audit', version: '1.0.0', layer: 'audit' as const, license: 'MIT' as const, sha256Short: 'aaa', description: 'Meta', mode: 'read_only' as const },
      { id: 'vn-messenger-pancake', version: '1.1.0', layer: 'attribution' as const, license: 'MIT' as const, sha256Short: 'bbb', description: 'Pancake', mode: 'read_only' as const },
      { id: 'google-youtube-ads-audit', version: '1.0.0', layer: 'audit' as const, license: 'MIT' as const, sha256Short: 'ccc', description: 'Google', mode: 'read_only' as const },
      { id: 'ads-optimize-creative', version: '1.0.0', layer: 'optimize' as const, license: 'MIT' as const, sha256Short: 'ddd', description: 'Creative', mode: 'read_only' as const },
      { id: 'tiktok-ads-audit', version: '1.0.0', layer: 'audit' as const, license: 'MIT' as const, sha256Short: 'eee', description: 'TikTok', mode: 'read_only' as const },
    ];
    expect(filterAdsSkillSummariesForChannel(mockSkills, 'youtube_ads').map((s) => s.id)).toEqual([
      'google-youtube-ads-audit',
      'ads-optimize-creative',
    ]);
    // F8: connectedProviders narrows 'all' mode skills to actually connected platforms
    expect(filterAdsSkillSummariesForChannel(mockSkills, 'all', ['facebook_ads', 'youtube_ads']).map((s) => s.id)).toEqual([
      'meta-ads-audit',
      'vn-messenger-pancake',
      'google-youtube-ads-audit',
      'ads-optimize-creative',
    ]);
    expect(getAdsOneClickPromptsForChannel('youtube_ads', 'youtube_video').some((p) => p.label.includes('Skip Hook'))).toBe(true);
    expect(getAdsOneClickPromptsForChannel('youtube_ads', 'search_pmax').some((p) => p.label.includes('Negative Keywords'))).toBe(true);

    // F1 helper: both legacy `youtube_ads` and canonical `google_ads` are fail-closed locked in Phase 0
    expect(isGoogleAdsMutationLocked('youtube_ads')).toBe(true);
    expect(isGoogleAdsMutationLocked('google_ads')).toBe(true);
    expect(isGoogleAdsMutationLocked('facebook_ads')).toBe(false);
    expect(isGoogleAdsMutationLocked('tiktok_ads')).toBe(false);

    // F2: 0-click YouTube Video / Demand Gen / Display MUST stay insufficient_data (zero false-red);
    // only click-intent Google Search / Shopping triggers 0-click not_met / fail.
    const ytZeroClickVideo = {
      ...googleVideoCamp,
      id: 'gads_9012349',
      spend: 1_500_000,
      impressions: 25_000,
      clicks: 0,
      ctr: 0,
      cpc: 0,
    };
    const demandGenZeroClick = { ...ytZeroClickVideo, id: 'gads_9012350', objective: 'DEMAND_GEN' };
    const displayZeroClick = { ...ytZeroClickVideo, id: 'gads_9012351', objective: 'DISPLAY' };
    const searchZeroClick = { ...ytZeroClickVideo, id: 'gads_9012352', objective: 'SEARCH' };
    expect(evaluateCampaignKpi(ytZeroClickVideo, undefined, cfg).status).toBe('insufficient_data');
    expect(evaluateCampaignKpi(demandGenZeroClick, undefined, cfg).status).toBe('insufficient_data');
    expect(evaluateCampaignKpi(displayZeroClick, undefined, cfg).status).toBe('insufficient_data');
    expect(evaluateCampaignKpi(searchZeroClick, undefined, cfg).status).toBe('not_met');

    const ytZeroOverview: AdsOverviewPayload = {
      ...googleOverview,
      campaigns: [ytZeroClickVideo],
    };
    const ytZeroDiag = diagnoseAdsSnapshot(ytZeroOverview, [], cfg);
    expect(ytZeroDiag.accountSummary.counts.not_met).toBe(0);
    expect(ytZeroDiag.findings.find((f) => f.layer === 'creative_attention')?.state).toBe('unknown');
    // Watchdog anti-spam: hygiene drafts must be 'medium' priority so healthy Google accounts never trigger 3h OS alert spam
    expect(ytZeroDiag.draftActions.every((d) => d.priority === 'medium')).toBe(true);

    // F6: shared effective platform resolver stays consistent across callers
    expect(resolveEffectiveAdsPlatform('all', [googleVideoCamp])).toBe('youtube_ads');
    expect(resolveEffectiveAdsPlatform('youtube_ads', [])).toBe('youtube_ads');
    expect(resolveEffectiveAdsPlatform('all', [googleVideoCamp, tiktokCamp])).toBe('all');

    // F7: resolveGoogleChannelType falls back from 'UNKNOWN' to objective & does not mislabel SMART/LOCAL as SHOPPING
    expect(resolveGoogleChannelType({ provider: 'youtube_ads', channelType: 'UNKNOWN', objective: 'VIDEO' })).toBe('VIDEO');
    expect(resolveGoogleChannelType({ provider: 'youtube_ads', channelType: null, objective: 'SMART' })).toBe('UNKNOWN');
    expect(resolveGoogleChannelType({ provider: 'youtube_ads', channelType: null, objective: 'LOCAL' })).toBe('UNKNOWN');
    expect(resolveGoogleChannelType({ provider: 'youtube_ads', channelType: null, objective: 'SHOPPING' })).toBe('SHOPPING');
  });

  it('Phase 1 Google Ads v26 diagnostics: evaluates YouTube View Rate/Quartiles, Search IS Budget vs Rank Lost, keeps PMax not_applicable, and enriches LLM prompt JSON', () => {
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const weakYouTubeCamp = {
      id: 'gads_yt_weak',
      adAccountId: 'gads_1317776474',
      adAccountName: 'Google Ads 1317776474',
      provider: 'youtube_ads' as const,
      channelType: 'VIDEO' as const,
      biddingStrategyType: 'TARGET_CPV',
      name: 'Video yếu Hook 5s',
      status: 'ACTIVE',
      effectiveStatus: 'ACTIVE',
      objective: 'VIDEO',
      dailyBudget: 400_000,
      lifetimeBudget: null,
      pageId: null,
      pageName: null,
      spend: 1_200_000,
      impressions: 30_000,
      clicks: 90,
      reach: 0,
      ctr: 0.3,
      cpc: 13_333,
      cpm: 40_000,
      frequency: 0,
      messagingConversations: 0,
      costPerMessagingConversation: null,
      conversions: 0,
      conversionsValue: 0,
      costPerConversion: null,
      videoTrueViewViews: 3_300,
      videoTrueViewViewRate: 11.0,
      averageCpv: 364,
      videoQuartileP25Rate: 21.0,
      videoQuartileP50Rate: 11.5,
      videoQuartileP75Rate: 6.2,
      videoQuartileP100Rate: 3.1,
      health: 'good' as const,
      healthReasons: [],
    };
    const strongYouTubeCamp = {
      ...weakYouTubeCamp,
      id: 'gads_yt_strong',
      name: 'Video mạnh Hook 5s',
      videoTrueViewViews: 9_600,
      videoTrueViewViewRate: 32.0,
      averageCpv: 125,
      videoQuartileP25Rate: 54.0,
      videoQuartileP50Rate: 36.0,
      videoQuartileP75Rate: 24.0,
      videoQuartileP100Rate: 16.0,
    };
    const searchRankLostCamp = {
      ...weakYouTubeCamp,
      id: 'gads_search_1',
      channelType: 'SEARCH' as const,
      objective: 'SEARCH',
      name: 'Search Đồ Đồng',
      spend: 1_500_000,
      impressions: 8_000,
      clicks: 400,
      ctr: 5.0,
      cpc: 3_750,
      conversions: 15,
      conversionsValue: 45_000_000,
      costPerConversion: 100_000,
      videoTrueViewViews: 0,
      videoTrueViewViewRate: null,
      averageCpv: null,
      videoQuartileP25Rate: null,
      videoQuartileP50Rate: null,
      videoQuartileP75Rate: null,
      videoQuartileP100Rate: null,
      searchImpressionShare: 46.5,
      searchBudgetLostImpressionShare: 12.0,
      searchRankLostImpressionShare: 41.5,
    };
    const pmaxCamp = {
      ...searchRankLostCamp,
      id: 'gads_pmax_1',
      channelType: 'PERFORMANCE_MAX' as const,
      objective: 'PERFORMANCE_MAX',
      name: 'PMax Toàn Quốc',
      searchImpressionShare: null,
      searchBudgetLostImpressionShare: null,
      searchRankLostImpressionShare: null,
    };

    const mkOverview = (campaigns: AdsOverviewPayload['campaigns']): AdsOverviewPayload => ({
      workspaceId: '11111111-1111-4111-8111-111111111111',
      datePreset: 'last_7d',
      platform: 'youtube_ads',
      accountId: null,
      pageId: null,
      reportingCurrency: 'VND',
      syncedAt: '2026-12-04T12:00:00.000Z',
      cached: false,
      connectedProviders: ['youtube_ads'],
      blended: {
        spend: campaigns.reduce((s, c) => s + c.spend, 0),
        impressions: campaigns.reduce((s, c) => s + c.impressions, 0),
        clicks: campaigns.reduce((s, c) => s + c.clicks, 0),
        reach: 0,
        ctr: 1.5,
        cpc: 4_000,
        cpm: 50_000,
        messagingConversations: 0,
        costPerMessagingConversation: null,
        crmPhoneLeads: 0,
        costPerPhoneLead: null,
        phoneCaptureRate: null,
        crmDeposits: 0,
        costPerDeposit: null,
      },
      channels: [],
      accounts: [],
      pages: [],
      campaigns,
      daily: [],
    });

    // Weak YouTube View Rate (<15%) triggers Layer 1 fail with quartile numbers and zero executableAction
    const weakDiag = diagnoseAdsSnapshot(mkOverview([weakYouTubeCamp]), [], cfg);
    const weakL1 = weakDiag.findings.find((f) => f.layer === 'creative_attention');
    expect(weakL1?.state).toBe('fail');
    expect(`${weakL1?.title} ${weakL1?.observation}`).toContain('11.0%');
    expect(weakL1?.observation).toContain('P25 21.0%');
    expect(weakDiag.draftActions.every((d) => d.executableAction === null)).toBe(true);

    // Strong YouTube View Rate (>=25%) passes Layer 1
    const strongDiag = diagnoseAdsSnapshot(mkOverview([strongYouTubeCamp]), [], cfg);
    expect(strongDiag.findings.find((f) => f.layer === 'creative_attention')?.state).toBe('pass');

    // Search with high Rank Lost IS (>=30%) triggers Layer 2 fail; Layer 0 shows real Conversions & CPA
    const searchDiag = diagnoseAdsSnapshot(mkOverview([searchRankLostCamp]), [], cfg);
    const searchL0 = searchDiag.findings.find((f) => f.layer === 'tracking_attribution');
    const searchL2 = searchDiag.findings.find((f) => f.layer === 'auction_targeting');
    expect(searchL0?.observation).toContain('15');
    expect(`${searchL0?.diagnosis} ${searchL0?.recommendation}`).toContain('Primary Conversion');
    expect(searchL2?.state).toBe('fail');
    expect(`${searchL2?.title} ${searchL2?.observation}`).toContain('41.5%');

    // Performance Max keeps Layer 2 honestly not_applicable (no fake Search IS / QS)
    const pmaxDiag = diagnoseAdsSnapshot(mkOverview([pmaxCamp]), [], cfg);
    expect(pmaxDiag.findings.find((f) => f.layer === 'auction_targeting')?.state).toBe('not_applicable');

    // LLM prompt carries v26 metrics JSON cleanly
    const prompt = buildAdsOptimizerLlmPrompt({
      userPrompt: 'Phân tích video và search v26',
      scopeLabel: searchDiag.scopeLabel,
      overview: mkOverview([weakYouTubeCamp, searchRankLostCamp]),
      selectedCampaigns: [weakYouTubeCamp, searchRankLostCamp],
      accountSummary: searchDiag.accountSummary,
      findings: searchDiag.findings,
      draftActions: searchDiag.draftActions,
      skillsReferenceBlock: '### SKILL: google-youtube-ads-audit',
    });
    expect(prompt.userMessage).toContain('"videoTrueViewViews":3300');
    expect(prompt.userMessage).toContain('"quartilesPct":[21,11.5,6.2,3.1]');
    expect(prompt.userMessage).toContain('"searchIS":46.5,"budgetLostIS":12,"rankLostIS":41.5');
    expect(prompt.userMessage).toContain('"conversions":15');

    // R2 H1: YouTube VIDEO with views & 0 clicks evaluates Layer 1 via View Rate/Quartiles (NEVER Search Terms zero-click fail!)
    const ytZeroClickWithViews = {
      ...strongYouTubeCamp,
      id: 'gads_yt_zero_click_views',
      clicks: 0,
      ctr: 0,
      cpc: 0,
    };
    const ytZeroClickDiag = diagnoseAdsSnapshot(mkOverview([ytZeroClickWithViews]), [], cfg);
    const ytZeroL1 = ytZeroClickDiag.findings.find((f) => f.layer === 'creative_attention');
    expect(ytZeroL1?.state).toBe('pass');
    expect(ytZeroL1?.observation).toContain('9.600 lượt xem');
    expect(ytZeroL1?.title).not.toContain('Search/Shopping');

    // R2 M1: Search IS present (20%) with missing budgetLost/rankLost (both null OR only 1 split missing) MUST remain honest 'unknown';
    // only when BOTH budgetLost and rankLost are present & healthy does it pass.
    const searchPartialIs = {
      ...searchRankLostCamp,
      id: 'gads_search_partial_is',
      searchImpressionShare: 20.0,
      searchBudgetLostImpressionShare: null,
      searchRankLostImpressionShare: null,
    };
    const partialIsDiag = diagnoseAdsSnapshot(mkOverview([searchPartialIs]), [], cfg);
    const partialIsL2 = partialIsDiag.findings.find((f) => f.layer === 'auction_targeting');
    expect(partialIsL2?.state).toBe('unknown');
    expect(partialIsL2?.title).toContain('chưa đủ tách biệt');

    const oneSplitMissingDiag = diagnoseAdsSnapshot(mkOverview([{
      ...searchPartialIs,
      id: 'gads_search_one_split',
      searchImpressionShare: 45.0,
      searchBudgetLostImpressionShare: 10.0,
      searchRankLostImpressionShare: null,
    }]), [], cfg);
    expect(oneSplitMissingDiag.findings.find((f) => f.layer === 'auction_targeting')?.state).toBe('unknown');

    const symmetricSplitMissingDiag = diagnoseAdsSnapshot(mkOverview([{
      ...searchPartialIs,
      id: 'gads_search_sym_split',
      searchImpressionShare: 45.0,
      searchBudgetLostImpressionShare: null,
      searchRankLostImpressionShare: 10.0,
    }]), [], cfg);
    expect(symmetricSplitMissingDiag.findings.find((f) => f.layer === 'auction_targeting')?.state).toBe('unknown');

    const healthySplitsDiag = diagnoseAdsSnapshot(mkOverview([{
      ...searchPartialIs,
      id: 'gads_search_healthy_is',
      searchImpressionShare: 78.0,
      searchBudgetLostImpressionShare: 10.0,
      searchRankLostImpressionShare: 12.0,
    }]), [], cfg);
    expect(healthySplitsDiag.findings.find((f) => f.layer === 'auction_targeting')?.state).toBe('pass');
  });

  it('triggers high-unattributed gating at >=40% (and suppresses Layer 3 weakFunnelPages) without triggering at 39.9% or 0 CRM leads', () => {
    const baseOverview = buildRealisticOverview();
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');

    // Exact 40.0% unattributed -> incomplete attribution: phoneCir insufficient_data, Layer 0 & Layer 3 unknown, zero draft-funnel cards
    const at40Overview: AdsOverviewPayload = {
      ...baseOverview,
      blended: {
        ...baseOverview.blended,
        crmPhoneLeads: 100,
        attributedCrmPhoneLeads: 60,
        unattributedCrmPhoneLeads: 40,
      },
    };
    const at40Diag = diagnoseAdsSnapshot(at40Overview, [], cfg);
    expect(at40Diag.accountSummary.unattributedRatioPct).toBe(40);
    expect(at40Diag.accountSummary.phoneCir.overallStatus).toBe('insufficient_data');
    expect(at40Diag.findings.find((f) => f.layer === 'tracking_attribution')?.state).toBe('unknown');
    expect(at40Diag.findings.find((f) => f.layer === 'messenger_crm_funnel')?.state).toBe('unknown');
    expect(at40Diag.draftActions.some((c) => c.id.startsWith('draft-funnel-'))).toBe(false);

    // 39.9% unattributed -> below threshold, Layer 3 isolates weak Page Đông Thờ Hồng Hưng (17.7% < 22%)
    const below40Overview: AdsOverviewPayload = {
      ...baseOverview,
      blended: {
        ...baseOverview.blended,
        crmPhoneLeads: 1000,
        attributedCrmPhoneLeads: 601,
        unattributedCrmPhoneLeads: 399,
      },
    };
    const below40Diag = diagnoseAdsSnapshot(below40Overview, [], cfg);
    expect(below40Diag.accountSummary.unattributedRatioPct).toBe(39.9);
    expect(below40Diag.findings.find((f) => f.layer === 'messenger_crm_funnel')?.state).toBe('fail');
    expect(below40Diag.draftActions.some((c) => c.id === 'draft-funnel-100001')).toBe(true);

    // 0 CRM leads -> unattributedRatioPct is null and Layer 0 does not mention unattributed SĐT
    const zeroLeadsOverview: AdsOverviewPayload = {
      ...baseOverview,
      blended: {
        ...baseOverview.blended,
        crmPhoneLeads: 0,
        attributedCrmPhoneLeads: 0,
        unattributedCrmPhoneLeads: 0,
      },
    };
    const zeroLeadsDiag = diagnoseAdsSnapshot(zeroLeadsOverview, [], cfg);
    expect(zeroLeadsDiag.accountSummary.unattributedRatioPct).toBeNull();
    expect(zeroLeadsDiag.findings.find((f) => f.layer === 'tracking_attribution')?.observation ?? '').not.toContain('chưa gắn nguồn Ads');
  });

  it('retains real low and negative Pancake observed gross margin [-100, 95] with warning, and rejects >95%', () => {
    const overview = buildRealisticOverview();
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const nowMs = Date.parse('2026-12-01T09:20:00.000Z');
    const baseSnap = {
      shopId: '6036602',
      shopName: 'Xưởng Đồng Đại Long',
      datePreset: 'last_7d' as const,
      syncedAt: '2026-12-01T09:10:00.000Z',
      totalOrdersFetched: 20,
      truncated: false,
      confirmedOrders: 20,
      deliveredOrders: 15,
      returningOrReturnedOrders: 1,
      canceledOrders: 0,
      grossRevenueVnd: 100_000_000,
      deliveredRevenueVnd: 75_000_000,
      totalCogsVnd: 97_000_000,
      cogsCoveredOrders: 20,
      avgOrderValueVnd: 5_000_000,
      observedReturnRatePct: 5,
      observedGrossMarginPct: 3,
    };

    const lowMarginEcon = computeAdsUnitEconomics(overview, cfg.economics, baseSnap, nowMs);
    expect(lowMarginEcon.assumptions.some((a) => a.includes('Biên gộp 3%'))).toBe(true);
    expect(lowMarginEcon.assumptions.some((a) => a.includes('< 5%'))).toBe(true);

    const negMarginEcon = computeAdsUnitEconomics(
      overview,
      cfg.economics,
      { ...baseSnap, observedGrossMarginPct: -10 },
      nowMs,
    );
    expect(negMarginEcon.assumptions.some((a) => a.includes('Biên gộp -10%'))).toBe(true);
    expect(negMarginEcon.assumptions.some((a) => a.includes('< 5%'))).toBe(true);
    expect(negMarginEcon.netContributionMarginPct).not.toBeNull();
    expect(negMarginEcon.netContributionMarginPct!).toBeLessThan(0);
    expect(negMarginEcon.breakEvenRoas).toBeNull();

    const over95Econ = computeAdsUnitEconomics(
      overview,
      cfg.economics,
      { ...baseSnap, observedGrossMarginPct: 96 },
      nowMs,
    );
    expect(over95Econ.assumptions.some((a) => a.includes(`Biên gộp ${cfg.economics.grossMarginPct}%`))).toBe(true);
    expect(over95Econ.assumptions.some((a) => a.includes('-100% đến 95%'))).toBe(true);
  });

  it('closes F1, F6, F8, F12: never flags Google/TikTok/FB non-messaging campaigns as not_met on msgs=0, skips pageId requirement for non-FB, and aligns pause narrative with executableAction', () => {
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const mixedOverview: AdsOverviewPayload = {
      ...buildRealisticOverview(),
      connectedProviders: ['facebook_ads', 'youtube_ads', 'tiktok_ads'],
      pages: [],
      blended: {
        ...buildRealisticOverview().blended,
        spend: 4_500_000,
        messagingConversations: 0,
        costPerMessagingConversation: null,
        crmPhoneLeads: 0,
        attributedCrmPhoneLeads: 0,
        unattributedCrmPhoneLeads: 0,
      },
      campaigns: [
        {
          id: 'gads_12013132306',
          adAccountId: 'gads_1317776474',
          adAccountName: 'Google Ads Main',
          provider: 'youtube_ads',
          name: 'Google Search Brand',
          status: 'ACTIVE',
          effectiveStatus: 'ACTIVE',
          objective: 'SEARCH',
          dailyBudget: 500_000,
          lifetimeBudget: null,
          pageId: null,
          pageName: null,
          currency: 'VND',
          spend: 1_500_000,
          impressions: 20_000,
          clicks: 900,
          reach: 15_000,
          ctr: 4.5,
          cpc: 1_666,
          cpm: 75_000,
          frequency: 1.3,
          messagingConversations: 0,
          costPerMessagingConversation: null,
          health: 'good',
          healthReasons: [],
        },
        {
          id: 'tt_9876543210',
          adAccountId: 'tt_7123456789',
          adAccountName: 'TikTok Main',
          provider: 'tiktok_ads',
          name: 'TikTok Spark Video',
          status: 'ACTIVE',
          effectiveStatus: 'ACTIVE',
          objective: 'WEB_CONVERSIONS',
          dailyBudget: 400_000,
          lifetimeBudget: null,
          pageId: null,
          pageName: null,
          currency: 'VND',
          spend: 1_500_000,
          impressions: 50_000,
          clicks: 1_200,
          reach: 40_000,
          ctr: 2.4,
          cpc: 1_250,
          cpm: 30_000,
          frequency: 1.25,
          messagingConversations: 0,
          costPerMessagingConversation: null,
          health: 'good',
          healthReasons: [],
        },
        {
          id: '120249171716680999',
          adAccountId: 'act_111111111',
          adAccountName: 'Meta Sales',
          provider: 'facebook_ads',
          name: 'FB Website Conversions',
          status: 'ACTIVE',
          effectiveStatus: 'ACTIVE',
          objective: 'OUTCOME_SALES',
          dailyBudget: 600_000,
          lifetimeBudget: null,
          pageId: '1001',
          pageName: 'Page Main',
          currency: 'VND',
          spend: 1_500_000,
          impressions: 25_000,
          clicks: 750,
          reach: 20_000,
          ctr: 3.0,
          cpc: 2_000,
          cpm: 60_000,
          frequency: 1.25,
          messagingConversations: 0,
          costPerMessagingConversation: null,
          health: 'good',
          healthReasons: [],
        },
      ],
    };

    const diag = diagnoseAdsSnapshot(mixedOverview, [], cfg, Date.parse('2026-12-02T03:05:00.000Z'));
    // F1: None of Google, TikTok, or FB OUTCOME_SALES are flagged not_met or given executable cut/pause proposals
    expect(diag.accountSummary.counts.not_met).toBe(0);
    expect(diag.accountSummary.evaluationsById['gads_12013132306']?.status).toBe('insufficient_data');
    expect(diag.accountSummary.evaluationsById['tt_9876543210']?.status).toBe('insufficient_data');
    expect(diag.accountSummary.evaluationsById['120249171716680999']?.status).toBe('insufficient_data');
    expect(diag.draftActions.some((d) => Boolean(d.executableAction))).toBe(false);

    // F6: Google/TikTok campaigns without pageId are NOT listed as unmapped Facebook Pages
    const trackingFinding = diag.findings.find((f) => f.layer === 'tracking_attribution');
    expect(trackingFinding?.affectedCampaignIds).toEqual([]);
    expect(trackingFinding?.observation).not.toContain('chưa gán Page');

    // F8: Narrative matches executableAction on BOTH dailyBudget present (-20%) and dailyBudget null (pause)
    const baseOverview = buildRealisticOverview();
    const budgetDiag = diagnoseAdsSnapshot(baseOverview, [], cfg, Date.parse('2026-12-02T03:05:00.000Z'));
    const budgetCard = budgetDiag.draftActions.find((d) => d.executableAction?.action === 'update_daily_budget');
    expect(budgetCard?.proposedChange).toContain('Giảm ngân sách ngày 20%');
    expect(budgetCard?.learningPhaseRisk).toBe('low');

    const pauseOverview: AdsOverviewPayload = {
      ...baseOverview,
      campaigns: baseOverview.campaigns.map((c) => ({ ...c, dailyBudget: null })),
    };
    const pauseDiag = diagnoseAdsSnapshot(pauseOverview, [], cfg, Date.parse('2026-12-02T03:05:00.000Z'));
    const pauseCard = pauseDiag.draftActions.find((d) => d.executableAction?.action === 'pause_campaign');
    expect(pauseCard?.proposedChange).toContain('Tạm dừng chiến dịch');
    expect(pauseCard?.proposedChange).not.toContain('15-20%');
    expect(pauseCard?.learningPhaseRisk).toBe('high');

    // F12: No stale/overpromising copy remains
    const allCopy = JSON.stringify({ findings: budgetDiag.findings, drafts: budgetDiag.draftActions });
    expect(allCopy).not.toContain('AI Sales Coach');
    expect(allCopy).not.toContain('Persona P4');
    expect(allCopy).not.toContain('chờ Pha 2 nối Pancake POS');
    expect(allCopy).not.toContain('ad_id/ctwa_clid');
  });

  it('closes R1 H1, H2, M1, M2, M3, M4: strict messaging classification (OUTCOME_ENGAGEMENT/POST_ENGAGEMENT/null at msgs=0 + incidental msgs on OUTCOME_SALES), immature today/early-month return rate gate in live economics, no double FX sort, and no pause on frequency-only red flag', () => {
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const nowMs = Date.parse('2026-12-02T03:05:00.000Z'); // Dec 2 VN -> day 2 of month (< codMaturityDays=6)

    // H1 & M3: OUTCOME_ENGAGEMENT (0 msgs), POST_ENGAGEMENT (0 msgs), null (0 msgs), and OUTCOME_SALES (2 stray msgs)
    // must NEVER get not_met or any executableAction!
    const h1Overview: AdsOverviewPayload = {
      ...buildRealisticOverview(),
      pages: [],
      campaigns: [
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000101',
          objective: 'OUTCOME_ENGAGEMENT',
          spend: 1_500_000,
          messagingConversations: 0,
          costPerMessagingConversation: null,
          frequency: 1.5,
        },
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000102',
          objective: 'POST_ENGAGEMENT',
          spend: 1_500_000,
          messagingConversations: 0,
          costPerMessagingConversation: null,
          frequency: 1.5,
        },
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000103',
          objective: null,
          spend: 1_500_000,
          messagingConversations: 0,
          costPerMessagingConversation: null,
          frequency: 1.5,
        },
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000104',
          objective: 'OUTCOME_SALES',
          spend: 2_000_000,
          messagingConversations: 2, // M3: stray incidental messages must NOT trigger Cost-per-Message red flag
          costPerMessagingConversation: 1_000_000,
          frequency: 1.5,
        },
      ],
    };
    const h1Diag = diagnoseAdsSnapshot(h1Overview, [], cfg, nowMs);
    expect(h1Diag.accountSummary.counts.not_met).toBe(0);
    expect(h1Diag.draftActions.some((d) => Boolean(d.executableAction))).toBe(false);

    // M2: Frequency-only red flag (healthy Cost-per-Message, Freq 3.5 >= 3.0) MUST NOT generate pause/cut executableAction
    const freqOnlyOverview: AdsOverviewPayload = {
      ...buildRealisticOverview(),
      pages: [],
      campaigns: [
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000201',
          objective: 'MESSAGES',
          dailyBudget: null,
          spend: 1_000_000,
          impressions: 20_000,
          clicks: 400,
          ctr: 2.0,
          messagingConversations: 25,
          costPerMessagingConversation: 40_000, // well within 50k target!
          frequency: 3.6, // triggers frequency red flag ONLY
        },
      ],
    };
    const freqDiag = diagnoseAdsSnapshot(freqOnlyOverview, [], cfg, nowMs);
    expect(freqDiag.accountSummary.evaluationsById['100000201']?.status).toBe('not_met');
    expect(freqDiag.accountSummary.evaluationsById['100000201']?.costPerMessageRedFlag).toBe(false);
    expect(freqDiag.draftActions.some((d) => Boolean(d.executableAction))).toBe(false);

    // H2 & M4: Immature `today` Pancake snapshot with 0% returns MUST keep configured returnRatePct (not lift blendedPoas or unlock scale!)
    const immatureCfg = {
      ...cfg,
      economics: {
        ...cfg.economics,
        grossMarginPct: 28,
        salesCommissionPct: 8,
        taxAndPaymentFeePct: 5,
        returnRatePct: 35, // high configured return rate makes net margin unprofitable when applied
        shippingAndCodFeePerOrderVnd: 50_000,
        returnCostPerOrderVnd: 60_000,
        codMaturityDays: 6,
      },
      pancakeSnapshotsByPreset: {
        today: {
          shopId: '6036602',
          shopName: 'Xưởng Đồng',
          datePreset: 'today' as const,
          syncedAt: '2026-12-02T03:00:00.000Z',
          totalOrdersFetched: 4,
          truncated: false,
          confirmedOrders: 4,
          deliveredOrders: 0, // zero delivered yet on today
          returningOrReturnedOrders: 0,
          canceledOrders: 0,
          grossRevenueVnd: 12_000_000,
          deliveredRevenueVnd: 0,
          totalCogsVnd: 8_640_000,
          cogsCoveredOrders: 4,
          avgOrderValueVnd: 3_000_000,
          observedReturnRatePct: 0, // immature ~0% return rate
          observedGrossMarginPct: 28,
        },
      },
    };
    const todayOverview: AdsOverviewPayload = {
      ...buildRealisticOverview(),
      platform: 'all',
      datePreset: 'today',
      syncedAt: '2026-12-02T03:00:00.000Z',
      blended: { ...buildRealisticOverview().blended, spend: 1_500_000 },
    };
    const todayDiag = diagnoseAdsSnapshot(todayOverview, [], immatureCfg, nowMs);
    // With configured 35% return rate retained (instead of immature 0%), blendedPoas stays < 1.0x and blocks scale/enable drafts!
    expect(todayDiag.accountSummary.economics.assumptions.some((a) => a.includes('chưa đủ độ chín COD'))).toBe(true);
    expect(todayDiag.accountSummary.economics.blendedPoas).not.toBeNull();
    expect(todayDiag.accountSummary.economics.blendedPoas!).toBeLessThan(1.0);
    expect(todayDiag.draftActions.some((d) => d.executableAction?.action === 'enable_campaign')).toBe(false);
    expect(todayDiag.draftActions.some((d) => d.id.startsWith('draft-scale-'))).toBe(false);

    // M4: `this_month` on Dec 2 (2 elapsed days < 6 codMaturityDays) is immature; on Dec 10 (10 >= 6) is mature
    const earlyMonthEcon = computeAdsUnitEconomics(
      { ...todayOverview, datePreset: 'this_month' },
      immatureCfg.economics,
      { ...immatureCfg.pancakeSnapshotsByPreset.today, datePreset: 'this_month' },
      Date.parse('2026-12-02T03:05:00.000Z'),
    );
    expect(earlyMonthEcon.assumptions.some((a) => a.includes('chưa đủ độ chín COD'))).toBe(true);

    // M1: Multi-currency reporting does NOT double-convert USD `camp.spend` (which is already in reportingCurrency VND)
    const m1Overview: AdsOverviewPayload = {
      ...buildRealisticOverview(),
      reportingCurrency: 'VND',
      fxRates: { USD: 25_000 },
      pages: [],
      campaigns: [
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000301',
          name: 'Bigger VND Spend Camp',
          currency: 'VND',
          objective: 'MESSAGES',
          spend: 5_000_000,
          messagingConversations: 20,
          costPerMessagingConversation: 250_000,
          ctr: 1.5,
          frequency: 1.5,
        },
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000302',
          name: 'Smaller USD-Origin Spend Camp',
          currency: 'USD', // already converted to VND in `spend`!
          objective: 'MESSAGES',
          spend: 1_000_000,
          messagingConversations: 5,
          costPerMessagingConversation: 200_000,
          ctr: 1.5,
          frequency: 1.5,
        },
      ],
    };
    const m1Diag = diagnoseAdsSnapshot(m1Overview, [], cfg, nowMs);
    const worstDraft = m1Diag.draftActions.find((d) => d.id.startsWith('draft-throttle-'));
    expect(worstDraft?.targetCampaignId).toBe('100000301');
  });

  it('closes R2-H1 & R2-L1: requires >=85% settled COD orders on last_7d before trusting observed return rate and scopes CTR-paradox finding to messaging campaigns', () => {
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const nowMs = Date.parse('2026-12-02T03:05:00.000Z');
    const economicsWithCod7 = {
      ...cfg.economics,
      grossMarginPct: 45,
      returnRatePct: 8,
      codMaturityDays: 7,
      avgOrderValueVnd: 1_000_000,
    };
    const immatureLast7dSnap = {
      shopId: '6036602',
      shopName: 'Xưởng Đồng',
      datePreset: 'last_7d' as const,
      syncedAt: '2026-12-02T03:00:00.000Z',
      totalOrdersFetched: 100,
      truncated: false,
      confirmedOrders: 100,
      deliveredOrders: 40,
      returningOrReturnedOrders: 2,
      canceledOrders: 0,
      grossRevenueVnd: 100_000_000,
      deliveredRevenueVnd: 40_000_000,
      totalCogsVnd: 55_000_000,
      cogsCoveredOrders: 100,
      avgOrderValueVnd: 1_000_000,
      observedReturnRatePct: 4.8,
      observedGrossMarginPct: 45,
    };
    const last7dOverview: AdsOverviewPayload = {
      ...buildRealisticOverview(),
      platform: 'all',
      datePreset: 'last_7d',
      syncedAt: '2026-12-02T03:00:00.000Z',
    };

    // R2-H1: 42/100 settled (42% < 85%) on last_7d (codMaturityDays=7) MUST NOT trust 4.8% observed return rate
    expect(isPancakeReturnRateMature(immatureLast7dSnap, 'last_7d', 7, nowMs)).toBe(false);
    const liveEcon = computeAdsUnitEconomics(last7dOverview, economicsWithCod7, immatureLast7dSnap, nowMs);
    const baselineEcon = computeAdsUnitEconomics(
      last7dOverview,
      economicsWithCod7,
      { ...immatureLast7dSnap, observedReturnRatePct: null },
      nowMs,
    );
    expect(liveEcon.netContributionMarginPct).toBe(baselineEcon.netContributionMarginPct);
    expect(liveEcon.breakEvenRoas).toBe(baselineEcon.breakEvenRoas);
    expect(liveEcon.assumptions.some((a) => a.includes('42% đơn đã chín') && a.includes('tỷ lệ hoàn cấu hình (8%)'))).toBe(true);
    expect(liveEcon.assumptions.some((a) => a.includes('tỷ lệ hoàn COD 8%'))).toBe(true);

    // Once >=85% of confirmed orders have settled (80 delivered + 5 returning = 85%), observed return rate IS accepted
    const matureLast7dSnap = {
      ...immatureLast7dSnap,
      deliveredOrders: 80,
      returningOrReturnedOrders: 5,
      observedReturnRatePct: 5.9,
    };
    expect(isPancakeReturnRateMature(matureLast7dSnap, 'last_7d', 7, nowMs)).toBe(true);
    const matureEcon = computeAdsUnitEconomics(last7dOverview, economicsWithCod7, matureLast7dSnap, nowMs);
    expect(matureEcon.assumptions.some((a) => a.includes('tỷ lệ hoàn COD 5.9%'))).toBe(true);

    // R2-L1: Non-messaging OUTCOME_SALES campaign with high CTR & 1 stray message must NOT emit CTR-paradox message finding
    const salesHighCtrOverview: AdsOverviewPayload = {
      ...buildRealisticOverview(),
      pages: [],
      campaigns: [
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000401',
          name: 'Sales High CTR',
          objective: 'OUTCOME_SALES',
          spend: 1_500_000,
          impressions: 20_000,
          clicks: 840,
          ctr: 4.2,
          frequency: 1.4,
          messagingConversations: 1,
          costPerMessagingConversation: 1_500_000,
        },
      ],
    };
    const salesDiag = diagnoseAdsSnapshot(salesHighCtrOverview, [], cfg, nowMs);
    const creativeFinding = salesDiag.findings.find((f) => f.layer === 'creative_attention');
    expect(creativeFinding?.title).not.toContain('Giá/Tin nhắn đắt');
    expect(creativeFinding?.state).toBe('pass');

    // P2-B: Layer 3 (messenger_crm_funnel) must emit 'unknown' instead of false 'pass' when 0 pages qualify for evaluation
    const emptyPagesOverview: AdsOverviewPayload = {
      ...buildRealisticOverview(),
      pages: [],
    };
    const diagEmptyPages = diagnoseAdsSnapshot(emptyPagesOverview, [], cfg, nowMs);
    const funnelEmpty = diagEmptyPages.findings.find((f) => f.layer === 'messenger_crm_funnel');
    expect(funnelEmpty?.state).toBe('unknown');

    const nullRatePagesOverview: AdsOverviewPayload = {
      ...buildRealisticOverview(),
      pages: buildRealisticOverview().pages.map((p) => ({
        ...p,
        messagingConversations: Math.max(0, cfg.kpi.minMessagesSample - 1),
        phoneCaptureRate: null,
      })),
    };
    const diagNullPages = diagnoseAdsSnapshot(nullRatePagesOverview, [], cfg, nowMs);
    const funnelNull = diagNullPages.findings.find((f) => f.layer === 'messenger_crm_funnel');
    expect(funnelNull?.state).toBe('unknown');

    const healthyPagesOverview: AdsOverviewPayload = {
      ...buildRealisticOverview(),
      blended: {
        ...buildRealisticOverview().blended,
        crmPhoneLeads: 10,
        attributedCrmPhoneLeads: 10,
        unattributedCrmPhoneLeads: 0,
      },
      pages: [
        {
          ...buildRealisticOverview().pages[0],
          messagingConversations: Math.max(cfg.kpi.minMessagesSample, 20),
          crmPhoneLeads: 10,
          phoneCaptureRate: Math.max(cfg.kpi.targetPhoneCaptureRatePct, 35),
        },
      ],
    };
    const diagHealthy = diagnoseAdsSnapshot(healthyPagesOverview, [], cfg, nowMs);
    const funnelHealthy = diagHealthy.findings.find((f) => f.layer === 'messenger_crm_funnel');
    expect(funnelHealthy?.state).toBe('pass');
  });

  it('closes R2-M1 & R3 INFO #2/#3/#4: classifies ODAX OUTCOME_ENGAGEMENT via optimizationGoal/destinationType, rejects delivered+returning > confirmed snapshots, dedupes COD maturity notes, and clamps live return rate at 80%', () => {
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const nowMs = Date.parse('2026-12-02T03:05:00.000Z');

    // R2-M1: ODAX OUTCOME_ENGAGEMENT optimizing for ThruPlay/ON_VIDEO with 2 stray messages MUST NOT get not_met or executable cut/pause!
    const r2m1Overview: AdsOverviewPayload = {
      ...buildRealisticOverview(),
      pages: [],
      campaigns: [
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000501',
          name: 'ODAX Video ThruPlay With Stray Msgs',
          objective: 'OUTCOME_ENGAGEMENT',
          optimizationGoal: 'THRUPLAY',
          destinationType: 'ON_VIDEO',
          spend: 2_000_000,
          impressions: 90_000,
          clicks: 2_800,
          ctr: 3.1,
          frequency: 1.5,
          messagingConversations: 2, // stray messages -> 1,000,000 VND/msg!
          costPerMessagingConversation: 1_000_000,
        },
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000502',
          name: 'ODAX Messenger Conversations 0 Msgs',
          objective: 'OUTCOME_ENGAGEMENT',
          optimizationGoal: 'CONVERSATIONS',
          destinationType: 'MESSENGER',
          spend: 1_200_000,
          impressions: 20_000,
          clicks: 400,
          ctr: 2.0,
          frequency: 1.5,
          messagingConversations: 0, // true Messenger campaign spending heavily with 0 msgs -> properly flagged not_met!
          costPerMessagingConversation: null,
        },
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000503',
          name: 'ODAX Unlisted Meta Enum With Stray Msgs',
          objective: 'OUTCOME_ENGAGEMENT',
          optimizationGoal: 'PROFILE_AND_PAGE_ENGAGEMENT', // unlisted non-messaging enum MUST fail closed!
          destinationType: 'FACEBOOK_PAGE',
          spend: 1_800_000,
          impressions: 50_000,
          clicks: 1_500,
          ctr: 3.0,
          frequency: 1.4,
          messagingConversations: 2,
          costPerMessagingConversation: 900_000,
        },
      ],
    };
    const r2m1Diag = diagnoseAdsSnapshot(r2m1Overview, [], cfg, nowMs);
    expect(r2m1Diag.accountSummary.evaluationsById['100000501']?.status).toBe('insufficient_data');
    expect(r2m1Diag.accountSummary.evaluationsById['100000501']?.reasons.some((r) => r.includes('THRUPLAY') && r.includes('ON_VIDEO'))).toBe(true);
    expect(r2m1Diag.draftActions.some((d) => d.targetCampaignId === '100000501' && Boolean(d.executableAction))).toBe(false);
    expect(r2m1Diag.accountSummary.evaluationsById['100000502']?.status).toBe('not_met');
    expect(r2m1Diag.accountSummary.evaluationsById['100000502']?.costPerMessageRedFlag).toBe(true);
    expect(r2m1Diag.draftActions.some((d) => d.targetCampaignId === '100000502' && Boolean(d.executableAction))).toBe(true);
    // M1: Unlisted Meta enum fails closed to insufficient_data (allowlist semantics), zero executableAction
    expect(r2m1Diag.accountSummary.evaluationsById['100000503']?.status).toBe('insufficient_data');
    expect(r2m1Diag.draftActions.some((d) => d.targetCampaignId === '100000503' && Boolean(d.executableAction))).toBe(false);

    // R3 INFO #2 + M2: validatePancakePosSnapshot rejects delivered + returning > confirmed,
    // while validateAdsOptimizerConfig drops invalid snapshots WITHOUT resetting owner's custom KPI/economics config!
    const malformedSnap = {
      shopId: '6036602',
      shopName: 'Bad Snap',
      datePreset: 'last_7d' as const,
      syncedAt: '2026-12-02T03:00:00.000Z',
      totalOrdersFetched: 100,
      truncated: false,
      confirmedOrders: 10,
      deliveredOrders: 8,
      returningOrReturnedOrders: 4, // 8 + 4 = 12 > 10 confirmed!
      canceledOrders: 0,
      grossRevenueVnd: 10_000_000,
      deliveredRevenueVnd: 8_000_000,
      totalCogsVnd: 5_000_000,
      cogsCoveredOrders: 10,
      avgOrderValueVnd: 1_000_000,
      observedReturnRatePct: 33.3,
      observedGrossMarginPct: 50,
    };
    expect(validatePancakePosSnapshot(malformedSnap)).toBeNull();
    const customCfg = {
      ...cfg,
      kpi: { ...cfg.kpi, targetCostPerMessageVnd: 77_000 },
      economics: { ...cfg.economics, returnRatePct: 14 },
      pancakeSync: malformedSnap,
      pancakeSnapshotsByPreset: { last_7d: malformedSnap },
    };
    const validatedWithBad = validateAdsOptimizerConfig(customCfg);
    expect(validatedWithBad).not.toBeNull();
    expect(validatedWithBad?.kpi.targetCostPerMessageVnd).toBe(77_000);
    expect(validatedWithBad?.economics.returnRatePct).toBe(14);
    expect(validatedWithBad?.pancakeSync).toBeNull();
    expect(validatedWithBad?.pancakeSnapshotsByPreset).toEqual({});

    // R3 INFO #3: Immature ratio on last_7d emits ONLY ONE COD-maturity assumption note (no duplicate second note)
    const last7dOv: AdsOverviewPayload = {
      ...buildRealisticOverview(),
      platform: 'all',
      datePreset: 'last_7d',
      syncedAt: '2026-12-02T03:00:00.000Z',
    };
    const dedupeEcon = computeAdsUnitEconomics(
      last7dOv,
      { ...cfg.economics, codMaturityDays: 7, returnRatePct: 8 },
      {
        ...malformedSnap,
        confirmedOrders: 100,
        deliveredOrders: 40,
        returningOrReturnedOrders: 2,
        deliveredRevenueVnd: 40_000_000,
        grossRevenueVnd: 100_000_000,
        cogsCoveredOrders: 100,
        observedReturnRatePct: 4.8,
      },
      nowMs,
    );
    const codMaturityNotes = dedupeEcon.assumptions.filter((a) => a.includes('độ trễ COD') || a.includes('cửa sổ độ trễ'));
    expect(codMaturityNotes).toHaveLength(1);

    // R3 INFO #4: Mature snapshot with >80% observed return rate is clamped to 80% matching applyToEconomics
    const extremeReturnEcon = computeAdsUnitEconomics(
      last7dOv,
      { ...cfg.economics, codMaturityDays: 5, returnRatePct: 8 },
      {
        ...malformedSnap,
        confirmedOrders: 100,
        deliveredOrders: 10,
        returningOrReturnedOrders: 90, // 100% settled, 90% return rate > 80% clamp
        deliveredRevenueVnd: 10_000_000,
        grossRevenueVnd: 100_000_000,
        cogsCoveredOrders: 100,
        observedReturnRatePct: 90,
      },
      nowMs,
    );
    expect(extremeReturnEcon.assumptions.some((a) => a.includes('tỷ lệ hoàn COD 80%'))).toBe(true);
    expect(extremeReturnEcon.assumptions.some((a) => a.includes('vượt trần mô hình 80%'))).toBe(true);
  });

  it('closes LOW-2 & LOW-5: prioritizes explicit Meta ad set messaging signals under OUTCOME_SALES/OUTCOME_LEADS and rejects cogsCoveredOrders > confirmedOrders', () => {
    const cfg = getDefaultAdsOptimizerConfig('messenger_lead_vn');
    const nowMs = Date.parse('2026-12-02T03:05:00.000Z');

    const overview: AdsOverviewPayload = {
      ...buildRealisticOverview(),
      pages: [],
      campaigns: [
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000701',
          name: 'VN Click-to-Messenger Under OUTCOME_SALES',
          objective: 'OUTCOME_SALES',
          optimizationGoal: 'CONVERSATIONS',
          destinationType: 'MESSENGER',
          spend: 1_200_000,
          impressions: 25_000,
          clicks: 500,
          ctr: 2.0,
          frequency: 1.4,
          messagingConversations: 0, // genuine Click-to-Messenger burning budget with 0 msgs -> not_met
          costPerMessagingConversation: null,
        },
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000702',
          name: 'VN Click-to-WhatsApp Under OUTCOME_LEADS',
          objective: 'OUTCOME_LEADS',
          optimizationGoal: 'CONVERSATIONS',
          destinationType: 'WHATSAPP',
          spend: 1_000_000,
          impressions: 22_000,
          clicks: 440,
          ctr: 2.0,
          frequency: 1.3,
          messagingConversations: 40, // 25,000 VND/msg <= 85% of target -> good
          costPerMessagingConversation: 25_000,
        },
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000703',
          name: 'Website Conversion OUTCOME_SALES With Stray Msgs',
          objective: 'OUTCOME_SALES',
          optimizationGoal: 'OFFSITE_CONVERSIONS',
          destinationType: 'WEBSITE',
          spend: 2_000_000,
          impressions: 60_000,
          clicks: 1_800,
          ctr: 3.0,
          frequency: 1.5,
          messagingConversations: 2,
          costPerMessagingConversation: 1_000_000,
        },
        {
          ...buildRealisticOverview().campaigns[0],
          id: '100000704',
          name: 'Legacy OUTCOME_SALES No AdSet Metadata With Stray Msgs',
          objective: 'OUTCOME_SALES',
          optimizationGoal: null,
          destinationType: null,
          spend: 2_000_000,
          impressions: 60_000,
          clicks: 1_800,
          ctr: 3.0,
          frequency: 1.5,
          messagingConversations: 2,
          costPerMessagingConversation: 1_000_000,
        },
      ],
    };

    const diag = diagnoseAdsSnapshot(overview, [], cfg, nowMs);
    expect(diag.accountSummary.evaluationsById['100000701']?.status).toBe('not_met');
    expect(diag.accountSummary.evaluationsById['100000701']?.costPerMessageRedFlag).toBe(true);
    expect(diag.draftActions.some((d) => d.targetCampaignId === '100000701' && Boolean(d.executableAction))).toBe(true);
    expect(diag.accountSummary.evaluationsById['100000702']?.status).toBe('good');
    expect(diag.accountSummary.evaluationsById['100000702']?.costPerMessageVnd).toBe(25_000);
    // Non-messaging ad set metadata AND absent metadata under OUTCOME_SALES stay fail-closed (M3)
    expect(diag.accountSummary.evaluationsById['100000703']?.status).toBe('insufficient_data');
    expect(diag.draftActions.some((d) => d.targetCampaignId === '100000703' && Boolean(d.executableAction))).toBe(false);
    expect(diag.accountSummary.evaluationsById['100000704']?.status).toBe('insufficient_data');
    expect(diag.draftActions.some((d) => d.targetCampaignId === '100000704' && Boolean(d.executableAction))).toBe(false);

    // LOW-5: cogsCoveredOrders > confirmedOrders MUST be rejected by validatePancakePosSnapshot
    // and dropped non-destructively by validateAdsOptimizerConfig.
    const badCogsSnap = {
      shopId: '6036602',
      shopName: 'Bad COGS Coverage Snap',
      datePreset: 'last_7d' as const,
      syncedAt: '2026-12-02T03:00:00.000Z',
      totalOrdersFetched: 20,
      truncated: false,
      confirmedOrders: 10,
      deliveredOrders: 8,
      returningOrReturnedOrders: 1,
      canceledOrders: 0,
      grossRevenueVnd: 10_000_000,
      deliveredRevenueVnd: 8_000_000,
      totalCogsVnd: 4_000_000,
      cogsCoveredOrders: 12, // > confirmedOrders (10)!
      avgOrderValueVnd: 1_000_000,
      observedReturnRatePct: 11.1,
      observedGrossMarginPct: 60,
    };
    expect(validatePancakePosSnapshot(badCogsSnap)).toBeNull();
    const preserved = validateAdsOptimizerConfig({
      ...cfg,
      kpi: { ...cfg.kpi, targetCostPerMessageVnd: 66_000 },
      pancakeSync: badCogsSnap,
      pancakeSnapshotsByPreset: { last_7d: badCogsSnap },
    });
    expect(preserved).not.toBeNull();
    expect(preserved?.kpi.targetCostPerMessageVnd).toBe(66_000);
    expect(preserved?.pancakeSync).toBeNull();
    expect(preserved?.pancakeSnapshotsByPreset).toEqual({});
  });
});
