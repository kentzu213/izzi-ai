# ADR 2026-12-04: Chuẩn hóa Provider `google_ads` + `channelType` và Tách Bề mặt `SEO & GEO`

- **Trạng thái:** Accepted (Phase 0–2 Shipped in `v1.14.0-beta.166`, commit `5758400`)
- **Phạm vi:** `apps/desktop/src/shared/marketing-ads-types.ts`, `apps/desktop/src/shared/marketing-ads-optimizer.ts`, `apps/desktop/src/main/marketing/marketing-ads-optimizer-service.ts`, `apps/desktop/src/main/marketing/marketing-ads-skills.ts`, `apps/desktop/src/renderer/pages/CustomerAdsHubPanel.tsx`
- **Bối cảnh:** Trong thiết kế trước đó (`f10c5fe`), union `AdsProvider` dùng định danh `youtube_ads` để đại diện cho toàn bộ Google Ads (bao gồm Search, Performance Max, Shopping, Display và YouTube Video), trong khi động cơ chẩn đoán (`marketing-ads-optimizer.ts`) và giao diện `CustomerAdsHubPanel` áp dụng cứng mô hình Facebook Messenger + Pancake POS lên mọi nền tảng.

## Quyết định 1: Một Provider Google duy nhất + chiều `channelType`

1. **Không tách Search, PMax và YouTube thành 3 `AdsProvider` độc lập.** Cả ba dùng chung một `customer_id` Google Ads, một kết nối OAuth (`adwords`) và chung hạn mức API/ngân sách tài khoản. Việc tách `AdsProvider` sẽ phá vỡ cấu trúc khóa `Record<AdsProvider, ...>` và lịch sử kiểm toán (`AdsCampaignActionAuditEntry`).
2. **Định danh chuẩn & tương thích ngược:**
   - Chiều phân loại bắt buộc ở cấp chiến dịch là `channelType: GoogleAdsChannelType` (`SEARCH | PERFORMANCE_MAX | VIDEO | SHOPPING | DEMAND_GEN | DISPLAY | UNKNOWN`), đọc trực tiếp từ `campaign.advertising_channel_type` của Google Ads API v26 (hiện đã có sẵn trong trường `objective`).
   - Định danh provider chuẩn mục tiêu là `google_ads`. Trong giai đoạn chuyển tiếp Phase 0-1, hợp đồng truyền tải giữ khóa tương thích `youtube_ads` cùng hàm đọc ngược `normalizeLegacyAdsProvider` (chấp nhận cả `google_ads` và `youtube_ads`) để toàn bộ lịch sử audit, cấu hình tài khoản và `izzi-backend` hiện tại không bị gián đoạn trước khi hoàn tất migration dữ liệu.
3. **Phân tách trải nghiệm trên UI:** Người dùng có thể lọc độc lập giữa **Google Search & PMax** (`channelType !== 'VIDEO'`) và **YouTube Video** (`channelType === 'VIDEO'`) ngay trên cùng một kết nối Google Ads, với bộ KPI, biểu đồ, prompt AI và cây chẩn đoán 5 tầng riêng biệt.

## Quyết định 2: Tách 2 Bề mặt Độc lập (`Quảng cáo Ads` vs `SEO & GEO`)

1. **`Quảng cáo Ads`** quản lý Paid Media (Facebook Ads, Google Search & PMax, YouTube Ads, TikTok Ads), sử dụng OAuth riêng của từng nền tảng quảng cáo và các cổng phê duyệt mutation bị khóa gác.
2. **`SEO & GEO`** sẽ được phát triển thành bề mặt chỉ đọc độc lập (Phase 2-3), dùng OAuth chỉ đọc tách biệt hoàn toàn (`webmasters.readonly`, `analytics.readonly`, `yt-analytics.readonly`), nối với `Quảng cáo Ads` qua cầu nối `paid_organic_search_term_view` và hợp đồng đo lường GEO 5 trạng thái (`mention`, `linked`, `entailed`, `recommended`, `outcome`). Không gộp thành một điểm AI Visibility tổng hợp duy nhất.

## Quyết định 3: Ranh giới An toàn & Cổng Chuyển pha (Security Gate)

1. **Khóa quyền ghi ngân sách/trạng thái Google Ads (`google_phase0_readonly_lock`):** Ngân sách và tạm dừng/bật chiến dịch Google Ads giữ trạng thái khóa fail-closed ở main process; từ Phase 2 (`v1.14.0-beta.166`), chỉ mở riêng 4 thao tác loại trừ cấp chiến dịch có thể hoàn tác 1-click (`add_campaign_negative_keyword`, `remove_campaign_negative_keyword`, `exclude_youtube_placement`, `remove_youtube_placement_exclusion`) đi qua `canMutateExclusions`, kiểm tra audit và xác nhận gốc.
2. **Ranh giới loại trừ ở Phase 2:** Mọi đề xuất thêm Negative Keyword hoặc loại trừ YouTube Placement chỉ được phép thao tác ở cấp chiến dịch (`campaign`), cấm đụng Shared List, bắt buộc lưu `criterionResourceName` để hỗ trợ hoàn tác 1-click và đặt trần số lượng thao tác mỗi ngày.
3. **Ranh giới dữ liệu & chuỗi cung ứng:** Mọi chuỗi truy vấn GAQL chỉ sinh từ template whitelist với ID số đã kiểm tra regex; mọi chuỗi search term phải đi qua `secret-pii-gate` trước khi lưu cache hoặc gửi LLM; mọi thư viện/repo bên ngoài chỉ tham khảo và port logic có pin SHA, không chạy trực tiếp với OAuth token người dùng.
