import { describe, expect, test } from 'vitest';
import { advanceReclaim, assignmentMode, authorize, claimLeader, effectiveMode, effectSlot, forkMember, nextEffect, proposeEffect, publishExperience, recoverAttempt, recoverBinding, recoverJob, releaseBinding, reserveBinding, resolveUnknown, revoke, transitionCommand, validateDag, validateFence, type AdmissionRequest, type Approval, type Binding, type Fence, type JobRecoveryInput, type LogicalEffect, type Member, type Policy } from './index.js';
const member: Member = { id: 'm', teamId: 't', role: 'member', parentMemberId: null, memoryHead: 'v1' };
const binding: Binding = { id: 'b', memberId: 'm', projectId: 'p', workitemId: 'w', workRevision: 1, generation: 1, role: 'member', state: 'reserved' };
const policy: Policy = { mode: 'request_approval', version: 1, epoch: 1, barrier: false, confirmed: true, fresh: true };
const request: AdmissionRequest = { planDigest: 'plan1', policyVersion: 1, globalEpoch: 1, projectEpoch: 1, action: 'save', target: 'job1', inScope: true, withinBudget: true, platformAllowed: true, resourceLeaseValid: true, now: 10 };
const approval: Approval = { id: 'a', decision: 'approved', actorType: 'user', authorizedApprover: true, planDigest: 'plan1', policyVersion: 1, expiresAt: 20, actions: ['save'], targets: ['job1'] };
const effect: LogicalEffect = { id: 'e1', tenantId: 'tenant', executionIntentId: 'intent', stepId: 'save', actionGeneration: 1, payloadDigest: 'digest', target: 'job1', state: 'confirmed', receipt: { artifact: 'asset1' }, predecessor: null };
const fence: Fence = { authorityEpoch: 'cluster1', leaderEpoch: 5, attemptEpoch: 2, bindingGeneration: 1 };
const validity = { lease: true, binding: true, plan: true, dependencies: true, policy: true };
const recovery: JobRecoveryInput = { state: 'running', lease: 'valid', operationsResolved: true, leaderContinue: true, authorized: true, checkpoint: null, explicitFromScratch: false, oldLeaseDispositionKnown: true, targetLeaseValid: true };
describe('identity and ownership', () => {
  test('TA-02 same-team concurrent reuse, cross-team fork, zero experience allowed', () => {
    expect(assignmentMode(member,'t',false,false)).toBe('reuse');
    expect(assignmentMode(member,'t',true,false)).toBe('reuse');
    expect(assignmentMode(member,'other',false,false)).toBe('fork');
    expect(forkMember({ ...member, memoryHead: null },null,{ id:'child',teamId:'t',snapshotId:'s' },[]).snapshot.entries).toEqual([]);
  });
  test('TA-02/21 fork freezes exact committed experience and filters inaccessible sources', () => {
    const version = { id:'v1', memberId:'m', predecessor:null, entries:[{source:'public',text:'known'},{source:'private',text:'secret'}] };
    const result = forkMember(member,version,{id:'child',teamId:'other',snapshotId:'s'},['public']);
    expect(result.member.parentMemberId).toBe('m'); expect(member.teamId).toBe('t');
    expect(result.snapshot.entries).toEqual([{source:'public',text:'known'}]); expect(result.snapshot.filteredSources).toEqual(['private']);
    version.entries[0]!.text='changed'; expect(result.snapshot.entries[0]!.text).toBe('known');
    expect(() => { (result.snapshot.entries as {source:string;text:string}[]).push({source:'x',text:'x'}); }).toThrow();
    expect(() => forkMember({...member,memoryHead:'v2'},version,{id:'c',teamId:'t',snapshotId:'s'},[])).toThrow('uncommitted_memory');
  });
  test('TA-02 memory publication appends version via CAS without mutating old head', () => {
    const v = {id:'v2',memberId:'m',predecessor:'v1',entries:[{source:'p',text:'new'}]};
    expect(publishExperience(member,'v1',v).memoryHead).toBe('v2'); expect(member.memoryHead).toBe('v1');
    expect(Object.isFrozen(v.entries)).toBe(true);
    expect(() => publishExperience(member,'wrong',v)).toThrow('memory_revision_conflict');
  });
  test('TA-04 fixed Leader never forks across projects', () => {
    const leader = {...member,role:'leader' as const};
    expect(assignmentMode(leader,'t',true,false)).toBe('reuse');
    expect(() => forkMember(leader,null,{id:'x',teamId:'t',snapshotId:'s'},[])).toThrow('leader_cannot_fork');
  });
  test.each(['reserved','active','quiescing'] as const)('RV-01 %s allows concurrent business workitems on same specialist but serializes personal evolution workitems', state => {
    const concurrentBusiness = reserveBinding({...binding,id:'b2',projectId:'p2',workitemId:'w2'},[{...binding,state}]);
    expect(concurrentBusiness.state).toBe('reserved');
    const evoA = {...binding,id:'e1',workitemId:'__reflect__:w1:a1',state};
    const evoB = {...binding,id:'e2',workitemId:'__merge__:g1',state:'reserved' as const};
    expect(() => reserveBinding(evoB,[evoA])).toThrow('member_occupied');
  });
  test('RV-01 same work revision has one owner, even Leader; released member may be reused', () => {
    expect(() => reserveBinding({...binding,id:'other',memberId:'other',role:'leader'},[binding])).toThrow('workitem_occupied');
    expect(reserveBinding({...binding,id:'new'},[{...binding,state:'released'}]).state).toBe('reserved');
  });
  test('RV-01 pause/review with no live job still cannot release', () => {
    expect(() => releaseBinding(binding,{pmEndConfirmed:false,noContinuation:false,effectsTerminated:true,transferredAndIsolated:false,cancelledUnusedReservation:false})).toThrow('binding_release_unsafe');
    expect(() => releaseBinding(binding,{pmEndConfirmed:true,noContinuation:true,effectsTerminated:false,transferredAndIsolated:false,cancelledUnusedReservation:false})).toThrow('binding_release_unsafe');
    expect(releaseBinding(binding,{pmEndConfirmed:true,noContinuation:true,effectsTerminated:true,transferredAndIsolated:false,cancelledUnusedReservation:false}).state).toBe('released');
  });
  test('RV-01 reopened original task reuses original member; concurrent evolution waits', () => {
    expect(assignmentMode(member,'t',true,true)).toBe('queue');
    expect(assignmentMode(member,'t',true,false)).toBe('reuse');
    expect(assignmentMode(member,'other-team',false,false)).toBe('fork');
    const reopened = recoverBinding({...binding,state:'released'},[{...binding,id:'new',workitemId:'other'}],true);
    expect(reopened.id).toBe('b'); expect(reopened.generation).toBe(2); expect(reopened.memberId).toBe('m');
    expect(() => recoverBinding({...binding,workitemId:'__reflect__:w:a1',state:'released'},[{...binding,id:'e2',workitemId:'__reflect__:w2:a2'}],true)).toThrow('member_occupied');
  });
  test('TA-03/04 recovery appends attempt and fences predecessor without forking', () => {
    const first = recoverAttempt(binding,null,'a1').next;
    const {previous,next} = recoverAttempt(binding,first,'a2');
    expect(previous?.writable).toBe(false); expect(first.writable).toBe(true);
    expect(next).toMatchObject({bindingId:'b',predecessor:'a1',epoch:2});
  });
});
describe('Leader and fencing', () => {
  test('TA-04 same-project decision/direct execution serialize by epoch; projects independent', () => {
    const lane = {leaderId:'L',projectId:'p',epoch:0,holder:null,deadline:0,slot:null};
    const first = claimLeader(lane,'h1',10,5,'decision');
    expect(() => claimLeader(first,'h2',11,5,'direct_execution')).toThrow('leader_lane_busy');
    expect(claimLeader(first,'h2',15,5,'direct_execution').epoch).toBe(2);
    expect(claimLeader({...lane,projectId:'p2'},'h2',11,5,'decision').epoch).toBe(1);
  });
  test('TR-03 unrelated Leader epoch change does not fence delegated member', () => {
    expect(() => validateFence({...fence,leaderEpoch:1},fence,'member',validity)).not.toThrow();
    expect(() => validateFence({...fence,leaderEpoch:1},fence,'leader',validity)).toThrow('leader_fenced');
    expect(() => validateFence(fence,fence,'member',{...validity,plan:false})).toThrow('execution_invalidated');
  });
  test('TR-03 server role cannot be downgraded by model-supplied kind', () => {
    const input = {...fence,leaderEpoch:0,kind:'member'};
    expect(() => validateFence(input,fence,'leader',validity)).toThrow('leader_fenced');
  });
  test('TA-17 authority and attempt fences reject revived runtimes', () => {
    expect(() => validateFence({...fence,authorityEpoch:'old'},fence,'member',validity)).toThrow('authority_fenced');
    expect(() => validateFence({...fence,attemptEpoch:1},fence,'member',validity)).toThrow('attempt_fenced');
    expect(() => validateFence(fence,fence,'watcher',{...validity,watcherClaim:true})).not.toThrow();
  });
  test('TA-06 dependency DAG rejects cycles independently of parent hierarchy', () => {
    expect(() => validateDag({a:['b'],b:['c'],c:['a']})).toThrow('dependency_cycle');
    expect(() => validateDag({a:['b','c'],b:['c']})).not.toThrow();
  });
});
describe('approval, revocation and reclaim', () => {
  test('TA-17 no configured mode grants no effects', () => {
    expect(effectiveMode({...policy,mode:null},{...policy,mode:null})).toBe('permission_unconfigured');
    expect(() => authorize({...policy,mode:null},{...policy,mode:null},null,request)).toThrow('permission_unconfigured');
  });
  test('TA-17 explicit project full access overrides global mode but not global barriers', () => {
    expect(() => authorize(policy,{...policy,mode:'full_access'},null,request)).not.toThrow();
    expect(() => authorize({...policy,barrier:true},{...policy,mode:'full_access'},null,request)).toThrow('revocation_barrier');
  });
  test('TA-14 structured current user approval needed; comments and members cannot approve', () => {
    expect(() => authorize(policy,policy,null,request)).toThrow('approval_required');
    expect(() => authorize(policy,policy,{...approval,actorType:'member'},request)).toThrow('approval_required');
    expect(() => authorize(policy,policy,approval,request)).not.toThrow();
  });
  test.each([{planDigest:'changed'},{action:'stop'},{target:'other'},{now:20}])('TA-16 approval does not cover changed scope %j', changes => {
    expect(() => authorize(policy,policy,approval,{...request,...changes})).toThrow('approval_scope_mismatch');
  });
  test('TA-17 full access still checks budget, lease and policy freshness', () => {
    expect(() => authorize(policy,{...policy,mode:'full_access'},null,{...request,withinBudget:false})).toThrow('outside_authorized_scope');
    expect(() => authorize(policy,{...policy,mode:'full_access'},null,{...request,resourceLeaseValid:false})).toThrow();
    expect(() => authorize({...policy,fresh:false},policy,approval,request)).toThrow('policy_unproven');
  });
  test('TA-11 barrier is part of durable change before PM outbox; pending PM cannot unfreeze', () => {
    const revoked = revoke(policy); expect(revoked.policy).toMatchObject({epoch:2,barrier:true});
    expect(revoked.outbox.epoch).toBe(revoked.policy.epoch);
    expect(() => authorize(policy,revoked.policy,approval,request)).toThrow('revocation_barrier');
  });
  test('TA-10 reclaim notice and deadline cannot authorize save/stop/release', () => {
    const evidence = {approved:false,saved:false,verified:false,registered:false,stopped:false,released:false};
    expect(advanceReclaim('notified',evidence)).toBe('plan_proposed');
    expect(() => advanceReclaim('awaiting_approval',evidence)).toThrow('reclaim_approval_required');
    expect(() => advanceReclaim('registering',{...evidence,approved:true,saved:true,verified:true})).toThrow('registration_pending');
    expect(() => advanceReclaim('confirming_stopped',{...evidence,approved:true,saved:true,verified:true,registered:true})).toThrow('stop_unconfirmed');
  });
});
describe('logical effects and unknown outcomes', () => {
  test('TR-01 snapshot rollback/new attempt/new toolCallId returns original receipt', () => {
    const result = proposeEffect(effect,'digest'); expect(result).toEqual({disposition:'existing',receipt:{artifact:'asset1'}});
    expect(effectSlot(effect)).toBe(effectSlot({...effect}));
    expect(() => proposeEffect(effect,'changed')).toThrow('effect_payload_conflict');
  });
  test('TR-01 new identical action needs explicit generation and resolved predecessor', () => {
    const candidate = {...effect,id:'e2',state:'planned' as const,actionGeneration:2,predecessor:'e1'};
    expect(() => nextEffect(effect,candidate,{explicitNewAction:false,pmConfirmed:true,authorized:true})).toThrow('new_generation_not_approved');
    expect(nextEffect(effect,candidate,{explicitNewAction:true,pmConfirmed:true,authorized:true}).actionGeneration).toBe(2);
    expect(() => nextEffect({...effect,state:'possibly_dispatched'},candidate,{explicitNewAction:true,pmConfirmed:true,authorized:true})).toThrow('predecessor_unresolved');
  });
  test.each(['admitted','possibly_dispatched','quarantined'] as const)('TR-01 %s only reconciles; never blindly redispatches', state => {
    expect(proposeEffect({...effect,state},'digest').disposition).toBe('reconcile');
  });
  test.each(['not_found','sender_dead','credential_revoked','lease_expired'] as const)('TR-02 %s cannot exclude delayed old requests', kind => {
    expect(resolveUnknown({kind},10,true)).toBe('quarantine');
  });
  test('TR-02 same key retry needs verified matching scope/payload and unexpired idempotency', () => {
    const evidence = {kind:'atomic_idempotency' as const,verified:true,sameKey:true,samePayload:true,scopeMatches:true,retainedUntil:20};
    expect(resolveUnknown(evidence,10,true)).toBe('retry_same_key');
    expect(resolveUnknown(evidence,21,true)).toBe('quarantine');
    expect(resolveUnknown({...evidence,samePayload:false},10,true)).toBe('quarantine');
    expect(resolveUnknown(evidence,10,false)).toBe('quarantine');
  });
  test('TR-02 terminal proof must reject future late requests and retain evidence', () => {
    expect(resolveUnknown({kind:'tombstone',authoritative:true,rejectsLateRequests:true,reference:'receipt'},10,false)).toBe('terminal_not_accepted');
    expect(resolveUnknown({kind:'tombstone',authoritative:true,rejectsLateRequests:false,reference:'receipt'},10,true)).toBe('quarantine');
  });
  test('TA-05 command unknown cannot be reset into running', () => {
    expect(transitionCommand('running','outcome_unknown')).toBe('outcome_unknown');
    expect(() => transitionCommand('outcome_unknown','running')).toThrow('command_transition');
    expect(transitionCommand('outcome_unknown','confirmed')).toBe('confirmed');
  });
});
describe('RV-02 four job recovery paths', () => {
  test.each(['queued','running'] as const)('TA-07 %s reattaches same job without checkpoint or new lease', state => {
    expect(recoverJob({...recovery,state,targetLeaseValid:false}).path).toBe('reattach');
  });
  test('TA-08 succeeded finalizes evidence, never retrains or user-accepts', () => { expect(recoverJob({...recovery,state:'succeeded',authorized:false}).path).toBe('finalize'); });
  test('TA-09 confirmed stopped/failed restart requires fixed checkpoint, current authorization and lease', () => {
    const input = {...recovery,state:'stopped' as const,checkpoint:{registered:true,verified:true,compatible:true,accessible:true}};
    expect(recoverJob(input).path).toBe('restart');
    expect(recoverJob({...input,authorized:false}).path).toBe('quarantine');
    expect(recoverJob({...input,checkpoint:{...input.checkpoint,compatible:false}}).path).toBe('quarantine');
  });
  test('TA-08 failed without checkpoint requires explicit Leader rerun decision', () => {
    expect(recoverJob({...recovery,state:'failed'}).path).toBe('quarantine');
    expect(recoverJob({...recovery,state:'failed',explicitFromScratch:true}).path).toBe('restart');
  });
  test('TA-08 unknown operations or running job with invalid lease isolate', () => {
    expect(recoverJob({...recovery,operationsResolved:false}).path).toBe('quarantine');
    expect(recoverJob({...recovery,lease:'invalid'}).path).toBe('quarantine');
    expect(recoverJob({...recovery,state:'unknown'}).path).toBe('quarantine');
  });
});
