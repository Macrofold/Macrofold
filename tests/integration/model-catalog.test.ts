import pg from 'pg';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authPool, credentialPool, pool, transaction, lock } from '../../packages/db';
import { config } from '../../packages/core/src/config';
import {
  cachedModels,
  models,
  selectedModel,
  prepareOpenRouterModel,
  currentSelectedModel,
  refreshModelCatalog,
  refreshExpiredOpenRouterCatalog,
  type CatalogCacheRow,
  type ModelCatalogSource,
} from '../../packages/core/src/model-catalog';
import { type DiscoveredModel, modelProviders } from '../../packages/core/src/model-policy';
import { fixtureAccount, retireFixtureRuns } from '../fixtures/account';
import { haiku } from '../fixtures/openrouter-haiku';
import { Macrofold } from '../../sdk/typescript/src/index';
import { handleApi } from '../../packages/core/src/http';
import { saveConnection } from '../../packages/core/src/connections';
import { credit } from '../../packages/core/src/ledger';
import { getRun } from '../../packages/core/src/runs';
import { advanceCloudRun } from '../../packages/core/src/cloud-engine';
import { FaultMachine } from '../fixtures/cloud-machine';
import { runtimeToken } from '../../packages/core/src/runtime-auth';
import { handleModelRequest, settleOrphanModelRequests } from '../../packages/core/src/model-gateway';
import { id, sha256 } from '../../packages/core/src/crypto';
import { prepareInference } from '../../packages/core/src/inferences';

const original = { ...config };
const routed = (price = '0.00000075'): DiscoveredModel[] => [
  {
    id: 'openai/gpt-5.4-mini',
    name: 'Routed fixture',
    tools: true,
    context_tokens: 128000,
    output_tokens: 8192,
    text: true,
    pricing: { prompt: price, completion: '0.0000045', request: '0' },
  },
];
function barrier() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
beforeEach(async () => {
  await pool.query(
    'UPDATE model_catalog_cache SET models=NULL,fetched_at=NULL,refresh_after=now(),refresh_token=NULL,last_error=NULL',
  );
});
afterEach(async () => {
  Object.assign(config, original);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // Catalog metadata is shared across tenants; do not leak snapshots or due refreshes into other suites.
  await pool.query(
    "UPDATE model_catalog_cache SET models=NULL,fetched_at=NULL,refresh_after=now()+interval '1 day',refresh_token=NULL,last_error=NULL",
  );
});
afterAll(async () => {
  await Promise.all([pool.end(), authPool.end(), credentialPool.end()]);
});

it('reads built-in defaults without environment JSON or discovery and leaves simulation free', async () => {
  expect(await models()).toMatchObject([{ id: 'fixture-model', enabled: true, simulated: true }]);
  config.execution = 'docker';
  expect((await models()).filter((model) => model.enabled).map((model) => model.id)).toEqual([
    'gpt-5.4-mini',
    'claude-sonnet-4-6',
    'claude-haiku-4-5-20251001',
  ]);
  expect(
    (await pool.query('SELECT fetched_at FROM model_catalog_cache')).rows.every(
      (row) => row.fetched_at === null,
    ),
  ).toBe(true);
});

it('coordinates concurrent refreshers without holding a connection through discovery', async () => {
  const entered = barrier(),
    gate = barrier();
  const source = vi.fn<ModelCatalogSource>(async (provider) => {
    if (provider === 'openai') {
      entered.release();
      await gate.promise;
    }
    return provider === 'openrouter' ? routed() : [{ id: 'model', name: 'Fixture' }];
  });
  const first = refreshModelCatalog(source);
  await entered.promise;
  try {
    expect((await refreshModelCatalog(source)).model_catalog_refreshed).toBe(2);
  } finally {
    gate.release();
  }
  expect((await first).model_catalog_refreshed).toBe(1);
  for (const provider of modelProviders)
    expect(source.mock.calls.filter(([called]) => called === provider)).toHaveLength(1);
  expect((await refreshModelCatalog(source)).model_catalog_refreshed).toBe(0);
});

it('retains complete snapshots on failure, sanitizes errors, and retries only after backoff', async () => {
  await refreshModelCatalog(async (provider) => (provider === 'openrouter' ? routed() : []));
  await pool.query("UPDATE model_catalog_cache SET refresh_after=now() WHERE provider='openrouter'");
  const failing = vi.fn<ModelCatalogSource>(async () => {
    throw new Error('private-key-provider-error');
  });
  expect(await refreshModelCatalog(failing)).toEqual({ model_catalog_refreshed: 0, model_catalog_failed: 1 });
  const cached = (await pool.query("SELECT * FROM model_catalog_cache WHERE provider='openrouter'")).rows[0];
  expect(cached.models).toEqual(routed());
  expect(cached.last_error).toBe('discovery_failed');
  expect(cached.refresh_after.getTime()).toBeGreaterThan(Date.now() + 290000);
  await refreshModelCatalog(failing);
  expect(failing).toHaveBeenCalledTimes(1);
});

it('recovers an expired claim and fences a late response from the replaced worker', async () => {
  await pool.query(
    "UPDATE model_catalog_cache SET refresh_after=now()+interval '1 day' WHERE provider<>'openrouter'",
  );
  const entered = barrier(),
    gate = barrier();
  const first = refreshModelCatalog(async () => {
    entered.release();
    await gate.promise;
    return routed();
  });
  await entered.promise;
  try {
    await pool.query(
      "UPDATE model_catalog_cache SET refresh_after=now()-interval '1 second' WHERE provider='openrouter'",
    );
    expect((await refreshModelCatalog(async () => routed('0.000002'))).model_catalog_refreshed).toBe(1);
  } finally {
    gate.release();
  }
  expect((await first).model_catalog_refreshed).toBe(0);
  expect(
    (await pool.query("SELECT models FROM model_catalog_cache WHERE provider='openrouter'")).rows[0].models,
  ).toEqual(routed('0.000002'));
});

it('disables stale dynamic prices and honors a complete empty provider response', async () => {
  config.execution = 'docker';
  await refreshModelCatalog(async (provider) => (provider === 'openrouter' ? routed() : []));
  expect((await models()).filter((model) => model.enabled).map((model) => model.id)).toEqual([
    'openai/gpt-5.4-mini',
  ]);
  const rows = (await pool.query<CatalogCacheRow>('SELECT * FROM model_catalog_cache')).rows;
  const snapshot = rows.find((row) => row.provider === 'openrouter')!;
  const enabledAt = (now: number) =>
    cachedModels(rows, now).find((model) => model.provider === 'openrouter')?.enabled;
  expect(enabledAt(snapshot.fetched_at!.getTime() + 86400000 - 1)).toBe(true);
  expect(enabledAt(snapshot.fetched_at!.getTime() + 86400000)).toBe(false);
  snapshot.fetched_at = null;
  expect(enabledAt(Date.now())).toBe(false);
  await pool.query(
    "UPDATE model_catalog_cache SET fetched_at=now()-interval '25 hours' WHERE provider='openrouter'",
  );
  expect((await models()).every((model) => !model.enabled)).toBe(true);
});

it('rejects duplicate or malformed snapshots instead of replacing the last complete catalog', async () => {
  await refreshModelCatalog(async (provider) => (provider === 'openrouter' ? routed() : []));
  await pool.query("UPDATE model_catalog_cache SET refresh_after=now() WHERE provider='openrouter'");
  expect((await refreshModelCatalog(async () => [...routed(), ...routed()])).model_catalog_failed).toBe(1);
  config.execution = 'docker';
  expect((await models()).find((model) => model.id === 'openai/gpt-5.4-mini')?.enabled).toBe(true);
});

it('leaves fresh pricing and the free simulator independent of metadata requests', async () => {
  const source = vi.fn<ModelCatalogSource>(async () => routed());
  await refreshExpiredOpenRouterCatalog(source);
  expect(source).not.toHaveBeenCalled();
  config.execution = 'docker';
  await refreshModelCatalog(async () => routed(), ['openrouter']);
  await refreshExpiredOpenRouterCatalog(source);
  expect(source).not.toHaveBeenCalled();
});

it('cancels request-owned discovery without retaining its full maintenance lease or saving a late snapshot', async () => {
  config.execution = 'docker';
  const entered = barrier();
  const abort = new AbortController();
  const deadlineAtMs = Date.now() + 2000;
  const reason = new Error('Synthetic catalog preparation deadline');
  const source: ModelCatalogSource = async (_provider, options) => {
    if (!options?.signal) throw new Error('Discovery must receive its request signal.');
    const signal = options.signal;
    entered.release();
    return new Promise<DiscoveredModel[]>((_resolve, reject) => {
      const stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
    });
  };
  const pending = refreshExpiredOpenRouterCatalog(source, { deadlineAtMs, signal: abort.signal });
  const rejected = expect(pending).rejects.toBe(reason);
  await entered.promise;
  abort.abort(reason);
  await rejected;
  const row = (
    await pool.query<CatalogCacheRow>("SELECT * FROM model_catalog_cache WHERE provider='openrouter'")
  ).rows[0];
  expect(row.fetched_at).toBeNull();
  expect(row.models).toBeNull();
  expect(row.refresh_after.getTime()).toBeLessThanOrEqual(deadlineAtMs);
  expect(row.last_error).toBeNull();
});

it.each(['missing', 'expired', 'failed'] as const)(
  'repairs %s inference pricing without a worker, preserving failure backoff and admission checks',
  async (state) => {
    const account = await fixtureAccount('Direct inference catalog');
    const client = new Macrofold({
      apiKey: account.key,
      baseURL: config.origin,
      retries: 0,
      fetch: async (url, init) => handleApi(new Request(url, init)),
    });
    await transaction(account.p.organizationId, (tx) =>
      credit(tx, account.p.organizationId, 1000000n, `catalog:${id()}`),
    );
    Object.assign(config, { execution: 'docker', orchestration: 'poller', allowPaid: true });
    vi.stubEnv('OPENROUTER_API_KEY', 'fixture-only');
    if (state !== 'missing') {
      await refreshModelCatalog(async () => routed(), ['openrouter']);
      await pool.query(
        "UPDATE model_catalog_cache SET fetched_at=now()-interval '25 hours',refresh_after=now() WHERE provider='openrouter'",
      );
    }
    expect((await models()).find((m) => m.provider === 'openrouter')?.enabled).toBe(false);
    const metadata = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe('https://openrouter.ai/api/v1/models');
      expect(init?.headers).toEqual({});
      if (state === 'failed') return new Response('upstream unavailable', { status: 503 });
      return Response.json({
        data: routed('0.000002').map((m) => ({
          id: m.id,
          name: m.name,
          pricing: m.pricing,
          context_length: m.context_tokens,
          top_provider: { max_completion_tokens: m.output_tokens },
          supported_parameters: ['tools'],
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        })),
      });
    });
    const inference = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe('https://openrouter.ai/api/v1/chat/completions');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-only');
      return Response.json({
        id: 'catalog-inference-fixture',
        model: routed()[0].id,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Synthetic catalog reply.' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      });
    });
    vi.stubGlobal('fetch', (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
      String(url) === 'https://openrouter.ai/api/v1/models' ? metadata(url, init) : inference(url, init),
    );
    const submit = () =>
      handleApi(
        new Request(`${config.origin}/v1/inferences`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${account.key}`,
            'content-type': 'application/json',
            'idempotency-key': id(),
          },
          body: JSON.stringify({
            model_binding: {
              provider: 'openrouter',
              model: routed()[0].id,
              billing_mode: 'managed',
            },
            input: {
              messages: [{ role: 'user', content: 'Synthetic catalog check.' }],
              max_tokens: 32,
            },
            limits: { max_cost_micro_usd: '20000', max_output_tokens: 32, timeout_seconds: 20 },
          }),
        }),
      );
    try {
      // A second submission reuses fresh metadata or honors the failed refresh's backoff.
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await submit();
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(state === 'failed' ? 400 : 200);
        if (state === 'failed') {
          expect(body).toMatchObject({ error: { code: 'decision_model_unavailable' } });
        } else {
          const run = await transaction(account.p.organizationId, (tx) => getRun(tx, body.run_id));
          expect(body).toMatchObject({ status: 'succeeded', result: { inference: { outcome: 'value' } } });
          expect(run.config.rate_card).toMatchObject({ input_micro_usd_per_million: '2000000' });
        }
      }
      expect(metadata).toHaveBeenCalledTimes(1);
      expect(inference).toHaveBeenCalledTimes(state === 'failed' ? 0 : 2);
      expect((await client.billing.get()).reserved_micro_usd).toBe('0');
      if (state === 'failed') {
        const count = await transaction(account.p.organizationId, (tx) => tx.query('SELECT id FROM runs'));
        expect(count.rows).toHaveLength(0);
      }
    } finally {
      await retireFixtureRuns(account.p.organizationId);
    }
  },
);

it('preserves strict chat schema order on the wire and in the inference replay identity', async () => {
  const { p, key } = await fixtureAccount('Ordered output schema');
  const client = new Macrofold({
    apiKey: key,
    baseURL: config.origin,
    retries: 0,
    fetch: async (url, init) => handleApi(new Request(url, init)),
  });
  await transaction(p.organizationId, (tx) => credit(tx, p.organizationId, 1000000n, `catalog:${id()}`));
  await refreshModelCatalog(async () => routed(), ['openrouter']);
  Object.assign(config, { execution: 'docker', orchestration: 'poller', allowPaid: true });
  vi.stubEnv('OPENROUTER_API_KEY', 'fixture-only');
  const model = routed()[0].id;
  const inference = vi.fn<typeof fetch>(async () =>
    Response.json({
      model,
      choices: [
        { index: 0, message: { role: 'assistant', content: '{"tickets":[]}' }, finish_reason: 'stop' },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 10 },
    }),
  );
  vi.stubGlobal('fetch', inference);

  const change = {
    type: 'object',
    properties: {
      mode: { type: 'string' },
      kind: { type: 'string', const: 'known' },
      code: { type: 'string' },
    },
    required: ['mode', 'kind', 'code'],
    additionalProperties: false,
  };
  const known = {
    type: 'object',
    properties: { ticketId: { type: 'string' }, requiresReview: { type: 'boolean' }, change },
    required: ['ticketId', 'requiresReview', 'change'],
    additionalProperties: false,
  };
  const other = {
    type: 'object',
    properties: { label: { type: 'string' }, kind: { type: 'string', const: 'other' } },
    required: ['label', 'kind'],
    additionalProperties: false,
  };
  const schema = {
    type: 'object',
    properties: { tickets: { type: 'array', items: { anyOf: [known, other] } } },
    required: ['tickets'],
    additionalProperties: false,
  };
  const response_format = { type: 'json_schema', json_schema: { name: 'tickets', strict: true, schema } };
  const messages = [{ role: 'user', content: 'List the tickets that need changes.' }];
  const model_binding = { provider: 'openrouter', model, billing_mode: 'managed' } as const;
  const limits = { max_cost_micro_usd: '20000', max_output_tokens: 128, timeout_seconds: 20 };
  const options = { idempotencyKey: id() };
  const request = { model_binding, input: { messages, response_format }, limits };
  try {
    const first = await client.inferences.create(request, options);
    expect(first.status).toBe('succeeded');
    const [url, init] = inference.mock.calls[0];
    expect(String(url)).toBe('https://openrouter.ai/api/v1/chat/completions');
    const wire = String(init?.body);
    // Deep equality ignores object key order, which guides strict output generation.
    expect(wire).toContain(`"schema":${JSON.stringify(schema)}`);
    expect(JSON.parse(wire)).toMatchObject({ model, messages, response_format });
    expect(first.result?.inference?.provider_request_digest).toBe(sha256(wire));

    const reordered = { limits, input: { response_format, messages }, model_binding };
    expect((await client.inferences.create(reordered, options)).run_id).toBe(first.run_id);
    // Move just one nested property, keeping required and anyOf arrays unchanged.
    const { mode, kind, code } = change.properties;
    change.properties = { kind, mode, code };
    await expect(client.inferences.create(request, options)).rejects.toMatchObject({
      status: 409,
      code: 'idempotency_conflict',
    });
    expect(inference).toHaveBeenCalledOnce();
  } finally {
    await retireFixtureRuns(p.organizationId);
  }
});

it('keeps the cached Haiku tier isolated from caller projections', async () => {
  config.execution = 'docker';
  await refreshModelCatalog(async () => [haiku], ['openrouter']);
  const selection = await selectedModel(pool, haiku.id, 'openrouter');
  if (!selection?.model.short_prompt) throw new Error('Expected a tiered Haiku quote.');
  selection.model.short_prompt.input_micro_usd_per_million = '1';
  expect((await selectedModel(pool, haiku.id, 'openrouter'))?.model.short_prompt).toMatchObject({
    input_micro_usd_per_million: '100000',
  });
});

it('reserves the Haiku 5.5 ceiling but settles short OpenRouter BYOK prompts at their own tier', async () => {
  const { p, key } = await fixtureAccount('Haiku inference');
  const client = new Macrofold({
    apiKey: key,
    baseURL: config.origin,
    retries: 0,
    fetch: async (url, init) => handleApi(new Request(url, init)),
  });
  const connection = await transaction(p.organizationId, (tx) =>
    saveConnection(tx, p, {
      name: 'Haiku fixture',
      kind: 'model',
      provider: 'openrouter',
      auth_method: 'api_key',
      secret: 'fixture-byok',
    }),
  );
  const model = haiku.id;
  await refreshModelCatalog(async () => [haiku], ['openrouter']);
  Object.assign(config, { execution: 'docker', orchestration: 'poller', allowPaid: true });
  const listing = (await client.models.list()).data.find((route) => route.id === model);
  expect(listing).toMatchObject({
    enabled: true,
    harnesses: [],
    input_micro_usd_per_million: '500000',
    output_micro_usd_per_million: '2500000',
  });
  expect(listing).not.toHaveProperty('short_prompt');
  vi.stubEnv('OPENROUTER_API_KEY', 'fixture-managed');
  const input = { messages: [{ role: 'user', content: 'Synthetic prompt' }], max_tokens: 32 };
  const reasoning = { effort: 'medium' } as const;
  const expectedBody = {
    ...input,
    model,
    reasoning,
    provider: { allow_fallbacks: false, max_price: { prompt: 0.5, completion: 2.5, request: 0 } },
  };
  const inference = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-byok');
    expect(JSON.parse(String(init?.body))).toEqual(expectedBody);
    return Response.json({
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 10 },
        cost: 0.00001345,
      },
    });
  });
  vi.stubGlobal('fetch', inference);
  const submit = (budget: number, idempotencyKey = id()) =>
    client.inferences.create(
      {
        model_binding: {
          provider: 'openrouter',
          model,
          billing_mode: 'byok',
          provider_connection_id: connection.id,
        },
        input,
        model_parameters: { reasoning },
        limits: { max_cost_micro_usd: String(budget), max_output_tokens: 32, timeout_seconds: 20 },
      },
      { idempotencyKey },
    );
  // Long-tier input with cache writes costs 1 micro-USD per token at most.
  const ceiling = Buffer.byteLength(JSON.stringify(expectedBody)) + 1024 + 32 * 2.5;
  try {
    await expect(submit(ceiling - 1)).rejects.toMatchObject({ status: 402, code: 'run_budget_exhausted' });
    expect(inference).not.toHaveBeenCalled();
    const requestKey = id();
    const result = await submit(ceiling, requestKey);
    expect(result.status).toBe('succeeded');
    expect(result.result?.inference).toMatchObject({
      outcome: 'value',
      usage: {
        input_tokens: '100',
        output_tokens: '10',
        cached_input_tokens: '20',
        cache_write_input_tokens: '10',
      },
      billing: {
        billing_mode: 'byok',
        charged_micro_usd: '0',
        reserved_micro_usd: String(ceiling),
        budget_cost_micro_usd: '16',
        provider_reported_cost_usd: 0.00001345,
        provisional: false,
      },
    });
    expect((await submit(ceiling, requestKey)).run_id).toBe(result.run_id);
    expect(inference).toHaveBeenCalledTimes(1);
  } finally {
    await retireFixtureRuns(p.organizationId);
  }
});

it('freezes admitted prices through refresh, gateway settlement, cancellation, and persistence', async () => {
  const account = await fixtureAccount('Catalog prices');
  const client = new Macrofold({
    apiKey: account.key,
    baseURL: config.origin,
    retries: 0,
    fetch: async (url, init) => handleApi(new Request(url, init)),
  });
  await transaction(account.p.organizationId, (tx) =>
    credit(tx, account.p.organizationId, 10000000n, `catalog:${id()}`),
  );
  await refreshModelCatalog(async (provider) => (provider === 'openrouter' ? routed() : undefined));
  Object.assign(config, { execution: 'docker', orchestration: 'poller', allowPaid: true });
  vi.stubEnv('OPENROUTER_API_KEY', 'fixture-only');
  vi.stubEnv('COMPUTE_MICRO_USD_PER_MINUTE', '0');
  // Other suites retain synthetic active/background runs. Give this pricing journey
  // one free slot and interactive priority without bypassing the actual SQL scheduler.
  const active = (
    await pool.query(
      "SELECT count(*)::integer AS count FROM reporting.scheduling_runs WHERE status IN ('provisioning','running','waiting_for_input','persisting')",
    )
  ).rows[0].count;
  vi.stubEnv('GLOBAL_CONCURRENT_RUN_LIMIT', String(active + 1));
  const before = (await client.models.list()).data.find((model) => model.id === 'openai/gpt-5.4-mini');
  expect(before?.enabled).toBe(true);
  const workspace = await client.workspaces.create({ name: 'Rate snapshot' });
  const accepted = await client.runs.create({
    workspace_id: workspace.id,
    harness: 'opencode',
    model: 'openai/gpt-5.4-mini',
    billing_mode: 'managed',
    scheduling_class: 'interactive',
    prompt: 'Fixture',
    limits: { timeout_seconds: 60, max_cost_micro_usd: '2000000' },
  });
  await pool.query("UPDATE model_catalog_cache SET refresh_after=now() WHERE provider='openrouter'");
  await refreshModelCatalog(async () => routed('0.000003'));
  const after = (await client.models.list()).data.find((model) => model.id === 'openai/gpt-5.4-mini');
  expect(after).toMatchObject({ input_micro_usd_per_million: '3000000' });
  expect(after?.rate_card_version).not.toBe(before?.rate_card_version);
  const saved = () => transaction(account.p.organizationId, (tx) => getRun(tx, accepted.run_id));
  expect((await saved()).config.rate_card?.input_micro_usd_per_million).toBe('750000');
  const machine = new FaultMachine();
  for (let step = 0; step < 15; step++) {
    await advanceCloudRun(account.p.organizationId, accepted.run_id, machine);
    if ((await saved()).execution_binding?.phase === 'poll') break;
  }
  const run = await saved();
  expect(run.status).toBe('running');
  const capability = runtimeToken({
    organization: account.p.organizationId,
    run: run.id,
    lease: run.lease_generation,
    expires: Date.now() + 60000,
  });
  const request = () =>
    new Request(`${config.origin}/runtime/runs/${run.id}/model/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${capability}` },
      body: JSON.stringify({
        model: 'openai/gpt-5.4-mini',
        messages: [{ role: 'user', content: 'Fixture' }],
        max_tokens: 10,
      }),
    });
  const transport = vi.fn<typeof fetch>(async (_url, init) => {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-only');
    expect(JSON.parse(String(init?.body)).provider.max_price).toEqual({
      prompt: 0.75,
      completion: 4.5,
      request: 0,
    });
    return Response.json({ usage: { prompt_tokens: 100, completion_tokens: 10 }, choices: [] });
  });
  expect((await handleModelRequest(request(), run.id, 'v1/chat/completions', transport)).status).toBe(200);
  expect((await saved()).cost_micro_usd).toBe('120');
  await client.runs.cancel(run.id);
  for (let step = 0; step < 60; step++)
    if ((await advanceCloudRun(account.p.organizationId, run.id, machine)).done) break;
  expect(await client.runs.get(run.id)).toMatchObject({
    status: 'cancelled',
    persistence_status: 'verified',
    cost_micro_usd: '120',
  });
  expect((await client.billing.get()).reserved_micro_usd).toBe('0');
  expect(machine.starts).toBe(1);
  expect(transport).toHaveBeenCalledTimes(1);
  // Reconciliation must never obtain substitute prices for a missing accepted rate card.
  await transaction(account.p.organizationId, async (tx) => {
    await tx.query("UPDATE runs SET config=config-'rate_card' WHERE id=$1", [run.id]);
    await tx.query("UPDATE gateway_requests SET status='in_flight' WHERE run_id=$1", [run.id]);
  });
  await expect(settleOrphanModelRequests(account.p.organizationId, run.id)).rejects.toMatchObject({
    code: 'rate_card_unavailable',
  });
});

it('reuses unchanged discovery payloads while current revisions and expiry govern every selection', async () => {
  config.execution = 'docker';
  await refreshModelCatalog(async () => routed(), ['openrouter']);
  const selected = await selectedModel(pool, routed()[0].id, 'openrouter');
  expect(selected?.model).toMatchObject({ enabled: true, input_micro_usd_per_million: '750000' });
  if (!selected) throw new Error('Expected selected fixture model.');
  // A caller may change its own projection without mutating shared cached data.
  const changed = await selectedModel(pool, routed()[0].id, 'openrouter');
  changed!.model.harnesses.length = 0;
  changed!.model.enabled = false;
  expect((await selectedModel(pool, routed()[0].id, 'openrouter'))?.model).toMatchObject({
    enabled: true,
    harnesses: ['opencode', 'hermes', 'deepseek', 'pi'],
  });
  await pool.query(
    "UPDATE model_catalog_cache SET fetched_at=now()-interval '25 hours' WHERE provider='openrouter'",
  );
  // Expiry is mutable authority; it cannot be cached with immutable prices.
  expect((await currentSelectedModel(pool, selected)).enabled).toBe(false);
  expect((await selectedModel(pool, routed()[0].id, 'openrouter'))?.model.enabled).toBe(false);
  await pool.query("UPDATE model_catalog_cache SET fetched_at=now() WHERE provider='openrouter'");
  expect((await currentSelectedModel(pool, selected)).enabled).toBe(true);
  await pool.query("UPDATE model_catalog_cache SET models=$1 WHERE provider='openrouter'", [
    JSON.stringify(routed('0.000002')),
  ]);
  // Even an out-of-band catalog write rotates the version. Admission rejects
  // rather than loading replacement terms under its financial/resource locks.
  await expect(currentSelectedModel(pool, selected)).rejects.toMatchObject({ code: 'model_terms_changed' });
  expect((await selectedModel(pool, routed()[0].id, 'openrouter'))?.model).toMatchObject({
    enabled: true,
    input_micro_usd_per_million: '2000000',
  });
  expect((await models()).find((entry) => entry.id === routed()[0].id)).toMatchObject({
    enabled: true,
    input_micro_usd_per_million: '2000000',
  });
  await pool.query("UPDATE model_catalog_cache SET models='[]' WHERE provider='openrouter'");
  expect(await selectedModel(pool, routed()[0].id, 'openrouter')).toBeUndefined();
});

it('keeps immutable catalog identity across refresh claims and identical snapshots', async () => {
  config.execution = 'docker';
  await refreshModelCatalog(async () => routed(), ['openrouter']);
  const selected = await selectedModel(pool, routed()[0].id, 'openrouter');
  if (!selected) throw new Error('Expected selected fixture model.');
  await pool.query("UPDATE model_catalog_cache SET refresh_after=now() WHERE provider='openrouter'");
  await refreshModelCatalog(async () => routed(), ['openrouter']);
  expect((await selectedModel(pool, routed()[0].id, 'openrouter'))?.revision).toBe(selected.revision);
  expect((await currentSelectedModel(pool, selected)).enabled).toBe(true);
});

it('keeps reviewed direct-provider defaults consistent with public listings when discovery is absent', async () => {
  config.execution = 'docker';
  await pool.query("DELETE FROM model_catalog_cache WHERE provider='openai'");
  try {
    const selected = await selectedModel(pool, 'gpt-5.4-mini');
    expect(selected).toMatchObject({ revision: null, model: { id: 'gpt-5.4-mini', enabled: true } });
    if (!selected) throw new Error('Expected reviewed direct-provider default.');
    expect(await currentSelectedModel(pool, selected)).toEqual(
      (await models()).find((entry) => entry.id === 'gpt-5.4-mini'),
    );
    await pool.query("INSERT INTO model_catalog_cache(provider) VALUES('openai')");
    await expect(currentSelectedModel(pool, selected)).rejects.toMatchObject({ code: 'model_terms_changed' });
  } finally {
    await pool.query("INSERT INTO model_catalog_cache(provider) VALUES('openai') ON CONFLICT DO NOTHING");
  }
});

it('prepares fresh OpenRouter selection with one catalog read and no discovery call', async () => {
  config.execution = 'docker';
  await refreshModelCatalog(async () => routed(), ['openrouter']);
  const source = vi.fn<ModelCatalogSource>(async () => routed());
  await prepareOpenRouterModel(routed()[0].id, source, { deadlineAtMs: Date.now() + 2000 });
  const queries = vi.spyOn(pg.Client.prototype, 'query');
  const selected = await prepareOpenRouterModel(routed()[0].id, source, { deadlineAtMs: Date.now() + 2000 });
  const catalogReads = queries.mock.calls.filter(([query]) => {
    const value: unknown = query;
    const text =
      typeof value === 'string'
        ? value
        : value && typeof value === 'object' && 'text' in value
          ? value.text
          : '';
    return typeof text === 'string' && text.includes('FROM model_catalog_cache');
  });
  queries.mockRestore();
  expect(selected?.model.enabled).toBe(true);
  expect(source).not.toHaveBeenCalled();
  expect(catalogReads).toHaveLength(1);
});

it.each(['revision', 'expiry'] as const)(
  'rechecks catalog %s after the actual shared-capacity wait',
  async (change) => {
    const account = await fixtureAccount(`Catalog wait ${change}`);
    const key = (
      await transaction(account.p.organizationId, (tx) =>
        tx.query<{ id: string }>('SELECT id FROM api_keys WHERE organization_id=$1 AND key_hash=$2', [
          account.p.organizationId,
          sha256(account.key),
        ]),
      )
    ).rows[0];
    const principal = { ...account.p, id: key.id, kind: 'api_key' as const };
    await transaction(principal.organizationId, (tx) =>
      credit(tx, principal.organizationId, 1000000n, `fixture:${id()}`),
    );
    config.execution = 'docker';
    config.allowPaid = true;
    vi.stubEnv('OPENROUTER_API_KEY', 'fixture-key-no-provider-account');
    await refreshModelCatalog(async () => routed(), ['openrouter']);
    const prepared = await prepareInference(
      principal,
      {
        model_binding: { provider: 'openrouter', model: routed()[0].id, billing_mode: 'managed' },
        input: { messages: [{ role: 'user', content: 'No provider execution' }] },
        limits: { max_cost_micro_usd: '10000', timeout_seconds: 30, max_output_tokens: 100 },
      },
      'inference',
      true,
    );
    const locked = barrier(),
      release = barrier();
    const holder = transaction(null, async (tx) => {
      await lock(tx, 'capacity:global');
      locked.release();
      await release.promise;
      if (change === 'revision')
        await tx.query("UPDATE model_catalog_cache SET models='[]' WHERE provider='openrouter'");
      else
        await tx.query(
          "UPDATE model_catalog_cache SET fetched_at=clock_timestamp()-interval '25 hours' WHERE provider='openrouter'",
        );
    });
    await locked.promise;
    let candidatePid = 0;
    const candidate = transaction(principal.organizationId, async (tx) => {
      candidatePid = (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      return prepared.commit(tx, principal);
    });
    const rejected = expect(candidate).rejects.toMatchObject({
      code: change === 'revision' ? 'model_terms_changed' : 'decision_model_unavailable',
    });
    try {
      await expect
        .poll(async () =>
          candidatePid
            ? (
                await pool.query<{ n: number }>('SELECT cardinality(pg_blocking_pids($1)) AS n', [
                  candidatePid,
                ])
              ).rows[0].n
            : 0,
        )
        .toBeGreaterThan(0);
    } finally {
      release.release();
    }
    try {
      await holder;
      await rejected;
      await transaction(principal.organizationId, async (tx) => {
        expect(
          (await tx.query('SELECT id FROM runs WHERE organization_id=$1', [principal.organizationId])).rows,
        ).toEqual([]);
        expect(
          (
            await tx.query('SELECT reserved_micro_usd FROM organizations WHERE id=$1', [
              principal.organizationId,
            ])
          ).rows[0].reserved_micro_usd,
        ).toBe('0');
      });
    } finally {
      await prepared.dispose();
      await retireFixtureRuns(principal.organizationId);
    }
  },
);
