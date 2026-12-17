# Release acceptance checklist

Use this checklist for each hosted release after following the [deployment guide](launch-guide.md). Record unresolved work in [release TODO](../maintainers/TODO.md); keep credentials and account-specific evidence in a private operator record.

Each recorded check should identify the source revision, app deployment, runtime digest, environment, UTC time, expected and observed behavior, cost, and evidence location. Local fixtures verify application behavior; they do not establish hosted provider acceptance.

Verify all five SDKs against the activated hosted origin, including typed requests/results, SSE replay/reconnection, and synthetic credential revocation. [Resource SDK acceptance](../engineering/testing/sdk-resources.md) records local proof and the unactivated canonical-origin boundary.

After native checkpoint publication, verify path-based file reads in all five SDKs, including empty/binary files and foreign-workspace denial. Verify the `download=true` capability returns a complete file larger than 4 MiB from deployed storage without forwarding the API key. These pass with local encrypted objects; deployed R2/routing acceptance remains required.

Use a saved preset to verify plain-text streaming and `wait()` through deployed execution/checkpoint publication. Confirm that failure/cancellation raises the SDK's typed run error, a wait deadline leaves execution active, and reconnecting never repeats a delivered sequence. These are local-fixture passes; deployed transport and native-agent acceptance remain separate.

## Configuration and identity

- [ ] Staging and production have independent databases, buckets, credentials, callback origins, and financial ledgers.
- [ ] The Vercel team/project/environment is selected explicitly. The dedicated staging project's Production deployment uses staging resources, and Preview deployments cannot access production data.
- [ ] Neon's production history window meets the seven-day recovery target on a supporting plan; production branch protection is enabled. Isolated root-branch PITR is rehearsed, with actual retained history and recovery time recorded.
- [ ] Serving processes use restricted database roles. Owner credentials are available only to administrative commands.
- [ ] All forward SQL and auth migrations and OAuth registration match the release. Existing deadlines, terminal records, and reservations are preserved.
- [ ] `pnpm db:migrate` installs runtime-role/database deadlines; reconnect and verify statement timeout `1min` and idle-transaction timeout `2min`. Migration 054 adds the restricted immediate-control view and nullable provider-completion timestamp; verify runtime grants/RLS through pooled domain connections and rehearse with populated data.
- [ ] Auth/vault/cron keys match existing encrypted records. Retained decrypt keys and recovery copies are available.
- [ ] HTTPS origin, domain, email sender, edge abuse controls, and public signup policy are configured.
- [ ] Signup, verification, reset, MFA/recovery, invitations, session expiry, and OAuth/device refresh/revocation work with synthetic accounts.
- [ ] Cross-organization reads, role/scope/workspace restrictions, ownership changes, and revoked delegated authority are denied as expected.

## Native execution and persistence

- [ ] Select the matching application/runtime revision and target architecture. The [qualified local artifacts](../projects/execution-efficiency/optimization-verification.md#release-readiness-follow-through) have separate AMD64 and ARM64 image IDs; registry publication and hosted activation remain unverified.
- [ ] For local Docker, drain active work and follow the [existing-installation upgrade](../getting-started/local-development/docker.md#update-an-existing-local-installation). Set `DOCKER_RUNTIME_IMAGE` in the shared `.env` to the compatible, already-built tag for this host, verify matching migrations are applied, run `pnpm doctor:docker`, and restart both `pnpm dev:docker` and `pnpm worker:docker`. Preserve the previous image and credentials for rollback.
- [ ] For Vercel, select the intended team/project/environment and [publish the matching Linux AMD64 image](launch-guide.md#43-publish-the-linux-amd64-image). Wait for VCR **Ready**, record its registry manifest digest in `RUNTIME_IMAGE=agent-runtime@sha256:…`, and deploy the matching application/Workflow after migrations. Local Docker image IDs cannot substitute for that registry digest. Drain old native owners through normal lifecycle controls; retained Hosts continue using their original image.
- [ ] For an enabled Render offering, configure its published immutable `RENDER_RUNTIME_IMAGE` and approved account/owner, registry access, plan and region through the [Worker deployment procedure](../features/execution/workers/operations.md#enable-an-offering-deliberately). Retire old Hosts through Worker lifecycle controls and verify replacement, shutdown and metering in the selected environment.
- [ ] Each supported native harness performs a bounded task, emits usage/output, saves a checkpoint, and continues in a fresh sandbox.
- [ ] Accept the pinned Hermes, DeepSeek Harness and Pi image on Linux AMD64 and Vercel with each reviewed model/funding route. Local ARM64 fixtures do not establish cloud startup, real inference or provider invoices; follow [harness acceptance](../engineering/testing/harnesses.md).
- [ ] Run `pnpm test:journey:docker` against the release image with scripted providers, then `pnpm test:journey:live` against isolated staging for each reviewed harness/model and funding route. Follow the [budgeted live guide](../getting-started/local-development/cloud.md#test-a-real-agent-journey); verify dashboard state, deployed Workflow handoff, storage writes and sandbox cleanup separately. Neither narrow native fixtures nor gateway-only live calls establish this complete journey.
- [ ] Managed and BYOK calls use the intended credentials. Revoked BYOK never falls back to a platform key. Provider usage and application settlement reconcile.
- [ ] Cancellation, input races, execution timeout, unknown launch acknowledgment, fencing, Workflow continuation, and worker recovery preserve one execution identity.
- [ ] Queue expiry uses the accepted deadline, retains history, emits explicit failure, and releases reserved funds exactly once.
- [ ] On each hosted target, apply migrations 059–061 and run current standalone pollers with a session-capable wakeup connection. Check reconnect/polling recovery, sibling wakeup after admission, and scheduling/handoff tails on the hosted topology at expected fleet load; the [local qualification](../projects/native-scheduling-latency.md#matched-local-qualification) establishes p95, not a strict maximum or cloud latency SLA.
- [ ] Maximum supported execution/persistence workloads fit provider lifetime, transfer, memory, and Workflow budgets.
- [ ] R2 permissions, binary uploads/downloads, exact-origin CORS, expired capabilities, missing/corrupt objects, and restore failures behave as specified.
- [ ] Conflicting file writes fail without overwriting newer state. Deletion/undo and delayed object collection preserve retained references.
- [ ] Database + encrypted objects + retained keys restore independently; recovery objectives are measured.

## Integrations and payments

- [ ] Deploy matching immediate-inference API, recovery worker/Workflow, MCP and SDK revisions. Confirm retained JSON/SSE request lifetime, 240-second provider window, post-response hooks, completed/active/purged replay, cancellation and evidence-only recovery. Old callers must remove `Prefer: respond-async` and consume embedded usage/billing. Run measured same-region capacity acceptance before publishing throughput promises; source/local fixtures do not certify 10,000 concurrent requests.

- [ ] GitHub App installation, user repository access, signed webhook reception, clean sync, conflicts, branch protection, and revocation work on a disposable repository.
- [ ] Composio private-account authorization and public HTTPS callback verification bind the returning user, attempt, toolkit, and account. A granted action succeeds and revoked access is rejected.
- [ ] Remote MCP OAuth/credentials and approved stdio tools respect tool grants, destination constraints, cancellation, and unknown-outcome handling.
- [ ] Each enabled search provider performs a bounded authenticated query; quota/error responses and provider billing match the selected funding policy.
- [ ] Stripe test Checkout, Portal, subscription renewal/change/cancellation, duplicate/out-of-order events, refunds/disputes, and interrupted settlement reconcile correctly.
- [ ] Stripe's default Portal is saved for the intended account/mode and prices. The enabled destination uses its own signing secret, all fourteen selected event types, and a compatible snapshot-event API version. Delivery passes Vercel protection and updates the application ledger; a redirect or saved credential alone is not a pass.
- [ ] Resend delivers verification and reset mail from the verified sender to controlled real inboxes.
- [ ] Webhook receivers verify signatures, deduplicate stable event IDs, tolerate ordering differences, and recover through retries/replay.

## Dashboard, API, CLI, and reporting

- [ ] Public docs, API reference, OpenAPI, canonical metadata, sitemap, Markdown, and agent indexes match the deployed build.
- [ ] Dashboard/API/CLI see externally created runs and updated file/Git state. Navigation preserves the shared refresh subscription.
- [ ] The deployed edge flushes SSE, supports bounded durations, reconnects after rotation, and preserves detailed replay. Permission/organization changes prevent leakage.
- [ ] CLI package installation, device login, worktrees, streaming, explicit file transfer, and interrupted-operation recovery work on supported platforms.
- [ ] Customer usage and separate operator REST/MCP reports enforce scope and contact-data restrictions, record observations, and expose missing sources.
- [ ] No prompts, secrets, customer files, or raw tool payloads enter general analytics or public reports.

## Capacity and release controls

- [ ] Required CI, package, native, browser, coverage, and mutation checks pass on the release revision with synthetic fixtures and no production secrets.
- [ ] Quiet-host sustained and burst tests verify limits, worktree ordering, fair opportunities for new accounts, cancellation, expiry, and worker failure.
- [ ] Vendor Sandbox/model quotas, database connection budget, function duration, image access, and region headroom are verified before raising the ceiling.
- [ ] Monitor active executions, eligible backlog, oldest wait, waiting by account, submission-to-start latency, maintenance age, and financial drift.
- [ ] Neon CPU, connections, database/history growth, latency, and billed active compute are monitored. Capacity and cost estimates account for Cron/polling that can prevent suspension.
- [ ] Rollback/drain and incident procedures are rehearsed. A named operator owns support and monitoring.
- [ ] Private vulnerability reporting, maintainer contact, artifact publication, and applicable policy pages are ready before announcing general availability.

## Current evidence

Custom managed models additionally require migrations through 058, matching API/maintenance/clients, a published and audited wrapper registry digest selected by the reviewed runtime profile (or an explicit operator override), and qualified RunPod account/hardware. Migration 057 corrects an earlier pre-launch NOT NULL scheduling constraint without resetting saved data; 058 persists the separate model-readiness clock. Verify staged allocation/readiness deadlines, scheduled stop precedence and retained owner-only probe diagnostics after cleanup with the matching controller/dashboard build. Both profiles supply their immutable defaults without customer environment configuration; `MODEL_SERVING_IMAGE` and `MODEL_DECISION_SERVING_IMAGE` remain installation-wide override settings. Verify protected provider ingress, actual pinned-model loading, automatic replacement, concurrent JSON/SSE/cancellation where supported, drain/update/rollback, scheduled stop, confirmed deletion and delayed billing. The [managed native acceptance](../projects/hugging-face-model-deployments-tech-design.md#corrected-managed-native-acceptance) records real official Kev serving, two loaded workers and normal cleanup; it does not qualify a different deployed application environment. The [current setup record](../projects/hugging-face-model-deployments-tech-design.md#15-database-backed-customer-setup) owns refreshed chat evidence and its remaining gates. No live acceptance or latency claim follows from CPU/lifecycle fixtures alone. Keep maintenance active for owned cleanup when paid execution is disabled; see [custom model release evidence](../projects/hugging-face-model-deployments-tech-design.md#12-verification-rollout-and-rollback).

Use [implementation status](../status/README.md), [testing and CI](../engineering/testing.md), [development-mode acceptance](../engineering/testing/development-modes.md), [live integration results](../engineering/testing/live-integrations.md), [Workflow history](../features/execution/workflow-history.md), and [dashboard stream verification](../features/dashboard/live-refresh/verification.md). Record a pass only for the specific environment and behavior actually exercised.

## Slack triggers and scheduled tasks

Apply migration 028 and verify the existing maintenance worker/cron. Use the [Slack setup guide](../features/triggers/slack.md) with a synthetic test workspace and the [trigger acceptance checklist](../engineering/testing/triggers.md#remaining-live-acceptance). Verify the public HTTPS callback, signed challenge, bot/channel permissions, threaded reply and scheduled run before enabling customer automation. Local fixtures do not prove Slack callback timing or Vercel cron delivery. Real model execution requires a separately approved budget.

## Model catalog acceptance

Apply migration 029 and run `pnpm models:status` in the intended environment. Verify hourly maintenance refresh across instances, provider-list entitlements, sanitized discovery failures, cache recovery after a cold start, and OpenRouter pricing/capability eligibility. Direct-provider price changes require a reviewed policy release; compare policy prices with vendor invoices before launch. Native execution acceptance still requires separately approved inference and sandbox budgets. No catalog refresh proves a complete agent journey.

For [Claude Haiku 5.5](../features/execution/models.md#claude-haiku-55-through-openrouter), deploy the API and any queued inference executors together. Under an approved budget verify both prompt tiers, cache reads and writes, OpenRouter price ceilings, exact BYOK credentials and managed charges against the provider statement. Drain accepted Haiku work before rolling back to a version without tiered settlement.
