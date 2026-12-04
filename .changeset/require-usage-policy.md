---
"@adastracomputing/aer-auto-node": patch
---

Add an opt-in requirement for a governing usage policy before supported Node SDK calls are sent. Calls racing the first fetch now fail closed on missing, unavailable, invalid, or timed-out policy answers when enabled.
