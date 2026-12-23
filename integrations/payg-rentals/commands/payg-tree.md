---
description: PAYG (MOCK) — explain what a rental is made of
argument-hint: <rentalId>
---
Use the payg-rentals skill. Call `get_composition` for rental `$ARGUMENTS` (if no id is given, call `list_rentals` and use the most recent active one). Explain the tree level by level: each component, its provider, whether it is acquired, its state and freshness, payment status, release obligations. Call out anything PARTIAL, STALE or UNKNOWN.
