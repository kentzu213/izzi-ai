---
name: vn-messenger-pancake
description: "Diagnose Vietnam Click-to-Messenger Facebook Ads funnels reconciled with Facebook Page CRM and Pancake/POS orders. Separates Ads faults from Page/Sale faults, enforces Messaging Purchase Source deduplication, and accounts for COD delivery maturity and returns."
license: MIT
metadata:
  version: "1.1.0"
---

# Vietnam Click-to-Messenger & Pancake/POS Reconciliation

## Funnel Truth Hierarchy

Never conflate upper-funnel chat activity with realized business profit:
1. **Messaging Conversation Started**: ad click-to-chat result; never a Purchase.
2. **Phone Number Captured (CRM SĐT)**: lead intent; distinguish valid customer phone leads from spam/duplicate leads.
3. **Deposit / Order Confirmed (`Đã cọc` / `Đã xác nhận`)**: booked order; valid trigger for Meta CAPI `Purchase` only when agreed and deduplicated by stable `order_id`/`event_id`.
4. **Delivered COD (`Đã giao thành công`)**: realized revenue after the COD maturity window (typically 3-10 days).
5. **Cancelled / Returned (`Hủy` / `Hoàn hàng`)**: deducts from realized revenue and adds return logistics cost; never assume a cancellation automatically reverses a prior Meta Purchase event.

## Isolating Ads Faults vs Page / Sale Faults

- **Case A (Ads good, Sale/Page bottleneck)**: Cost per Message meets or beats KPI, but Phone Capture Rate (`SĐT đối soát / Tin nhắn Ads`) is below KPI or Deposits = 0.
  - Action: Do NOT kill the ad campaign first. Audit Page auto-greeting, Saler first-response speed, phone-asking script, and lead quality tags/personas (`P1-P4`). Route follow-up to Customer Care / AI Sales Coach.
- **Case B (Attribution blindspot / DATA_GAP)**: High ratio of unattributed CRM phone leads (`SĐT chưa gắn Ads`) or unmapped Pages / missing Page names.
  - Action: Prioritize Page-to-Campaign mapping, `ad_id`/`ctwa_clid`/PSID capture from Pancake (`pages.fm`), and Pancake POS order sync (`pos.pages.fm`) before judging campaign profitability.
- **Case C (CAPI double-counting risk)**: Before changing Meta purchase optimization, verify `Breakdown -> Messaging Purchase Source` so Meta auto-detected messaging purchases and Pancake POS third-party CAPI events do not double-count the same order.

## Prelaunch vs Verified End-to-End

- `CONFIGURED_PRELAUNCH`: Business/Ad Account/Page/POS asset chain verified, zero real orders yet.
- `VERIFIED_END_TO_END`: At least one legitimate real order verified end-to-end with correct `value`, `currency: VND`, timestamp, and zero duplicate receipts. Never fabricate fake orders to test tracking.

## Privacy & Write Boundary

- Aggregate metrics and anonymized patterns only. Never include raw customer phone numbers, names, addresses, or conversation transcripts in recommendations or saved lessons.
