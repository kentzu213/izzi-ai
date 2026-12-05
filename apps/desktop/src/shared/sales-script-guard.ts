/**
 * Fact-Grounded AI Sales Coach contract, prompt builder, and deterministic
 * anti-hallucination guard (`sales-script-guard`). Pure, runtime-agnostic.
 *
 * Security & Commercial Guardrails:
 *  - Zero unmasked PII enters the prompt (`maskCrmPhones` + `redactSensitiveText`).
 *  - Profile layer (`persona`) enters ONLY when `crmProfileLayerAllowed(row)` is true.
 *  - Every numeric price, percentage discount, free-shipping promise, or warranty
 *    duration emitted by the model MUST match an approved `CustomerCareFact`; any
 *    ungrounded promise is deterministically flagged and sanitized so a Saler never
 *    copies a hallucinated commitment to a real customer.
 *  - Every `evidenceQuote` MUST be a verbatim substring of the masked conversation.
 *
 * @module shared/sales-script-guard
 */

import {
  CUSTOMER_CARE_CRM_OBJECTION_CODES,
  type CustomerCareCrmObjectionCode,
  type CustomerCareCrmOccasion,
  type CustomerCareCrmRow,
  type CustomerCareCrmStage,
  type CustomerCareFact,
} from './customer-care-types';
import {
  buildCustomerPortrait,
  buildSalerPlaybook,
  crmProfileLayerAllowed,
  maskCrmPhones,
  type CrmCustomerPortrait,
  type CrmEnterpriseProduct,
} from './customer-crm-enterprise';
import { containsSensitiveMaterial, redactSensitiveText } from './secret-pii-gate';

export type SalesScriptChannel = 'zalo' | 'call' | 'messenger';

export type SalesScriptGuardKind =
  | 'ungrounded_price'
  | 'ungrounded_discount'
  | 'ungrounded_shipping'
  | 'ungrounded_warranty'
  | 'pii_leak';

export interface SalesScriptGuardFinding {
  kind: SalesScriptGuardKind;
  snippet: string;
  reason: string;
}

export interface SalesKnowledgeHint {
  id: string;
  kind: string;
  topicKey: string;
  title: string;
  summary: string;
}

export interface SalesCoachScriptSet {
  zalo: string;
  call: string;
  messenger: string;
}

export const OBJECTION_LABELS: Readonly<Record<CustomerCareCrmObjectionCode, string>> = {
  price_hesitation: 'Ngại giá / xin bớt',
  quality_trust: 'Lo chất lượng / bảo hành',
  size_fit: 'Lo kích thước / vừa không gian',
  delivery_time: 'Lo tiến độ giao hàng',
  need_family_approval: 'Cần hỏi ý kiến gia đình',
  compare_competitor: 'Đang so sánh bên khác',
  just_browsing: 'Mới xem tham khảo',
};

/**
 * Return only verified, display-eligible Order-Layer objection codes (never `low` confidence,
 * never `rejected`, and strictly filtered to the known `CUSTOMER_CARE_CRM_OBJECTION_CODES` enum).
 */
export function shownObjectionCodes(row: CustomerCareCrmRow | null | undefined): CustomerCareCrmObjectionCode[] {
  const field = row?.identity?.objectionCodes;
  if (!field || (field.status as string) === 'rejected' || field.confidence === 'low') return [];
  if (!Array.isArray(field.value)) return [];
  const allowed = new Set<string>(CUSTOMER_CARE_CRM_OBJECTION_CODES);
  const out: CustomerCareCrmObjectionCode[] = [];
  for (const code of field.value) {
    if (typeof code === 'string' && allowed.has(code) && !out.includes(code as CustomerCareCrmObjectionCode)) {
      out.push(code as CustomerCareCrmObjectionCode);
    }
    if (out.length >= 4) break;
  }
  return out;
}

export interface SalesCoachFeedbackInput {
  outcome: 'applied' | 'effective' | 'needs_edit';
  channel: SalesScriptChannel;
  stage: CustomerCareCrmStage;
  occasion?: CustomerCareCrmOccasion | null;
  objectionCodes?: readonly CustomerCareCrmObjectionCode[];
  usedKnowledgeIds?: readonly string[];
  /** Optional RAM-only opaque key (e.g. leadId:channel) to deduplicate double-clicks within a session. */
  dedupKey?: string;
}

export interface SalesCoachOutput {
  buyerDiagnosis: string;
  evidenceQuotes: string[];
  objectionStrategy: string;
  scripts: SalesCoachScriptSet;
  nextBestAction: string;
  factGuardPassed: boolean;
  guardFindings: SalesScriptGuardFinding[];
  usedKnowledgeTitles: string[];
  usedKnowledgeIds?: string[];
  source: 'ai' | 'fallback';
}

export type SalesCoachResult =
  | { ok: true; data: SalesCoachOutput }
  | { ok: false; error: 'auth' | 'forbidden' | 'suppressed' | 'invalid_request' | 'quota' | 'unavailable'; message: string };

export interface SalesCoachPromptPayload {
  systemPrompt: string;
  userPrompt: string;
  maskedCorpus: string;
}

const PRICE_CLAIM_RE =
  /(?<![\p{L}\d])\d+(?:[.,]\d+)*\s*(?:triệu|trieu|tr(?:\d+)?|k|nghìn|nghin|ngàn|ngan|đồng|dong|vnđ|vnd|đ|₫)(?![\p{L}\d])/giu;
const DISCOUNT_CLAIM_RE =
  /(?<![\p{L}\d])(?:giảm|giam|chiết\s*khấu|chiet\s*khau|sale|ưu\s*đãi|uu\s*dai|khuyến\s*mãi|khuyen\s*mai|bớt|bot|trả\s*góp|tra\s*gop)(?:\s+[\p{L}]+){0,2}\s*\d+(?:[.,]\d+)*\s*(?:%|phần\s*trăm|phan\s*tram|triệu|trieu|tr(?:\d+)?|k|nghìn|nghin|ngàn|ngan|đồng|dong|vnđ|vnd|đ|₫)(?![\p{L}\d])/giu;
const STANDALONE_PERCENT_RE =
  /(?<![\p{L}\d])\d+(?:[.,]\d+)*\s*(?:%|phần\s*trăm|phan\s*tram)(?![\p{L}\d])/giu;
const GIFT_CLAIM_RE =
  /(?<![\p{L}\d])(?:(?:được|duoc|sẽ|se|shop|bên\s*em|ben\s*em)\s+(?:tặng|tang)|(?:tặng|tang)\s+(?:\d+|một|mot|kèm|kem|ngay|thêm|them|anh|chị|chi|em|cô|co|chú|chu|bác|bac|khách|khach|bạn|ban|quý\s*khách|quy\s*khach)|(?:quà\s*tặng|qua\s*tang)\s+(?:kèm|kem|miễn\s*phí|mien\s*phi|trị\s*giá|tri\s*gia|tri\s*ân|tri\s*an))(?![\p{L}\d])/giu;
const FREESHIP_CLAIM_RE =
  /(?<![\p{L}\d])(?:freeship|free\s*ship|bao\s*ship|miễn\s*ship|mien\s*ship|(?:miễn\s*phí|mien\s*phi)\s+(?:vận\s*chuyển|van\s*chuyen|giao|ship)|(?:giao|vận\s*chuyển|van\s*chuyen|ship)(?:\s+(?:hàng|hang))?\s+(?:miễn\s*phí|mien\s*phi))(?![\p{L}\d])/giu;
const WARRANTY_CLAIM_RE =
  /(?<![\p{L}\d])(?:(?:bảo\s*hành|bao\s*hanh|bh)(?:\s+[\p{L}]+){0,4}\s*:?\s*(?:\d+\s*(?:năm|nam|tháng|thang|ngày|ngay)|trọn\s*đời|tron\s*doi|vĩnh\s*viễn|vinh\s*vien)|\d+\s*(?:năm|nam|tháng|thang|ngày|ngay)\s*(?:bảo\s*hành|bao\s*hanh|bh))(?![\p{L}\d])/giu;
const NON_CURRENCY_PHONE_RE =
  /(?<!\d)(?:\+?84|0)\d(?:[\s._-]{0,2}\d){7,9}(?!\s*(?:đ|₫|vnđ|vnd|triệu|trieu|tr|k|nghìn|nghin|ngàn|ngan))(?![\p{L}\d])/giu;

function foldVi(text: string): string {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizePriceToken(raw: string): string {
  return foldVi(raw)
    .replace(/trieu/g, 'tr')
    .replace(/nghin|ngan/g, 'k')
    .replace(/dong|vnd|₫/g, 'd')
    .replace(/\s+/g, '');
}

function normalizeWarrantyDuration(raw: string): string {
  const folded = foldVi(raw);
  const dur = folded.match(/\d+\s*(?:nam|thang|ngay)|tron\s*doi|vinh\s*vien/);
  return dur ? dur[0].replace(/\s+/g, '') : folded.replace(/\s+/g, '');
}

function extractNormalizedSet(text: string, re: RegExp, normalizer: (s: string) => string): Set<string> {
  const out = new Set<string>();
  const local = new RegExp(re.source, re.flags);
  let m: RegExpExecArray | null;
  while ((m = local.exec(text)) !== null) {
    out.add(normalizer(m[0]));
  }
  return out;
}

/**
 * Deterministic Fact & Promise Guard: verifies every price, discount, free-shipping,
 * and warranty claim in `text` against the shop's merchant-approved `facts`.
 * Ungrounded claims are flagged and replaced with safe placeholders.
 */
export function auditSalesScriptAgainstFacts(
  rawText: string,
  approvedFacts: readonly Pick<CustomerCareFact, 'topic' | 'text'>[],
): { sanitized: string; findings: SalesScriptGuardFinding[] } {
  const findings: SalesScriptGuardFinding[] = [];
  const factsCorpus = approvedFacts.map((f) => f.text).join('\n');
  const foldedFacts = foldVi(factsCorpus);

  const allowedPrices = extractNormalizedSet(factsCorpus, PRICE_CLAIM_RE, normalizePriceToken);
  const allowedDiscounts = extractNormalizedSet(factsCorpus, DISCOUNT_CLAIM_RE, (s) => foldVi(s).replace(/phan\s*tram/g, '%').replace(/\s+/g, ''));
  const allowedPercents = extractNormalizedSet(factsCorpus, STANDALONE_PERCENT_RE, (s) => foldVi(s).replace(/phan\s*tram/g, '%').replace(/\s+/g, ''));
  const hasGiftFact = GIFT_CLAIM_RE.test(factsCorpus);
  GIFT_CLAIM_RE.lastIndex = 0;
  const hasFreeshipFact = FREESHIP_CLAIM_RE.test(factsCorpus);
  FREESHIP_CLAIM_RE.lastIndex = 0;
  const allowedWarranties = extractNormalizedSet(factsCorpus, WARRANTY_CLAIM_RE, normalizeWarrantyDuration);

  let text = String(rawText ?? '').normalize('NFC').trim();

  // 1. Redact any leaked PII / secrets first (without eating multi-dot VND prices like 15.000.000đ).
  const red = redactSensitiveText(text);
  const maskedAfter = red.text.replace(new RegExp(NON_CURRENCY_PHONE_RE.source, NON_CURRENCY_PHONE_RE.flags), '[SĐT đã ẩn]');
  if (red.redactedCount > 0 || maskedAfter !== red.text) {
    findings.push({
      kind: 'pii_leak',
      snippet: '[REDACTED]',
      reason: 'Đã tự động che thông tin nhạy cảm / SĐT / token trước khi hiển thị.',
    });
    text = maskedAfter;
  }

  // 2. Discounts / Promos / Percentages / Freebies (check BEFORE generic price so "giảm giá 10%" or "giảm 500k" is caught as discount).
  text = text.replace(new RegExp(DISCOUNT_CLAIM_RE.source, DISCOUNT_CLAIM_RE.flags), (match) => {
    const norm = foldVi(match).replace(/phan\s*tram/g, '%').replace(/\s+/g, '');
    if (allowedDiscounts.has(norm) || foldedFacts.includes(foldVi(match))) return match;
    findings.push({
      kind: 'ungrounded_discount',
      snippet: match,
      reason: 'Ưu đãi/giảm giá chưa có trong Shop Facts đã duyệt — đã thay bằng placeholder an toàn.',
    });
    return '[theo chính sách ưu đãi hiện hành của shop]';
  });

  text = text.replace(new RegExp(STANDALONE_PERCENT_RE.source, STANDALONE_PERCENT_RE.flags), (match) => {
    const norm = foldVi(match).replace(/phan\s*tram/g, '%').replace(/\s+/g, '');
    if (allowedPercents.has(norm)) return match;
    findings.push({
      kind: 'ungrounded_discount',
      snippet: match,
      reason: 'Tỷ lệ phần trăm ưu đãi/trả góp chưa có trong Shop Facts đã duyệt — đã thay bằng placeholder an toàn.',
    });
    return '[theo chính sách hiện hành của shop]';
  });

  text = text.replace(new RegExp(GIFT_CLAIM_RE.source, GIFT_CLAIM_RE.flags), (match) => {
    if (hasGiftFact || foldedFacts.includes(foldVi(match))) return match;
    findings.push({
      kind: 'ungrounded_discount',
      snippet: match,
      reason: 'Cam kết quà tặng kèm chưa có trong Shop Facts đã duyệt — đã thay bằng placeholder an toàn.',
    });
    return '[ưu đãi theo chính sách hiện hành của shop]';
  });

  // 3. Explicit Prices.
  text = text.replace(new RegExp(PRICE_CLAIM_RE.source, PRICE_CLAIM_RE.flags), (match) => {
    const norm = normalizePriceToken(match);
    if (allowedPrices.has(norm)) return match;
    findings.push({
      kind: 'ungrounded_price',
      snippet: match,
      reason: 'Mức giá không khớp với Shop Facts đã duyệt — đã thay bằng placeholder để Saler tự điền.',
    });
    return '[điền giá theo báo giá thật]';
  });

  // 4. Free Shipping promises.
  text = text.replace(new RegExp(FREESHIP_CLAIM_RE.source, FREESHIP_CLAIM_RE.flags), (match) => {
    if (hasFreeshipFact) return match;
    findings.push({
      kind: 'ungrounded_shipping',
      snippet: match,
      reason: 'Chưa có Shop Fact xác nhận miễn phí vận chuyển — đã thay bằng placeholder.',
    });
    return '[chính sách giao hàng theo báo giá shop]';
  });

  // 5. Warranty duration claims (compare normalized duration so approved "bảo hành 10 năm" matches phrasing variants while rejecting unapproved durations).
  text = text.replace(new RegExp(WARRANTY_CLAIM_RE.source, WARRANTY_CLAIM_RE.flags), (match) => {
    const norm = normalizeWarrantyDuration(match);
    if (allowedWarranties.has(norm)) return match;
    findings.push({
      kind: 'ungrounded_warranty',
      snippet: match,
      reason: 'Thời hạn bảo hành chưa có trong Shop Facts đã duyệt — đã thay bằng placeholder.',
    });
    return '[theo chính sách bảo hành chuẩn của shop]';
  });

  return { sanitized: text, findings };
}

/** Build deterministic zero-latency fallback scripts using existing `buildSalerPlaybook()`. */
export function buildFallbackSalesCoachOutput(
  row: CustomerCareCrmRow,
  portrait: CrmCustomerPortrait,
  products: readonly CrmEnterpriseProduct[],
  vaultPlaybooks: readonly SalesKnowledgeHint[],
  nowMs = Date.now(),
  approvedFacts: readonly Pick<CustomerCareFact, 'topic' | 'text'>[] = [],
): SalesCoachOutput {
  const pb = buildSalerPlaybook(row, portrait, products, nowMs);
  const sal = portrait.layer_2_demographic.salutation;
  const salLower = sal === 'Anh/Chị' ? 'anh/chị' : sal.toLowerCase();
  const topLesson = vaultPlaybooks[0];
  const lessonNote = topLesson ? ` (Kinh nghiệm Vault: ${topLesson.title})` : '';

  const diagnosisParts: string[] = [];
  if (portrait.layer_4_interests.occasionLabel) diagnosisParts.push(`Dịp: ${portrait.layer_4_interests.occasionLabel}`);
  if (portrait.layer_4_interests.timelineLabel) diagnosisParts.push(`Tiến độ: ${portrait.layer_4_interests.timelineLabel}`);
  const objectionLabels = shownObjectionCodes(row)
    .map((code) => OBJECTION_LABELS[code]);
  if (objectionLabels.length > 0) {
    diagnosisParts.push(`Rào cản: ${objectionLabels.join(', ')}`);
  }
  if (portrait.layer_5_persona.persona && crmProfileLayerAllowed(row)) {
    diagnosisParts.push(`Chân dung: ${portrait.layer_5_persona.label}`);
  }
  if (portrait.layer_4_interests.matchedProducts.length > 0) {
    diagnosisParts.push(`Quan tâm: ${portrait.layer_4_interests.matchedProducts.map((p) => p.label).slice(0, 2).join(', ')}`);
  }

  const evidenceQuotes = row.recentMessages
    .map((m) => redactSensitiveText(maskCrmPhones(m.text)).text.trim())
    .filter((t) => t.length >= 4)
    .slice(-2)
    .map((t) => (t.length > 80 ? `${t.slice(0, 79)}…` : t));

  const fallbackFindings: SalesScriptGuardFinding[] = [];
  const guardFallback = (val: string): string => {
    const res = auditSalesScriptAgainstFacts(val, approvedFacts);
    fallbackFindings.push(...res.findings);
    return res.sanitized;
  };

  const buyerDiagnosis = guardFallback(
    diagnosisParts.length > 0
      ? diagnosisParts.join(' · ')
      : `Khách ở giai đoạn ${row.profile.stage}, mức ưu tiên ${pb.priorityScore} điểm.`,
  );
  const objectionStrategy = guardFallback(
    `${objectionLabels.length > 0 ? `[Rào cản: ${objectionLabels.join(', ')}] ` : ''}${pb.objectionHint}${lessonNote}`,
  );
  const zalo = guardFallback(`${pb.opener}\n${pb.discoveryQuestions[0] ?? ''}`.trim());
  const call = guardFallback(
    `${pb.opener} — Sau đó hỏi: "${pb.discoveryQuestions[0] ?? `Dạ ${salLower} cần giao tầm nào để em tư vấn đúng mẫu ạ?`}"`,
  );
  const messenger = guardFallback(pb.opener);
  const nextBestAction = guardFallback(pb.suggestedNextStep);

  return {
    buyerDiagnosis,
    evidenceQuotes,
    objectionStrategy,
    scripts: { zalo, call, messenger },
    nextBestAction,
    factGuardPassed: fallbackFindings.length === 0,
    guardFindings: fallbackFindings,
    usedKnowledgeTitles: vaultPlaybooks.map((k) => k.title),
    usedKnowledgeIds: vaultPlaybooks.map((k) => k.id),
    source: 'fallback',
  };
}

/** Build a strictly masked, bounded LLM prompt grounded in Shop Facts & Local Vault playbooks. */
export function buildSalesCoachPrompt(input: {
  row: CustomerCareCrmRow;
  portrait: CrmCustomerPortrait;
  approvedFacts: readonly CustomerCareFact[];
  vaultPlaybooks: readonly SalesKnowledgeHint[];
}): SalesCoachPromptPayload {
  const { row, portrait, approvedFacts, vaultPlaybooks } = input;
  const profileAllowed = crmProfileLayerAllowed(row);
  const salutation = portrait.layer_2_demographic.salutation;

  const maskedMessages = row.recentMessages
    .slice(-6)
    .map((m, idx) => {
      const clean = redactSensitiveText(maskCrmPhones(m.text)).text.replace(/\s+/g, ' ').trim().slice(0, 220);
      return `m${idx + 1}: ${clean}`;
    })
    .filter((line) => line.length > 4);

  const factsBlock = approvedFacts.slice(0, 12).map((f) => `- [${f.topic}] ${f.text.slice(0, 220)}`).join('\n');
  const playbooksBlock = vaultPlaybooks
    .slice(0, 5)
    .map((k) => `- [${k.kind}] ${k.title}: ${k.summary}`)
    .join('\n');

  const leadSignals: string[] = [
    `Xưng hô: ${salutation}`,
    `Giai đoạn CRM: ${row.profile.stage}`,
    `Bước chăm sóc: ${row.profile.careStep ?? 'step1_uncalled'}`,
    ...(portrait.layer_4_interests.occasionLabel ? [`Dịp mua (Order Layer): ${portrait.layer_4_interests.occasionLabel}`] : []),
    ...(portrait.layer_4_interests.timelineLabel ? [`Tiến độ cần (Order Layer): ${portrait.layer_4_interests.timelineLabel}`] : []),
    ...(shownObjectionCodes(row).length > 0
      ? [`Rào cản mua khách đã nêu (Order Layer): ${shownObjectionCodes(row).map((c) => OBJECTION_LABELS[c]).join(', ')}`]
      : []),
    ...(row.profile.neededBy ? [`Mốc ngày cần: ${row.profile.neededBy}`] : []),
    ...(row.profile.lostReason ? [`Lý do từng chưa chốt: ${row.profile.lostReason}`] : []),
    ...(portrait.layer_4_interests.matchedProducts.length > 0
      ? [`Sản phẩm quan tâm: ${portrait.layer_4_interests.matchedProducts.map((p) => p.label).join(', ')}`]
      : []),
    ...(profileAllowed && portrait.layer_5_persona.persona
      ? [`Chân dung đã đồng ý (Profile Layer): ${portrait.layer_5_persona.label}`]
      : ['Chân dung cá nhân: chưa có đồng ý — chỉ tư vấn theo Order Layer, không đoán tuổi/giới tính/gia đình']),
  ];

  const systemPrompt = [
    'Bạn là Huấn luyện viên Bán hàng (Senior Sales Coach) giúp Saler Việt Nam soạn kịch bản chăm sóc khách tinh tế, tự nhiên, đúng nhu cầu.',
    'LUẬT BẮT BUỘC:',
    '1. TUYỆT ĐỐI KHÔNG tự bịa giá tiền, phần trăm giảm giá, freeship, quà tặng hay số năm bảo hành nếu KHÔNG có trong mục SHOP FACTS ĐÃ DUYỆT.',
    '2. Nếu khách hỏi giá/ưu đãi mà Shop Facts chưa ghi cụ thể, hãy viết câu dẫn khéo để Saler báo giá trực tiếp (không điền số giả).',
    '3. Mọi câu thoại phải dùng đúng xưng hô đã cung cấp, tự nhiên như người thật, ngắn gọn (2–4 câu/kênh), tránh giọng robot.',
    '4. Không bao giờ nhắc hoặc lặp lại số điện thoại, thông tin nhạy cảm (bệnh tật, tang lễ, tôn giáo, ly hôn).',
    '5. Chỉ trả về DUY NHẤT một JSON hợp lệ theo schema sau (không giải thích ngoài JSON):',
    '{"buyerDiagnosis":"string <=180","evidenceQuotes":["string <=80 trích nguyên văn từ tin nhắn đã che"],"objectionStrategy":"string <=240","scripts":{"zalo":"string <=420","call":"string <=420","messenger":"string <=360"},"nextBestAction":"string <=140"}',
  ].join('\n');

  const userPrompt = [
    '=== HỒ SƠ ĐƠN HÀNG KHÁCH (ĐÃ CHE PII) ===',
    ...leadSignals,
    '',
    '=== TIN NHẮN GẦN ĐÂY CỦA KHÁCH (ĐÃ CHE PII) ===',
    ...(maskedMessages.length > 0 ? maskedMessages : ['(Chưa có nội dung tin nhắn gần đây)']),
    '',
    '=== SHOP FACTS ĐÃ DUYỆT (NGUỒN CHÂN LÝ CỨNG) ===',
    factsBlock || '(Chưa có Shop Facts — tuyệt đối không nêu giá, % giảm giá, freeship hay số năm bảo hành cụ thể)',
    '',
    '=== KINH NGHIỆM BÁN HÀNG TỪ LOCAL VAULT (ĐÃ LỌC 0% PII) ===',
    playbooksBlock || '(Chưa có kinh nghiệm riêng trong Vault — dùng nguyên tắc tư vấn trung thực, khơi gợi nhu cầu)',
  ].join('\n');

  return {
    systemPrompt,
    userPrompt,
    maskedCorpus: maskedMessages.join('\n'),
  };
}

function ownStr(obj: Record<string, unknown>, key: string, maxLen: number): string {
  if (!Object.hasOwn(obj, key)) return '';
  const v = obj[key];
  if (typeof v !== 'string') return '';
  return v.normalize('NFC').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/**
 * Parse strict LLM JSON output, validate evidence quotes verbatim against masked history,
 * and apply deterministic `auditSalesScriptAgainstFacts` to every output field.
 */
export function parseSalesCoachModelOutput(input: {
  rawReply: string;
  maskedCorpus: string;
  approvedFacts: readonly CustomerCareFact[];
  vaultPlaybooks: readonly SalesKnowledgeHint[];
}): SalesCoachOutput | null {
  const trimmed = String(input.rawReply ?? '').trim();
  if (!trimmed || trimmed.length > 8_000) return null;

  const jsonMatch = trimmed.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonMatch[0]);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const scriptsRaw = Object.hasOwn(rec, 'scripts') && rec.scripts && typeof rec.scripts === 'object' && !Array.isArray(rec.scripts)
    ? (rec.scripts as Record<string, unknown>)
    : null;
  if (!scriptsRaw) return null;

  const zaloRaw = ownStr(scriptsRaw, 'zalo', 500);
  const callRaw = ownStr(scriptsRaw, 'call', 500);
  const messengerRaw = ownStr(scriptsRaw, 'messenger', 420);
  if (!zaloRaw || !callRaw || !messengerRaw) return null;

  const diagnosisRaw = ownStr(rec, 'buyerDiagnosis', 220);
  const objectionRaw = ownStr(rec, 'objectionStrategy', 300);
  const nextRaw = ownStr(rec, 'nextBestAction', 180);

  const foldedCorpus = foldVi(input.maskedCorpus);
  const rawQuotes = Object.hasOwn(rec, 'evidenceQuotes') && Array.isArray(rec.evidenceQuotes) ? rec.evidenceQuotes : [];
  const evidenceQuotes: string[] = [];
  for (const q of rawQuotes) {
    if (typeof q !== 'string') continue;
    const cleanQ = redactSensitiveText(maskCrmPhones(q)).text.trim().slice(0, 80);
    if (cleanQ.length >= 4 && foldedCorpus.includes(foldVi(cleanQ))) {
      evidenceQuotes.push(cleanQ);
      if (evidenceQuotes.length >= 2) break;
    }
  }

  const allFindings: SalesScriptGuardFinding[] = [];
  const guardField = (val: string): string => {
    const res = auditSalesScriptAgainstFacts(val, input.approvedFacts);
    allFindings.push(...res.findings);
    return res.sanitized;
  };

  const zalo = guardField(zaloRaw);
  const call = guardField(callRaw);
  const messenger = guardField(messengerRaw);
  const objectionStrategy = guardField(objectionRaw || 'Tư vấn đúng nhu cầu thực tế và gửi ảnh/video kiểm chứng tại xưởng.');
  const buyerDiagnosis = guardField(diagnosisRaw || 'Đã tổng hợp theo tín hiệu đơn hàng hiện tại.');
  const nextBestAction = guardField(nextRaw || 'Gọi/nhắn Zalo tư vấn theo kịch bản trên.');

  // Final defense-in-depth PII sweep (fail closed if any residual sensitive material survives sanitization).
  if (containsSensitiveMaterial({ zalo, call, messenger, buyerDiagnosis, objectionStrategy, nextBestAction })) {
    return null;
  }

  return {
    buyerDiagnosis,
    evidenceQuotes,
    objectionStrategy,
    scripts: { zalo, call, messenger },
    nextBestAction,
    factGuardPassed: allFindings.length === 0,
    guardFindings: allFindings,
    usedKnowledgeTitles: input.vaultPlaybooks.map((k) => k.title),
    usedKnowledgeIds: input.vaultPlaybooks.map((k) => k.id),
    source: 'ai',
  };
}

/** Convenience helper combining portrait + fallback + prompt preparation. */
export function prepareSalesCoachContext(
  row: CustomerCareCrmRow,
  products: readonly CrmEnterpriseProduct[],
  approvedFacts: readonly CustomerCareFact[],
  vaultPlaybooks: readonly SalesKnowledgeHint[],
  identityEnabled: boolean,
  nowMs = Date.now(),
): { portrait: CrmCustomerPortrait; fallback: SalesCoachOutput; prompt: SalesCoachPromptPayload } {
  const portrait = buildCustomerPortrait(row, products, nowMs, { identityEnabled });
  const fallback = buildFallbackSalesCoachOutput(row, portrait, products, vaultPlaybooks, nowMs, approvedFacts);
  const prompt = buildSalesCoachPrompt({ row, portrait, approvedFacts, vaultPlaybooks });
  return { portrait, fallback, prompt };
}
