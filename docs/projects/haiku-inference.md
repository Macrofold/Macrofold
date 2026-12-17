# Claude Haiku 5.5 via OpenRouter

Enable `anthropic/claude-haiku-5.5` through the existing chat inference route.
Use fresh public [OpenRouter discovery](https://openrouter.ai/api/v1/models)
and the caller's selected funding source. No new credentials, fallback models,
database migration, or API schema changes are needed.

1. Validate both published prompt tiers and all charge dimensions in the
   [catalog](../features/execution/models.md). Keep unknown shapes disabled.
   Preserve all current availability and capability checks. Keep native harness
   selection separate because its OpenRouter gateway cannot meter cache writes.
2. Freeze the rates and prompt threshold in the existing admission snapshot.
   Set routing and per-call spending ceilings using the higher rates, including
   possible cache writes in the spending bound. Use actual prompt tokens to
   select the settlement tier. Keep OpenRouter's reported account cost distinct
   from budget use and Macrofold charges.
3. Exercise public metadata, malformed pricing, tier boundaries, usage parsing,
   exact-key BYOK, underfunded and repeated requests with disposable fixtures.
   Check types, generated public guides and the full diff. Record evidence in
   [catalog verification](../engineering/testing/model-catalog.md).

Ship the API and any queued inference executors together. Drain admitted calls
before rollback so their frozen tiers remain understood. Hosted rollout and
provider invoice reconciliation remain [release checks](../maintainers/TODO.md#execution-integrations-and-money).
