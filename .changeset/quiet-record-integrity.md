---
"@adastracomputing/aer-emit": minor
---

Add `onDelivery(ok)` to report known event loss without changing `onComplete` semantics. It reports a failed session open, rejected batch, partial acceptance, or buffer overflow after the final flush, including for attached sinks. Event emission and closing remain best-effort and do not throw into the producer's work.
