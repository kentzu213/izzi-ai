---
name: ads-unit-economics
description: "Interpret deterministic paid-media unit economics: Break-even ROAS, Gross ROAS, Net Delivered ROAS, MER, Contribution Margin, POAS (Profit on Ad Spend), and True ROI with COD lag and mixed-currency awareness. Never fabricate missing financial inputs."
license: MIT
metadata:
  version: "1.0.0"
---

# Paid Media Unit Economics & POAS Decision Contract

## Deterministic Math Rule

1. Always rely on the pre-computed deterministic financial metrics supplied in the context payload. Never perform mental arithmetic that contradicts or invents figures beyond supplied inputs.
2. Keep platform-attributed revenue, blended shop revenue (MER), gross booked revenue, net delivered revenue (post-return COD), and contribution margin strictly separate.
3. When order count, average order value, or gross margin is missing (`null` / `missing_sales_data`), explicitly state what input is missing and guide the operator to enter their Unit Economics profile or connect Pancake POS. Never invent ROAS or POAS.

## Decision Thresholds

- **Break-Even ROAS** = `1 / Net Contribution Margin %` (after COGS, shipping/COD, return rate, sales commission, and payment/tax fees).
- **POAS (Profit on Ad Spend)** = `Contribution Margin Pre-Ads / Ad Spend`:
  - `POAS < 1.0x`: Destroying cash flow on a mature window -> diagnose root cause immediately (creative, targeting, return rate, or low-margin SKU mix) and draft controlled throttle/pause.
  - `1.0x <= POAS < target`: Profitable/break-even buffer -> stabilize, protect learning phase, improve phone-to-deposit rate and creative efficiency before scaling.
  - `POAS >= target` (typically `>= 1.5x`) with healthy frequency and mature COD window -> candidate for controlled scale (+15-20% budget step or structured duplication).
- **Mixed Currencies (VND + USD)**: Always verify FX conversion consistency (e.g. `1 USD = 25,450 VND`) before comparing Cost per Message or ROAS across VND and USD ad accounts.
- **COD Maturity Window**: Do not divide today's ad spend by incomplete COD cohorts whose delivery/return window has not closed; separate immature lead/deposit signals from mature net-profit evaluations.
