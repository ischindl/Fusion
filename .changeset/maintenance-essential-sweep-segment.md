---
"@runfusion/fusion": patch
---

summary: Card-releasing recovery sweeps are no longer starved behind slow housekeeping in a maintenance pass.
category: fix
dev: Maintenance steps can declare `essential`; those run first in each batch and at boot, are exempt from the batch budget, and the rotating cursor now indexes only non-essential steps.
