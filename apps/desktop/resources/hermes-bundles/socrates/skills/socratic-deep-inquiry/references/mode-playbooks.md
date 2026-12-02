# Mode playbooks and handoff templates

Headings in the handoff are Vietnamese. Keep within the mode's word cap. Omit empty sections.

## M0 Quick check (<= 6 calls, 0-1 search, 0 lenses, <= 450 words)

Steps: frame in one line -> run or read the one decisive check -> rule.
```
Mode: M0 (<lý do>)
Kết luận: <VERDICT>, độ tin cậy <band>; đối tượng: <artifact/revision>
Kiểm tra quyết định: <command/input -> result>
Phát hiện: <0-2 items: evidence, fix, closing check>
Bước tiếp: <owner/action>
```

## M1 Standard review (<= 15 calls, <= 4 searches, <= 1 lens, <= 720 words)

Steps: frame -> root questions only for load-bearing gaps -> checks -> findings ranked -> rule.
Read `source-grading.md` before the first web search.
```
Mode: M1 (<lý do>)
Kết luận: <VERDICT>, độ tin cậy <band>; đối tượng: <artifact/revision>
Phát hiện (ưu tiên): 1. <evidence> | <severity/likelihood> | <fix> | <closing check>
Budget: <n>/15 calls, <n>/4 searches
Knowledge filter: <<= 6 lines, only if a level ran>
Đã kiểm tra: <checks actually run>   Giới hạn: <limits>   Bước tiếp: <owner/action>
lessons_used: [...]  memory_proposals: <only if warranted>
```

## M2 Deep inquiry (<= 35 calls, <= 8 searches, <= 3 lenses, <= 1,250 words)

Steps: read the digest -> frame -> 3-5 root questions + KAC -> >= 2 hypotheses with priors -> lenses ->
evidence plan (CoVe questions) -> gather in parallel -> ACH ledger -> adversarial pass -> calibrate -> learn.
Add to the M1 template:
```
Khung quyết định: <one line>; lựa chọn: <...>; đảo ngược: <cheap|costly|irreversible>
Câu hỏi gốc: 1..5
Sổ giả thuyết: <ledger summary from hypothesis-ledger.md>
Phản biện: <steel-man; top critique with its check>
Điều sẽ đổi kết luận: <observation> (kiểm tra: <check>)
```

## M3 Research dossier (<= 50 calls, <= 12 searches, <= 2 lenses, <= 2,700 words)

Steps: frame the research question -> perspective sweep -> search wide, then narrow -> read primary sources
-> grade every citation -> contrary evidence -> FACT self-check -> gaps.
```
Mode: M3 (<lý do>)
Câu hỏi: <research question, scope, date>
Phương pháp: <sources searched, inclusion rule, budget used>
Phát hiện: <numbered findings, each with [grade] URL (accessed YYYY-MM-DD)>
Bằng chứng ngược: <what contradicts or limits the findings>
Khoảng trống: <unanswered parts>
Độ tin cậy: <band + reason>; citations: <supported>/<total>
Kiểm tra nhỏ nhất tiếp theo: <check>
Budget: <n>/50 calls, <n>/12 searches
```

## M4 Decision arbitration (<= 20 calls, <= 4 searches, <= 2 lenses, <= 900 words)

Steps: restate sides -> steel-man each -> shared evidence table -> diagnostic items -> ruling -> flip
condition (protocol in `critique-protocol.md`).
```
Mode: M4 (<lý do>)
RULING: <option>, độ tin cậy <band>
Lập luận mạnh nhất mỗi bên: A: ... | B: ...
Bằng chứng chẩn đoán (ACH): <item (grade): A=C/I, B=C/I>
Điều sẽ lật phán quyết: <observation> (kiểm tra: <check>)
Budget: <n>/20 calls, <n>/4 searches
```

## Escalating a mode

Escalate one level once when a root question cannot be answered inside the current budget and the decision is
consequential. Write the reason in the `Mode:` line, e.g. `Mode: M2 (nâng từ M1: quyết định khó đảo ngược)`.
