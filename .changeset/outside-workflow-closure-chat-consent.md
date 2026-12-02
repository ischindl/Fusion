---
"@runfusion/fusion": patch
---

summary: An agent can close a card as done-outside-the-board on a chat instruction, without a second approval click.
category: fix
dev: The permission gate's `outside_workflow_closure` category stays at `require-approval` under every preset, but a proven operator chat instruction now discharges it: the gate asks a chat surface (`alreadyAuthorizedByHumanDecision`) whether a human ordered that exact card before minting an approval request, and the store's authorization arm accepts a resolved chat-message reference. `block` still refuses, a human comment reference still needs an explicit `allow`, and a surface with no provider behaves exactly as before.
