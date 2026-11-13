import { expect, test } from 'vitest';
import { appendEvent, type Audit, type Database } from '@harness/db';
import { destroyTestDatabase, testDatabase } from '../../../../packages/db/src/testing.js';
import { tickPostDeliveryReflections, type SelfEvolutionRuntime } from './self-evolution.js';

function makeStubRuntime(db: Database): SelfEvolutionRuntime {
  return {
    db,
    async submit() {
      throw new Error('unexpected submit');
    },
    async processOne() {
      return false;
    },
    async claimLeader() {
      throw new Error('unexpected claimLeader');
    },
    async finishLeader() {
      throw new Error('unexpected finishLeader');
    },
    async assign() {
      throw new Error('unexpected assign');
    },
  };
}

test('business workitem named __final_delivery__ is not silently dropped by tickPostDeliveryReflections (prevents delivery deadlock)', async () => {
  const db = testDatabase();
  await db.migrate();
  try {
    const tenant = 't-dunder';
    const projectId = 'proj-dunder-1';
    const teamId = 'team-dunder-1';
    const memberId = 'mem-spec-1';
    const bindingId = 'bind-1';
    const attemptBizId = 'att-final-deliv-1';
    const attemptReservedId = 'att-reserved-1';

    await db.transaction(async c => {
      await c.query('SET CONSTRAINTS ALL DEFERRED');
      await c.query(
        `INSERT INTO teams(tenant_id,id,name,leader_id,lifecycle,actor_id,correlation_id) VALUES($1,$2,'Team','ldr-1','active','test','c1')`,
        [tenant, teamId],
      );
      await c.query(
        `INSERT INTO members(tenant_id,id,team_id,role,lifecycle,actor_id,correlation_id) VALUES($1,'ldr-1',$2,'leader','active','test','c1')`,
        [tenant, teamId],
      );
      await c.query(
        `INSERT INTO members(tenant_id,id,team_id,role,lifecycle,actor_id,correlation_id) VALUES($1,$2,$3,'member','active','test','c1')`,
        [tenant, memberId, teamId],
      );
    });
    await db.query(
      `INSERT INTO member_profiles(tenant_id,member_id,display_name,is_blank_slate,runner_config,actor_id,correlation_id)
       VALUES($1,$2,'Specialist',false,'{}'::jsonb,'test','c1')`,
      [tenant, memberId],
    );
    await db.query(
      `INSERT INTO project_projections(tenant_id,id,team_id,native_ref,source_revision,digest,data,observed_at,actor_id,correlation_id)
       VALUES($1,$2,$3,'{}'::jsonb,1,'dig-1',$4::jsonb,clock_timestamp(),'test','c1')`,
      [
        tenant,
        projectId,
        teamId,
        JSON.stringify({
          name: 'Dunder Final Delivery Test',
          lifecycle: 'active',
          workspace_mode: 'sandbox_v1',
          plan_digest: 'd1',
          plan_revision: 1,
          workitems: [
            { id: '__final_delivery__', title: 'Final Delivery', revision: 1, state: 'done', dependencies: [], evidence: [], accepted: true, meta: { is_final_delivery: true } },
          ],
          assets: [],
          risks: [],
          messages: [],
          acceptance: [],
        }),
      ],
    );
    await db.query(
      `INSERT INTO bindings(tenant_id,id,generation,project_id,workitem_id,work_revision,member_id,role,state,revision,actor_id,correlation_id)
       VALUES($1,$2,1,$3,'__final_delivery__',1,$4,'member','released',1,'test','c1')`,
      [tenant, bindingId, projectId, memberId],
    );
    await db.query(
      `INSERT INTO attempts(tenant_id,id,binding_id,binding_generation,epoch,authority_epoch,assigned_by_leader_epoch,phase,writable,actor_id,correlation_id)
       VALUES($1,$2,$3,1,1,'auth-1',1,'succeeded',false,'test','c1')`,
      [tenant, attemptBizId, bindingId],
    );

    const a: Audit = { tenant, actor: 'leader-1', correlation: 'rev-1' };
    await db.transaction(async c => {
      await appendEvent(c, a, projectId, 'leader_review', {
        decision: 'accept',
        work_item_id: '__final_delivery__',
        attempt_id: attemptBizId,
        reason: 'LGTM',
      });
      // Edge case: even if a genuinely reserved system workitem ever had an accept review event,
      // it must settle as skipped rather than blocking delivery pendingReflections forever.
      await appendEvent(c, a, projectId, 'leader_review', {
        decision: 'accept',
        work_item_id: '__leader_plan__',
        attempt_id: attemptReservedId,
        reason: 'edge-case',
      });
    });

    const res = await tickPostDeliveryReflections(makeStubRuntime(db), { owner: 'test-loop', tenant });
    expect(res.scheduled).toBe(0);
    expect(res.deferred).toBe(0);

    const skippedRows = (
      await db.query(
        `SELECT data->>'source_attempt_id' AS src, data->>'workitem_id' AS wid, data->>'reason' AS reason
         FROM project_events
         WHERE tenant_id=$1 AND project_id=$2 AND kind='worker_reflection_skipped'
         ORDER BY seq ASC`,
        [tenant, projectId],
      )
    ).rows;
    expect(skippedRows).toEqual([
      { src: attemptBizId, wid: '__final_delivery__', reason: 'clean_pass_nrem_skip' },
      { src: attemptReservedId, wid: '__leader_plan__', reason: 'reserved_system_workitem' },
    ]);

    // Verify settleLeaderDeliveries pendingReflections query now sees 0 pending reflections!
    const pending = Number(
      (
        await db.query(
          `SELECT count(*)::int AS n FROM project_events e
           WHERE e.tenant_id=$1 AND e.project_id=$2 AND e.kind='leader_review' AND e.data->>'decision'='accept'
             AND NOT EXISTS (
               SELECT 1 FROM project_events r
               WHERE r.tenant_id=e.tenant_id AND r.project_id=e.project_id
                 AND r.kind IN ('worker_reflection_scheduled', 'worker_reflection_skipped')
                 AND r.data->>'source_attempt_id'=e.data->>'attempt_id'
             )`,
          [tenant, projectId],
        )
      ).rows[0]?.n ?? -1,
    );
    expect(pending).toBe(0);
  } finally {
    await destroyTestDatabase(db);
  }
});
