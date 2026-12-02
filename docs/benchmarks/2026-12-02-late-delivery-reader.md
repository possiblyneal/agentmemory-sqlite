# Late Injection delivery under a shorter burst and a fixed-text reader (#595)

## Daemon Records and hook outcomes

The pre-experiment tree was `80b7fa0`. Six development trials used the existing `eval:late-completions` runner, the same 20,000-Observation seed as the December 2 gate latency test, BM25, and no reranker or embedder. The client released Sessions over 50 ms, then used a 12-second workload with a 1,000 ms nominal think time and prompted every other step. The client deadline was the existing 2,500 ms. The runner waited another 15 seconds and read the daemon's Injection Records. The host's initial one-minute load ranged from 5.78 to 16.28. Both workloads ran on a shared host.

| Scenario | Runs | Prompt calls | Delivered | Nonempty Record classified late | Unrecorded |
| --- | ---: | ---: | ---: | ---: | ---: |
| Two Sessions | 3 | 30 | 30 | 0 | 0 |
| 32-Session burst | 3 | 283 | 189 | 22 | 72 |

Late Records made up 22 of 211 recorded burst responses. The three burst runs recorded 8, 0 and 14 late completions at initial loads 9.39, 6.76 and 16.28. The longest send-to-Record interval among the runner’s pairs classified as late was 5,397 ms. This comparison changed concurrent workload and observed different background load, so it cannot isolate the effect of Session concurrency. Session-start Injection was disabled in the sandbox. Request IDs are opaque and client-only. The runner pairs the daemon Record by Session, source and send window. Unrecorded includes calls that have no paired Record for any reason. The runner treats any client error as a timeout for this classification. A nonempty Record shows evidence was selected and says nothing about whether an Agent needed it.

Run `npm run eval:late-completions` with `--seed` set to the gate latency fixture, `--runs 3 --spread 50 --duration 12000 --prompt-every 2 --think 1000` and a fresh `--out` directory. Run `--label two-sessions --sessions 2` and `--label burst --sessions 32` in that directory. Summarize the `bySource["prompt-submit"]` counts in the six saved run files. [Gate latency fixture](2026-12-02-prompt-injection-direct-lan.md) [Prior late Record study](2026-11-30-late-completions.md)

## Exact request pairing

A separate run sent one prompt per fresh random UUID and used that UUID as the sandbox Session ID. This gives each synthetic request at most one prompt-submit Record and allows exact client/daemon association. The client captured the HTTP outcome or AbortSignal timeout and fetched Records eight seconds after each batch returned. The run used the same seed and deadline and sent the same synthetic prompt to every Session.

| Concurrent requests | Runs | On-time nonempty | Timeout, nonempty Record found | Timeout, no Record |
| ---: | ---: | ---: | ---: | ---: |
| 1 or 2 | 2 | 3 | 0 | 0 |
| 32 | 3 | 78 | 11 | 7 |

Initial load ranged from 7.28 to 10.27. This exact association uses one synthetic request per Session. The association does not generalize to a live Session with successive requests under a common Session ID.

To reproduce, assign one random UUID per call and send it in `sessionId` with the gate latency fixture's prompt and project. Use the hook deadline and retrieve `/agentmemory/injections?sessionId=<uuid>` after an eight-second drain. Check that each ID has at most one prompt-submit Record, then join by exact ID and count outcomes.

## Fixed-text reader

Three synthetic file-edit cases paired early and late delivery of the same project decision. Each pair used the same task, initial text, target, decision and executable literal check for the proposed replacement. The cases were an uppercase catalog title, a three-digit retention field and a lowercase parcel status. They reused the [first-edit fixture's case shapes](2026-11-23-first-edit-lesson.md). The retention fixture here starts with `retention=045` and asks for `retention=060`. A response counted only with the exact path and expected content, allowing one trailing newline.

In both arms the harness started the first model call 2,500 ms into the turn. Early evidence went into that call. Late evidence became available at 3,000 ms and could go into a second call if the first proposal failed validation. Pair order alternated, starting with early for the first case. The reviewer was the local broker's `general-eval-b` profile at temperature 0 and seed 42, with thinking disabled and a 768-token output ceiling. A format preflight with a 192-token ceiling returned no usable proposal on its first pair and was excluded. Discovery and preflight cases were development data.

| Measure | Early | Late |
| --- | ---: | ---: |
| Usable first proposals | 3 of 3 | 3 of 3 |
| Correct first proposals | 3 of 3 | 2 of 3 |
| Correct after allowed repair | 3 of 3 | 3 of 3 |
| Model calls | 3 | 4 |
| Broker-reported prompt tokens including repair | 830 | 1,045 |
| Broker-reported completion tokens including repair | 78 | 102 |
| Total elapsed across the three turns | 9,533 ms | 10,132 ms |

The paired first-proposal result was one early-only success, zero late-only successes and two ties. The late arm repaired its failed proposal in one extra call. The exercises score proposed replacements using fixture checks. They do not model applying an edit or waiting for a real Agent to choose when to act. The first-call time was fixed by the harness, so the model outcome is conditional on that boundary. No historical or holdout tasks were used.

To reproduce, ask the reader for JSON with the exact target path and complete replacement content. Give the same task and starting content in both arms. Append the case's saved decision before the first call in the early arm. In the late arm, validate the first response before making a repair call with the original prompt, first proposal and the same decision. Sum the prompt and completion usage for every call and elapsed time for each entire turn. Reserve the inference host during the measured run and verify access afterward.

## Verdict

**Finding.** In measured bursts, the deadline-bound client timed out on requests that had nonempty daemon Records by the post-run read. In the fixed-text reader, a late decision could still support repair, at the cost of another call, but it arrived after the first proposal had started. Retry on a quiet host and with independently scored historical edits to estimate the rate and cost under routine work. The study makes no change to production timeouts.
