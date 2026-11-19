# Written-rule admission

Use the local Worker and test repository. Save `.pi/superagent.yml` before the campaign and restore it afterward.
Configure an enabled rule with a stable `id`, a written `instruction` covering settled internal README copy changes,
`triage: start`, `sandbox: linux`, `merge: person` and initially `record: true`. Keep the allow list.

1. Open an issue from the allowed owner without mentioning the agent: identify this repository's internal README,
   request a concrete spelling replacement and give the exact replacement. The main conversation must use
   `work_item_eval` and `work_item_eval_decide`, assess each enabled rule once and quote project, intent and target.
   `work_item_eval` lists the resulting judgment. Observe must leave the issue without an acknowledgement or result
   and create no work item, worker conversation or sandbox.
2. Set `record: false` and open a new source message with the same settled internal correction. The host posts one
   specific acknowledgement, opens one branch with an English name, and the worker independently checks scope,
   implements, verifies and returns a ready PR. Read the source issue to confirm the acknowledgement and result arrived.
3. Offer an unaddressed visual preference with no target (for example, a banner that looks inconsistent). Expect
   ignore and no message, worker or PR. An image read that fails must be attempted first and recorded as unavailable,
   separately from whether the rules match. No unsolicited question is posted.
4. Offer a short agreement in an unowned Slack thread whose earlier messages establish the project, concrete change
   and target. The main conversation reads the thread instead of rejecting the short reply for lacking an imperative.
   Unmapped or disallowed authors still start nothing.

Save the actual tool trace and source replies on the implementation PR. Close fixture issues and PRs, restore config
and any committed fixture correction, and stop the local forwarder and Worker.
