# 2026-11-30 — Escape only `&`, `<`, `>` in prompt-submit element text (#611, H12)

**Commit:** treatment `47a5914d`; control `2c839c34`
**Bench:** `eval:gate` and `eval:coding-life` (coding-agent-life-v2, BM25 adapters), plus a re-render of the Operator's transcripts
**Hardware:** local, Node v22
**Embeddings:** none for the gate; as `eval:coding-life` default
**LLM:** none

## Headline

`escapeXml` (`src/utils/xml.ts`) no longer escapes `"` and `'`. Re-rendering the prompt-submit Injections in the 2,500 most recently modified main-Session transcripts containing `agentmemory-` (3,555 Injections, 4,929,133 chars) removes 175,805 chars, 3.57%. 2,788 of the 3,555 (78.4%) carried quote entities. No gated metric moved: all 9 recall, precision and no-answer rows equal the baseline on both arms (+0.000). Treatment p95 is 15 ms for prompt-submit and 5 ms for session-start against the 500 ms ceiling (`eval:gate` rerun on `fb302905`, which carries the same `escapeXml`; control p95 was not recorded). Prompt-submit mean chars fell 160 → 149 on the gate bench (6.9%) and 143 → 136 on `eval:coding-life` (4.9%).

## Per path

| Arm | Bench | Path | n | Recall | Precision | No-answer clean | Mean chars |
|---|---|---|---|---|---|---|---|
| control `2c839c34` | gate | prompt-submit | 15 | 0.907 | 0.889 | 0.833 | 160 |
| treatment | gate | prompt-submit | 15 | 0.907 | 0.889 | 0.833 | 149 |
| control | coding-life agentmemory | prompt-submit | 9 | 0.861 | 1.000 | 1.000 | 143 |
| treatment | coding-life agentmemory | prompt-submit | 9 | 0.861 | 1.000 | 1.000 | 136 |

Search and session-start rows are identical on both arms (session-start mean chars 2,411 gate, 2,356 coding-life; the session-start header uses `escapeXmlAttr`, unchanged).

## Methodology

Corpus: top-level `~/.claude/projects/*/*.jsonl` (no subagent files), the 2,500 most recently modified that contain `agentmemory-`; each `hook_additional_context` attachment string starting `<agentmemory-relevant-context` outside a sidechain is one prompt-submit Injection. Re-render: replace `&quot;` with `"` and `&apos;` with `'`, compare lengths. The script and per-Injection output stay private in `tmp/hyp2/`.

The 3.57% is below the ticket's "about 4.5%" (156,400 chars over 2,449 Injections). This rebuild selects more Injections (3,555 vs 2,449, from a script that no longer exists), so the two denominators differ; the original selection could not be reproduced.

## Reproduce

```sh
git checkout 2c839c34 && npm ci && npm run build && npm run eval:gate && npm run eval:coding-life   # control
git checkout 47a5914d && npm run build && npm run eval:gate && npm run eval:coding-life
```

## Notes

Test: `test/prompt-context.test.ts` asserts quotes render literally, markup still escapes, and a narrative with `</agentmemory-relevant-context>` cannot close the block. The decision rule's size clause (about 4.5%) was missed: chars fell 3.57% on the rebuilt corpus. It was waived after the result, since the change is content-identical for the model and moves no gated metric. Control p95 was not recorded, so the latency comparison covers the treatment arm only.
