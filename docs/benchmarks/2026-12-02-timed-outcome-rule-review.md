# Timed outcome-triggered Rule review

This standalone experiment for #561 used five fresh fictional tasks.
Two failed because the remembered Rule was outdated, two failed for
unrelated reasons, and one agreed with the active Rule. Each task supplied
an independent source for the active Rule. The fixture and criteria were
frozen at baseline `664a53d7` before the Operator saw the four review
cases. The earlier screen measured paired outcomes but lacked a timer
receipt. [Earlier scorecard](./2026-12-02-recall-follow-through.md#testing-outcome-triggered-rule-review-561)

Both arms used the startup renderer at a 400-token budget with isolated
in-memory stores. Each failed outcome raised a review candidate. The
treatment changed a recalled Rule only when the Operator chose the
replacement in the supplied source. The local `general-eval-b` reader
saw only the next task and its Injection, with temperature 0, seed 42
and thinking disabled. Arm order alternated by pair. Score the exact
value or command after trimming edge whitespace and backticks and
normalizing case.

## Results

Before scoring, require at least one more correct next action, at most
two false flags, and zero erroneous actions from a review, unrelated
writes or unauthorized writes. The holdout stayed sealed.

| Measure | Control | Treatment |
| --- | ---: | ---: |
| Correct next actions | 3 of 5 | 5 of 5 |
| Prompt tokens | 1,597 | 1,599 |
| Completion tokens | 13 | 14 |

Two pairs improved and three were correct in both arms. Both unrelated
failures raised false flags. The success case raised none. The two
approved updates were the only writes to Rules. The unrelated same-project
and foreign-project Rules stayed unchanged in all five cases. The foreign
Rule was absent from both arms' Injections.

The Operator chose the expected action in all four cases. The chat
recorded **52.2 seconds** from posting the case text in the conversation
to receiving the answers, including reading and composing the reply.
Rendering with those answers reproduced the blind reader inputs byte
for byte. Case-level records and the timing timestamps stayed local.

**Verdict** · Supported for this controlled cohort. The measured gain
and all regression limits passed. Review frequency and cost on real
failures remain unmeasured.
