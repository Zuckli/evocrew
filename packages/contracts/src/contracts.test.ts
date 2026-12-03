import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  SCHEMA_VERSION,
  approvalRequestDecisionBodySchema,
  approvalRequestDecisionResultSchema,
  approvalRequestViewSchema,
  assetVersionViewSchema,
  attemptTransitions,
  canTransition,
  resourceLeaseTransitions,
  commandEnvelopeV2Schema,
  conversationSseWireEventSchema,
  decisionViewSchema,
  errorEnvelopeSchema,
  executionFenceSchema,
  hasForbiddenPublicKey,
  httpStatusForErrorCode,
  legacyProjectSseWireSchema,
  contextManifestV2Schema,
  pageSchema,
  publicRunEventPayloadSchemas,
  renewActivationRequestSchema,
  runEventSseWireSchema,
  runProgressV2Schema,
  sourceMappingSchema,
  streamIdSchema,
  typedAdapterResultSchema,
  uploadCompleteResponseSchema,
  workerEventBatchSchema,
  idSchema,
  capabilitiesResponseSchema,
  sideChatResponseSchema,
  bindingViewSchema,
  memoryVersionViewSchema,
  resourceLeaseObservationSchema,
  recoveryPlanSchema,
} from './index.js';

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));

/** fixture 只允许引用白名单 schema，避免测试与实现互相自证。 */
const SCHEMAS: Record<string, z.ZodType> = {
  commandEnvelopeV2Schema,
  errorEnvelopeSchema,
  approvalRequestViewSchema,
  approvalRequestDecisionResultSchema,
  approvalRequestDecisionBodySchema,
  uploadCompleteResponseSchema,
  assetVersionViewSchema,
  renewActivationRequestSchema,
  executionFenceSchema,
  decisionViewSchema,
  legacyProjectSseWireSchema,
  conversationSseWireEventSchema,
  runEventSseWireSchema,
};

interface FixtureCase {
  name: string;
  schema: string;
  valid: boolean;
  value: unknown;
  note?: string;
}
interface FixtureFile {
  name: string;
  description: string;
  cases: FixtureCase[];
}

const fixtures = readdirSync(FIXTURE_DIR)
  .filter(file => file.endsWith('.json'))
  .sort()
  .map(file => ({ file, fixture: JSON.parse(readFileSync(`${FIXTURE_DIR}${file}`, 'utf8')) as FixtureFile }));

describe('SCHEMA_VERSION (v1 语义不变)', () => {
  it('stays 1 for legacy contracts', () => {
    expect(SCHEMA_VERSION).toBe(1);
  });
});

describe('fixtures', () => {
  it('ships the required scenario coverage', () => {
    const names = fixtures.map(item => item.fixture.name);
    expect(names).toEqual(
      expect.arrayContaining(['command-idempotency-conflict', 'approval-expiry', 'asset-unverified', 'lease-unknown', 'decision-unknown', 'sse-v1-v2-envelopes']),
    );
  });

  for (const { file, fixture } of fixtures) {
    describe(`${fixture.name} (${file})`, () => {
      for (const testCase of fixture.cases) {
        it(`${testCase.valid ? 'accepts' : 'rejects'} ${testCase.name}`, () => {
          const schema = SCHEMAS[testCase.schema];
          expect(schema, `unknown fixture schema ${testCase.schema}`).toBeDefined();
          const result = schema!.safeParse(testCase.value);
          expect(result.success, result.success ? '' : JSON.stringify(result.error.issues)).toBe(testCase.valid);
        });
      }
    });
  }
});

describe('common', () => {
  it('bounds id length', () => {
    expect(idSchema.safeParse('prj_demo-1').success).toBe(true);
    expect(idSchema.safeParse('').success).toBe(false);
    expect(idSchema.safeParse('x'.repeat(301)).success).toBe(false);
  });

  it('enforces has_more/next_cursor consistency on pages', () => {
    const page = pageSchema(idSchema, 2);
    const base = { snapshot_at: '2025-01-06T08:00:00.000Z', source_observed_at: '2025-01-06T08:00:00.000Z', projection_revision: 1 };
    expect(page.safeParse({ ...base, items: ['a'], has_more: false, next_cursor: null }).success).toBe(true);
    expect(page.safeParse({ ...base, items: ['a'], has_more: true, next_cursor: null }).success).toBe(false);
    expect(page.safeParse({ ...base, items: ['a'], has_more: false, next_cursor: 'cursor_2' }).success).toBe(false);
  });
});

describe('errors', () => {
  it('maps not_found domain codes to 404', () => {
    expect(httpStatusForErrorCode('project_not_found')).toBe(404);
    expect(httpStatusForErrorCode('idempotency_payload_conflict')).toBe(409);
  });
});

describe('lifecycle', () => {
  it('only allows declared transitions', () => {
    expect(canTransition(attemptTransitions, 'created', 'running')).toBe(true);
    expect(canTransition(attemptTransitions, 'succeeded', 'running')).toBe(false);
    expect(canTransition(resourceLeaseTransitions, 'released', 'active')).toBe(false);
  });
});

describe('commands', () => {
  const base = {
    command_id: 'cmd_1',
    idempotency_key: 'idem_1',
    project_id: 'prj_1',
    actor: { kind: 'user', id: 'usr_1' },
    issued_at: '2025-01-06T08:00:00.000Z',
  };

  it('rejects unknown command kinds', () => {
    expect(commandEnvelopeV2Schema.safeParse({ ...base, kind: 'DropDatabase', payload: {} }).success).toBe(false);
  });

  it('requires expected_revision for lifecycle writes', () => {
    const payload = { workitem_id: 'wi_1', work_revision: 1, reason: 'pause' };
    expect(commandEnvelopeV2Schema.safeParse({ schema_version: 2, kind: 'PauseWorkItem', payload }).success).toBe(false);
    expect(commandEnvelopeV2Schema.safeParse({ schema_version: 2, kind: 'PauseWorkItem', expected_revision: 2, payload }).success).toBe(true);
  });
});

describe('context-manifest', () => {
  const manifest = {
    schema_version: 2,
    id: 'cm_1',
    digest: 'sha256:0123456789abcdef0123456789abcdef',
    activation_context: {
      kind: 'leader_decision',
      tenant_id: 't_1',
      project_id: 'prj_1',
      team_id: 'tm_1',
      leader_id: 'mbr_leader',
      lane_id: 'lane_1',
      leader_epoch: 1,
      mailbox_watermark: '3',
      input_message_ids: [],
      source_revision: 4,
      plan_digest: 'sha256:0123456789abcdef0123456789abcdef',
      policy_version: 2,
      global_epoch: 5,
      project_epoch: 6,
      authority_epoch: 'pe_1',
      context_manifest_id: 'cm_1',
    },
    model: { provider: 'p', id: 'm' },
    pi_version: '1.0.0',
    extension_versions: [],
    runner_profile_ref: 'rp_1',
    tools: [],
    business_context: { source_revision: 4, plan_revision: 1, plan_digest: 'sha256:0123456789abcdef0123456789abcdef', workitem_ref: null },
    memory_refs: [],
    asset_refs: [],
    mailbox_inputs: [],
    action_slots: [],
    reconciled_effects_highwater: '0',
    permission: { policy_version: 2, global_epoch: 5, project_epoch: 6 },
    missing_context: [],
  };

  it('accepts leader_decision manifests', () => {
    expect(contextManifestV2Schema.safeParse(manifest).success).toBe(true);
  });

  it('rejects member contexts carrying leader epoch', () => {
    const context = {
      ...manifest.activation_context,
      kind: 'workitem_execution',
      member_id: 'mbr_1',
      workitem_id: 'wi_1',
      work_revision: 1,
      binding_id: 'bd_1',
      binding_generation: 1,
      attempt_id: 'atm_1',
      attempt_epoch: 1,
      assigned_by_leader_epoch: 1,
      executor_role: 'member',
    };
    expect(contextManifestV2Schema.safeParse({ ...manifest, activation_context: context }).success).toBe(false);
  });
});

describe('worker-events', () => {
  it('requires contiguous local_seq', () => {
    const event = { local_seq: 2, kind: 'runtime.phase', payload: { phase: 'running', reason_code: null } };
    expect(workerEventBatchSchema.safeParse({ batch_id: 'b_1', events: [{ ...event, local_seq: 1 }, event] }).success).toBe(true);
    expect(workerEventBatchSchema.safeParse({ batch_id: 'b_1', events: [event, event] }).success).toBe(false);
  });

  it('rejects payloads that do not match the kind', () => {
    expect(workerEventBatchSchema.safeParse({ batch_id: 'b_1', events: [{ local_seq: 1, kind: 'checkpoint.ready', payload: {} }] }).success).toBe(false);
  });
});

describe('modules', () => {
  it('treats not_found as observation, not success', () => {
    const result = typedAdapterResultSchema.safeParse({ status: 'not_found', observation: { job_id: 'job_1' } });
    expect(result.success).toBe(false);
    expect(typedAdapterResultSchema.safeParse({ status: 'outcome_unknown', reason: 'timeout', reconcile_after: '2025-01-06T08:00:00.000Z', request_key: 'rk_1' }).success).toBe(true);
  });
});

describe('pm', () => {
  it('rejects records without source_revision', () => {
    expect(sourceMappingSchema.safeParse({ kind: 'issue', plane_project_id: 'p', plane_issue_id: 'i', project_id: 'prj_1', workitem_id: 'wi_1' }).success).toBe(false);
    expect(sourceMappingSchema.safeParse({ kind: 'project', plane_project_id: 'p', plane_issue_id: null, project_id: 'prj_1', workitem_id: null }).success).toBe(false);
  });
});

describe('capabilities', () => {
  it('requires evidence_at for every capability', () => {
    const response = {
      pm: { backend: 'plane', version: '1.0.0', fixture: false, capabilities: [{ name: 'issues.create', status: 'verified', evidence_at: '2025-01-06T08:00:00.000Z', evidence_ref: null }] },
      jobs: { platform: 'k8s', configured: false, capabilities: [] },
      inference: { engine: 'fixture', model: null },
      observed_at: '2025-01-06T08:00:00.000Z',
    };
    expect(capabilitiesResponseSchema.safeParse(response).success).toBe(true);
    expect(capabilitiesResponseSchema.safeParse({ ...response, pm: { ...response.pm, capabilities: [{ name: 'issues.create', status: 'verified' }] } }).success).toBe(false);
  });
});

describe('conversations', () => {
  it('rejects wrapped v1 conversation data', () => {
    expect(conversationSseWireEventSchema.safeParse({ event: 'message.delta', data: { data: { message_id: 'm', delta: 'x' }, observed_at: '2025-01-06T08:00:00.000Z' } }).success).toBe(false);
  });
});

describe('decisions', () => {
  it('requires confirmation reasons to be bounded strings', () => {
    const view = { decision_id: 'd', revision: 1, conversation_id: 'c', message_id: 'm', intent: 'deliver_project', decision: 'new_project', project_id: null, proposed_project_name: null, team_choice: { decision: 'create', team_id: null, leader_id: null, member_strategy: 'hire' }, rationale: 'r', evidence_refs: [], input_versions: { conversation_revision: 1, project_source_revisions: [], team_revisions: [] }, confidence: null, requires_user_confirm: true, confirmation_reasons: [''], state: 'proposed', supersedes: null, engine: 'rules', fallback_reason: null };
    expect(decisionViewSchema.safeParse(view).success).toBe(false);
    expect(decisionViewSchema.safeParse({ ...view, confirmation_reasons: ['low_confidence'] }).success).toBe(true);
  });
});

describe('run-view', () => {
  it('rejects percent outside 0..100', () => {
    expect(runProgressV2Schema.safeParse({ accepted: 1, total: 2, percent: 50, plan_revision: 1 }).success).toBe(true);
    expect(runProgressV2Schema.safeParse({ accepted: 1, total: 2, percent: 120, plan_revision: 1 }).success).toBe(false);
  });
});

describe('public-events', () => {
  it('validates stream ids', () => {
    expect(streamIdSchema.safeParse('project:prj_1:run:v1').success).toBe(true);
    expect(streamIdSchema.safeParse('project:prj_1').success).toBe(false);
  });

  it('detects private keys at any depth', () => {
    expect(hasForbiddenPublicKey({ payload: { nested: [{ thinking: 'x' }] } })).toBe('payload.nested.0.thinking');
    expect(hasForbiddenPublicKey({ payload: { summary: 'ok' } })).toBeNull();
  });
});

describe('approval-requests', () => {
  it('requires a reason when rejecting', () => {
    const body = { expected_request_revision: 1, plan_digest: 'sha256:0123456789abcdef0123456789abcdef', policy_version: 1, decision: 'rejected', expires_at: 1, actions: ['a'], targets: ['t'] };
    expect(approvalRequestDecisionBodySchema.safeParse(body).success).toBe(false);
    expect(approvalRequestDecisionBodySchema.safeParse({ ...body, reason: 'scope too wide' }).success).toBe(true);
  });
});

describe('side-chat', () => {
  it('is always marked read_only', () => {
    const response = {
      read_only: true,
      answer: 'desensitized answer',
      context: { project_id: 'prj_1', workitem_id: null, attempt_id: null, source_revision: 1, snapshot_at: '2025-01-06T08:00:00.000Z', source_observed_at: '2025-01-06T08:00:00.000Z', stale_reason: null },
      snapshot_at: '2025-01-06T08:00:00.000Z',
      source_observed_at: '2025-01-06T08:00:00.000Z',
      stale_reason: null,
      citations: [],
      leader_conversation_url: null,
    };
    expect(sideChatResponseSchema.safeParse(response).success).toBe(true);
    expect(sideChatResponseSchema.safeParse({ ...response, read_only: false }).success).toBe(false);
  });
});

describe('members', () => {
  it('rejects bindings whose generation is not a revision', () => {
    const binding = { id: 'bd_1', generation: 1, member_id: 'mbr_1', project_id: 'prj_1', workitem_id: 'wi_1', work_revision: 1, role: 'member', state: 'active', release_evidence: [] };
    expect(bindingViewSchema.safeParse(binding).success).toBe(true);
    expect(bindingViewSchema.safeParse({ ...binding, generation: -1 }).success).toBe(false);
    expect(bindingViewSchema.safeParse({ ...binding, role: 'superuser' }).success).toBe(false);
  });
});

describe('memory', () => {
  it('requires object-backed content refs and bounded visibility', () => {
    const version = { memory_id: 'mem_1', version: 'v1', member_id: 'mbr_1', predecessor: null, validation: 'pending', summary: 'desensitized', content_ref: { kind: 'object', object_key: 'obj_1', object_version: 'v1', digest: 'sha256:0123456789abcdef0123456789abcdef' }, source_refs: [], applicability: { tasks: [], environments: [], constraints: [] }, counterexamples: [], visibility: 'team', validator_id: null, created_at: '2025-01-06T08:00:00.000Z' };
    expect(memoryVersionViewSchema.safeParse({ ...version, validation: 'validated' }).success).toBe(true);
    expect(memoryVersionViewSchema.safeParse({ ...version, visibility: 'public' }).success).toBe(false);
    expect(memoryVersionViewSchema.safeParse({ ...version, content_ref: { kind: 'inline', text: 'x' } }).success).toBe(false);
  });
});

describe('assets', () => {
  it('only accepts uploaded_unverified from upload complete', () => {
    expect(uploadCompleteResponseSchema.safeParse({ transfer_id: 't', state: 'uploaded_unverified', status_url: '/x' }).success).toBe(true);
  });
});

describe('jobs', () => {
  it('does not equate expired lease with safe release', () => {
    const lease = { lease_id: 'ls_1', provider: 'k8s', namespace: 'ns', external_lease_id: 'ext_1', owner: { tenant_id: 't_1', project_id: 'prj_1', job_id: 'job_1' }, state: 'expired', resource_shape: { gpu_count: 0, gpu_class: null, memory_mb: 1024 }, authority_version: 'av_1', observed_at: '2025-01-06T08:00:00.000Z', expires_at: null, terminal_proof: null };
    expect(resourceLeaseObservationSchema.safeParse(lease).success).toBe(true);
    expect(resourceLeaseObservationSchema.safeParse({ ...lease, state: 'safe' }).success).toBe(false);
  });
});

describe('recovery', () => {
  it('requires an explicit recovery mode and evidence', () => {
    const plan = { recovery_id: 'rec_1', predecessor_attempt_id: 'atm_1', workitem_id: 'wi_1', work_revision: 1, mode: 'quarantine', job_id: 'job_1', job_observation_version: 'v1', lease_observation_version: 'v1', checkpoint: null, presentation_id: 'prs_1', reason: 'lease_unknown', evidence_refs: [] };
    expect(recoveryPlanSchema.safeParse(plan).success).toBe(true);
    expect(recoveryPlanSchema.safeParse({ ...plan, mode: 'resume' }).success).toBe(false);
  });
});