import type { InferenceCreate, InferenceDefinition, ExplicitContext } from './decision';
import { assert } from './errors';
import { deploymentBinding } from './decision';
import type { CanonicalLookup } from './crypto';

/** A constrained decoder can emit fields in schema order. Keep this exact
 * subtree in both the request fingerprint and the prepared chat body, without
 * changing canonical ordering for the rest of the request.
 * See docs/features/decisions/implementation.md#provider-routing. */
export function chatSchemaLookup(
  input: unknown,
  definition?: InferenceCreate['definition'],
): CanonicalLookup | undefined {
  // A saved definition is unresolved at fingerprint time. Keep the exact
  // schema in that case so replay never conflates distinct provider requests.
  if (definition && 'question' in definition && definition.question.kind !== 'provider') return;
  if (!input || typeof input !== 'object' || !('response_format' in input)) return;
  const format = input.response_format;
  if (!format || typeof format !== 'object' || !('type' in format) || format.type !== 'json_schema') return;
  if (!('json_schema' in format)) return;
  const descriptor = format.json_schema;
  if (!descriptor || typeof descriptor !== 'object' || !('schema' in descriptor)) return;
  const schema = descriptor.schema;
  if (schema && typeof schema === 'object')
    return (value) => (value === schema ? JSON.stringify(schema) : undefined);
}

type PreparedInput = InferenceCreate & {
  definition: NonNullable<InferenceCreate['definition']>;
  context: NonNullable<InferenceCreate['context']>;
};

/** Native requests use the same durable executor without exposing its decision envelope. */
export function normalizeInferenceInput(
  input: InferenceCreate,
  organizationId: string,
  kind: 'inference' | 'bounded_agent' = 'inference',
): PreparedInput {
  if (input.definition) {
    assert(
      !deploymentBinding(input.model_binding),
      422,
      'unsupported_model_capability',
      'Custom deployments accept native protocol input without a decision definition.',
    );
    assert(input.context, 400, 'context_required', 'Supply context when using a decision definition.');
    return { ...input, definition: input.definition, context: input.context };
  }
  assert(
    kind === 'inference',
    400,
    'definition_required',
    'Bounded agents require a definition and context.',
  );
  assert(input.limits, 400, 'limits_required', 'Supply spending, output-token and timeout limits.');
  const definition: InferenceDefinition = {
    revision: 'native-provider/1',
    prompt: 'Native provider request',
    question: { kind: 'provider' },
    input_schema: {},
    output_schema: {},
    // This native envelope is internal; deployment authority is the explicit
    // resource grant, separate from typed decision-model eligibility.
    allowed_models: deploymentBinding(input.model_binding)
      ? []
      : [{ provider: input.model_binding.provider, model: input.model_binding.model }],
    limits: input.limits,
  };
  const context: ExplicitContext = {
    schema_version: 1,
    template_revision: 'native-provider/1',
    audience: { kind: 'application', id: input.workspace_id ?? organizationId },
    items: [],
    complete: true,
    truncated: false,
    consistency: 'snapshot',
    observed_at: new Date().toISOString(),
    dependency_tokens: {},
  };
  return { ...input, definition, context: input.context ?? context };
}
