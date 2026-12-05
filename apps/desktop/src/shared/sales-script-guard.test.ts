import { describe, expect, it } from 'vitest';
import type { CustomerCareCrmRow, CustomerCareFact } from './customer-care-types';
import {
  auditSalesScriptAgainstFacts,
  buildFallbackSalesCoachOutput,
  buildSalesCoachPrompt,
  parseSalesCoachModelOutput,
  prepareSalesCoachContext,
} from './sales-script-guard';
import { buildCustomerPortrait } from './customer-crm-enterprise';
import { distillAnonymizedSalesLessons } from './sales-outcome-distiller';

const FACTS: CustomerCareFact[] = [
  {
    id: 'fact-price-1',
    topic: 'price',
    text: 'Bộ đỉnh đồng cao 60cm giá niêm yết 12.5 triệu, bảo hành 10 năm màu đồng.',
    source: 'Bảng giá 2026',
    approvedAt: '2026-11-20T00:00:00Z',
  },
  {
    id: 'fact-policy-1',
    topic: 'policy',
    text: 'Kiểm tra hàng trước khi thanh toán, quay video thực tế tại xưởng.',
    source: 'Chính sách shop',
    approvedAt: '2026-11-20T00:00:00Z',
  },
];

function makeRow(overrides: Partial<CustomerCareCrmRow> = {}): CustomerCareCrmRow {
  return {
    leadId: 'lead-1',
    pageId: '105252511858057',
    customerName: 'Anh Minh',
    phone: '0912345678',
    zaloMentioned: true,
    leadStatus: 'new',
    phoneCapturedAt: '2026-11-26T08:00:00Z',
    lastMessageAt: '2026-11-26T09:00:00Z',
    recentMessages: [
      { text: 'Shop ơi bộ đỉnh 60cm cho nhà mới tháng sau nhập trạch giá sao? Gọi 0912 345 678 nhé', at: '2026-11-26T09:00:00Z' },
    ],
    profile: {
      stage: 'has_phone',
      ownerUserId: null,
      addressForm: 'anh',
      occasion: 'new_home',
      neededBy: null,
      productFactIds: ['fact-price-1'],
      nextStep: null,
      nextStepDueAt: null,
      lostReason: null,
      purchasedAt: null,
      note: null,
      salerId: null,
      careStep: 'step1_uncalled',
      callTries: 0,
      updatedAt: '2026-11-26T09:05:00Z',
      updatedBy: null,
    },
    ...overrides,
  };
}

describe('sales-script-guard (Slice B)', () => {
  it('allows approved fact prices/warranties while deterministically blocking ungrounded discounts, freeship, and fake prices', () => {
    const allowed = auditSalesScriptAgainstFacts(
      'Dạ bộ đỉnh đồng 60cm bên em giá 12.5 triệu và bảo hành 10 năm ạ.',
      FACTS,
    );
    expect(allowed.findings).toEqual([]);
    expect(allowed.sanitized).toContain('12.5 triệu');
    expect(allowed.sanitized).toContain('bảo hành 10 năm');

    const hallucinated = auditSalesScriptAgainstFacts(
      'Dạ em giảm 20% còn 9.5 triệu, freeship toàn quốc và bảo hành trọn đời, gọi em 0987 654 321 nhé!',
      FACTS,
    );
    const kinds = new Set(hallucinated.findings.map((f) => f.kind));
    expect(kinds.has('ungrounded_discount')).toBe(true);
    expect(kinds.has('ungrounded_price')).toBe(true);
    expect(kinds.has('ungrounded_shipping')).toBe(true);
    expect(kinds.has('ungrounded_warranty')).toBe(true);
    expect(kinds.has('pii_leak')).toBe(true);
    expect(hallucinated.sanitized).not.toContain('9.5 triệu');
    expect(hallucinated.sanitized).not.toContain('giảm 20%');
    expect(hallucinated.sanitized).not.toContain('freeship');
    expect(hallucinated.sanitized).not.toContain('trọn đời');
    expect(hallucinated.sanitized).not.toContain('0987 654 321');
  });

  it('masks raw customer phone in prompt, withholds unconsented persona, and drops hallucinated evidence quotes', () => {
    const row = makeRow();
    const { prompt } = prepareSalesCoachContext(
      row,
      [{ id: 'fact-price-1', label: 'Bộ đỉnh đồng 60cm' }],
      FACTS,
      [{ id: 'kn-1', kind: 'lesson', topicKey: 'sales-playbook:p1', title: 'Gửi video tại xưởng', summary: 'Luôn gửi video quay thật trước khi chốt giá.' }],
      false,
      Date.parse('2026-11-26T10:00:00Z'),
    );

    expect(prompt.userPrompt).not.toContain('0912 345 678');
    expect(prompt.userPrompt).not.toContain('0912345678');
    expect(prompt.userPrompt).toContain('chưa có đồng ý');
    expect(prompt.userPrompt).toContain('Gửi video tại xưởng');

    const parsed = parseSalesCoachModelOutput({
      rawReply: JSON.stringify({
        buyerDiagnosis: 'Khách cần bộ đỉnh đồng 60cm cho dịp nhà mới.',
        evidenceQuotes: ['nhà mới tháng sau nhập trạch', 'câu bịa không hề có trong tin nhắn'],
        objectionStrategy: 'Gửi video quay thật tại xưởng trước khi báo giá.',
        scripts: {
          zalo: 'Dạ chào anh, em gửi anh mẫu bộ đỉnh 60cm giá 12.5 triệu bảo hành 10 năm nhé ạ.',
          call: 'Dạ em chào anh, em gọi tư vấn bộ đỉnh đồng 60cm cho nhà mới, tặng thêm giảm 15% ạ.',
          messenger: 'Dạ em đã nhận số, em nhắn Zalo gửi video thực tế tại xưởng cho anh ngay ạ.',
        },
        nextBestAction: 'Nhắn Zalo gửi video quay cận cảnh bộ đỉnh 60cm',
      }),
      maskedCorpus: prompt.maskedCorpus,
      approvedFacts: FACTS,
      vaultPlaybooks: [{ id: 'kn-1', kind: 'lesson', topicKey: 'sales-playbook:p1', title: 'Gửi video tại xưởng', summary: 'Luôn gửi video quay thật.' }],
    });

    expect(parsed).not.toBeNull();
    expect(parsed!.evidenceQuotes).toEqual(['nhà mới tháng sau nhập trạch']);
    expect(parsed!.factGuardPassed).toBe(false);
    expect(parsed!.scripts.call).not.toContain('giảm 15%');
    expect(parsed!.scripts.call).toContain('[theo chính sách ưu đãi hiện hành của shop]');
    expect(parsed!.scripts.zalo).toContain('12.5 triệu');
  });

  it('builds prompt cleanly when row has zero approved facts', () => {
    const row = makeRow();
    const { portrait } = prepareSalesCoachContext(row, [], [], [], false);
    const p = buildSalesCoachPrompt({ row, portrait, approvedFacts: [], vaultPlaybooks: [] });
    expect(p.userPrompt).toContain('Chưa có Shop Facts');
  });

  it('catches multi-dot Vietnamese currency (15.000.000đ / ₫) and Unicode discount phrases accurately', () => {
    const res = auditSalesScriptAgainstFacts(
      'Dạ bộ này giá 15.000.000đ, hôm nay shop khuyến mãi thêm 10% và bớt riêng 500.000₫ cho anh nhé!',
      FACTS,
    );
    const kinds = res.findings.map((f) => f.kind);
    expect(kinds).toContain('ungrounded_price');
    expect(kinds).toContain('ungrounded_discount');
    expect(res.sanitized).not.toContain('15.000.000đ');
    expect(res.sanitized).not.toContain('10%');
    expect(res.sanitized).not.toContain('500.000₫');

    const approvedVnd = auditSalesScriptAgainstFacts(
      'Dạ bộ đỉnh cao 60cm giá niêm yết 15.000.000đ đúng theo bảng giá shop ạ.',
      [...FACTS, { topic: 'price', text: 'Bộ đỉnh 60cm giá niêm yết 15.000.000 đ' }],
    );
    expect(approvedVnd.findings).toEqual([]);
    expect(approvedVnd.sanitized).toContain('15.000.000đ');
  });

  it('injects Order-Layer objectionCodes into prompt/fallback and distills recurring objections with 0% PII', () => {
    const withObjections = makeRow({
      identity: {
        version: '2026-12-05T00:00:00Z',
        lastRunAt: '2026-12-05T00:00:00Z',
        consent: { state: 'unknown', at: null, noMarketing: false, canAsk: false },
        occasion: null,
        timeline: null,
        productFactIds: null,
        objectionCodes: {
          value: ['price_hesitation', 'need_family_approval'],
          confidence: 'high',
          kind: 'stated',
          source: 'ai',
          status: 'suggested',
          updatedAt: '2026-12-05T00:00:00Z',
          evidence: [{ source: 'customer', at: '2026-12-05T00:00:00Z', quote: 'giá hơi cao để em hỏi vợ' }],
        },
        addressForm: null,
        ageBand: null,
        family: null,
        interests: null,
        persona: null,
      },
    });
    const portrait = buildCustomerPortrait(withObjections, [], Date.parse('2026-12-05T00:00:00Z'), { identityEnabled: true });
    const prompt = buildSalesCoachPrompt({ row: withObjections, portrait, approvedFacts: FACTS, vaultPlaybooks: [] });
    expect(prompt.userPrompt).toContain('Ngại giá / xin bớt');
    expect(prompt.userPrompt).toContain('Cần hỏi ý kiến gia đình');
    expect(prompt.userPrompt).not.toContain('0912345678');

    const fb = buildFallbackSalesCoachOutput(withObjections, portrait, [], []);
    expect(fb.objectionStrategy).toContain('Ngại giá / xin bớt');

    const cohort = [1, 2, 3].map((i) => ({ ...withObjections, leadId: `lead-obj-${i}` }));
    const lessons = distillAnonymizedSalesLessons(cohort, { minSampleCount: 3, identityEnabled: true });
    expect(lessons.some((l) => l.topicKey === 'sales-objection:price_hesitation')).toBe(true);
    expect(lessons.some((l) => l.topicKey === 'sales-objection:need_family_approval')).toBe(true);
    for (const l of lessons) {
      expect(l.summary).not.toContain('0912345678');
      expect(l.summary).not.toContain('Anh Minh');
    }

    // Low-confidence & rejected objectionCodes must NEVER be shown, injected, or distilled (R2-B P2-3)
    const lowConf = makeRow({
      identity: {
        ...withObjections.identity!,
        objectionCodes: {
          ...withObjections.identity!.objectionCodes!,
          confidence: 'low',
        },
      },
    });
    const lowPrompt = buildSalesCoachPrompt({ row: lowConf, portrait, approvedFacts: FACTS, vaultPlaybooks: [] });
    expect(lowPrompt.userPrompt).not.toContain('Ngại giá / xin bớt');
    const lowCohort = [1, 2, 3].map((i) => ({ ...lowConf, leadId: `lead-low-${i}` }));
    expect(distillAnonymizedSalesLessons(lowCohort, { minSampleCount: 3, identityEnabled: true }).some(
      (l) => l.topicKey.startsWith('sales-objection:'),
    )).toBe(false);
  });

  it('catches Vietnamese discount, shorthand/dong price, percentage, BH/len toi/reversed/vinh vien warranty, shipping, and gift claims (R2-B+R3 P1-1) plus audits fallback & buyerDiagnosis/nextBestAction', () => {
    const cases: Array<[string, string, string]> = [
      ['Dạ shop giảm giá 10% cho anh hôm nay ạ.', 'ungrounded_discount', '10%'],
      ['Dạ bên em giảm 10 phần trăm cho khách đặt sớm.', 'ungrounded_discount', '10 phần trăm'],
      ['Chiết khấu thêm 15 phần trăm khi đặt 2 bộ.', 'ungrounded_discount', '15 phần trăm'],
      ['Hỗ trợ trả góp 0% qua thẻ tín dụng ạ.', 'ungrounded_discount', '0%'],
      ['Bộ này bên em báo giá 15tr5 anh nhé.', 'ungrounded_price', '15tr5'],
      ['Bộ này giá 15.000.000 đồng anh ạ.', 'ungrounded_price', '15.000.000 đồng'],
      ['Gia 15.000.000 dong cho bo nay.', 'ungrounded_price', '15.000.000 dong'],
      ['Shop giảm thêm 500.000 đồng hôm nay.', 'ungrounded_discount', '500.000 đồng'],
      ['Cam kết BH 5 năm cho anh yên tâm.', 'ungrounded_warranty', 'BH 5 năm'],
      ['Sản phẩm bảo hành lên tới 5 năm ạ.', 'ungrounded_warranty', 'lên tới 5 năm'],
      ['Bao hanh len toi 5 nam toan quoc.', 'ungrounded_warranty', 'len toi 5 nam'],
      ['Sản phẩm bảo hành chính hãng 5 năm.', 'ungrounded_warranty', 'chính hãng 5 năm'],
      ['Bảo hành sản phẩm tận 3 năm cho anh.', 'ungrounded_warranty', 'tận 3 năm'],
      ['Sản phẩm có 5 năm bảo hành chính hãng.', 'ungrounded_warranty', '5 năm bảo hành'],
      ['Sản phẩm được bảo hành vĩnh viễn toàn quốc.', 'ungrounded_warranty', 'vĩnh viễn'],
      ['Shop hỗ trợ giao hàng miễn phí tận nhà.', 'ungrounded_shipping', 'giao hàng miễn phí'],
      ['Ship miễn phí toàn quốc cho đơn này.', 'ungrounded_shipping', 'Ship miễn phí'],
      ['Miễn phí giao tận nơi trong nội thành.', 'ungrounded_shipping', 'Miễn phí giao'],
      ['Ben em giao hang mien phi va bao ship toan quoc.', 'ungrounded_shipping', 'bao ship'],
      ['Đặt hôm nay shop tặng kèm lư đốt trầm ạ.', 'ungrounded_discount', 'tặng kèm'],
      ['Shop tặng 1 bộ ấm chén khi đặt hôm nay.', 'ungrounded_discount', 'tặng 1'],
      ['Khách chốt sớm sẽ tặng bình hoa đồng.', 'ungrounded_discount', 'sẽ tặng'],
      ['Có quà tặng kèm cho khách đặt trong tuần.', 'ungrounded_discount', 'quà tặng kèm'],
      ['Shop tặng anh bộ chén đồng khi chốt.', 'ungrounded_discount', 'tặng anh'],
    ];
    for (const [phrase, expectedKind, mustStrip] of cases) {
      const res = auditSalesScriptAgainstFacts(phrase, FACTS);
      expect(res.findings.map((f) => f.kind), phrase).toContain(expectedKind);
      expect(res.sanitized, phrase).not.toContain(mustStrip);
    }

    // Genuine customer gift intent & approved 10-year warranty phrasing variants must NOT false-positive (R4 P2-3 + P1-1)
    expect(auditSalesScriptAgainstFacts('Khách mua quà tặng tân gia cho người thân.', FACTS).findings).toEqual([]);
    expect(auditSalesScriptAgainstFacts('Sản phẩm bảo hành sản phẩm 10 năm theo chuẩn shop.', FACTS).findings).toEqual([]);

    // Clean fallback with no diagnosis parts must NOT trigger a false price match on "điểm" (R4 P2-1)
    const bareRow = makeRow({
      profile: { ...makeRow().profile, occasion: null, productFactIds: [] },
      recentMessages: [],
    });
    const barePortrait = buildCustomerPortrait(bareRow, [], Date.parse('2026-12-05T00:00:00Z'), { identityEnabled: false });
    const cleanFb = buildFallbackSalesCoachOutput(bareRow, barePortrait, [], [], Date.parse('2026-12-05T00:00:00Z'), FACTS);
    expect(cleanFb.factGuardPassed).toBe(true);
    expect(cleanFb.buyerDiagnosis).toContain('điểm');

    // Fallback output must ALSO run the fact guard instead of hardcoding factGuardPassed=true
    const row = makeRow();
    const portrait = buildCustomerPortrait(row, [], Date.parse('2026-12-05T00:00:00Z'), { identityEnabled: true });
    const fbWithPromoLesson = buildFallbackSalesCoachOutput(
      row,
      portrait,
      [],
      [{ id: 'k-1', kind: 'lesson', topicKey: 'sales:promo', title: 'Giảm giá 20% để chốt nhanh', summary: 'Giảm giá 20%' }],
      Date.parse('2026-12-05T00:00:00Z'),
      FACTS,
    );
    expect(fbWithPromoLesson.factGuardPassed).toBe(false);
    expect(fbWithPromoLesson.objectionStrategy).not.toContain('20%');

    // Ungrounded promises in buyerDiagnosis or nextBestAction must fail factGuardPassed (P2-1)
    const parsed = parseSalesCoachModelOutput({
      rawReply: JSON.stringify({
        buyerDiagnosis: 'Khách chờ giảm giá 20% để chốt đơn.',
        evidenceQuotes: [],
        objectionStrategy: 'Tư vấn theo Shop Facts chuẩn.',
        scripts: {
          zalo: 'Dạ em chào anh, em gửi ảnh thực tế tại xưởng cho anh xem nhé.',
          call: 'Dạ em chào anh, em gọi tư vấn mẫu đỉnh đồng 60cm ạ.',
          messenger: 'Dạ em nhắn Zalo gửi mẫu cho anh ngay ạ.',
        },
        nextBestAction: 'Hứa tặng kèm bình hoa khi khách cọc',
      }),
      maskedCorpus: '',
      approvedFacts: FACTS,
      vaultPlaybooks: [],
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.factGuardPassed).toBe(false);
    expect(parsed?.buyerDiagnosis).not.toContain('20%');
    expect(parsed?.nextBestAction).not.toContain('tặng kèm');
  });
});
