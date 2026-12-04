---
'@adastracomputing/aer-hooks': patch
---

Attribute Claude Code sidechain model usage to the observed agent ID and scan the agent transcript supplied at SubagentStop while preserving the parent transcript cursor.
Completed agent transcripts are read in bounded windows; calls beyond the event queue budget are counted as dropped rather than silently omitted.
