import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ContextManifest } from '@harness/contracts';
import type { HermesPersonaSessionBridge } from '@harness/role-extensions';
import { ProjectWorkspaceVfs } from '@harness/adapters';
import type { SessionTree } from './snapshot.js';
import { DomainError, digest, redactPublicString, requireRule } from '@harness/domain';

export interface EngineEvent { kind: string; payload: Record<string, unknown> }
export interface TeamDreamSessionBridge {
  viewTeamSkill: (input: { member_id: string; slug: string; file_path?: string }) => Promise<unknown>;
  managePlaybook: (input: { playbook_ops?: unknown[]; asset_ops?: unknown[] }) => Promise<unknown>;
  harmonizeSkill: (input: {
    member_id: string;
    slug: string;
    old_string?: string;
    new_string?: string;
    content?: string;
    file_path?: string;
    file_content?: string;
    reason: string;
  }) => Promise<unknown>;
  pruneSkill: (input: {
    member_id: string;
    action: 'archive' | 'merge';
    slug: string;
    merge_into_slug?: string;
    merged_content?: string;
    supporting_files?: Record<string, string>;
    reason: string;
  }) => Promise<unknown>;
  consolidateFork: (input: {
    fork_member_id: string;
    decision: 'merge_and_retire' | 'promote';
    target_member_id?: string;
    skills_to_merge?: string[];
    merged_skills?: { slug: string; content: string; supporting_files?: Record<string, string> }[];
    promoted_display_name?: string;
    promoted_bio?: string;
    reason: string;
  }) => Promise<unknown>;
  manageTeamRoster?: (
    input:
      | {
          action: 'plan_merge_handover';
          target_member_id: string;
          source_member_ids: string[];
          role_expectation: string;
          reason: string;
        }
      | {
          action: 'merge_and_retire';
          member_id: string;
          target_member_id: string;
          reason: string;
        }
      | {
          action: 'move_to_reserve';
          member_id: string;
          reason: string;
        }
      | {
          action: 'promote_to_core';
          member_id: string;
          reason: string;
        },
  ) => Promise<unknown>;
  viewMemberNotes?: (input: { member_id: string }) => Promise<unknown>;
}

export interface MergeHandoverBundleData {
  readonly group_id: string;
  readonly team_id: string;
  readonly project_id: string;
  readonly target_member_id: string;
  readonly target_display_name: string;
  readonly role_expectation: string;
  readonly sources: readonly {
    readonly member_id: string;
    readonly display_name: string;
    readonly rank_tier: number;
    readonly rank_tier_label: string;
    readonly bio: string;
    readonly specialty_tags: readonly string[];
    readonly recent_projects: readonly { readonly project_id: string; readonly workitem_title: string; readonly role_expectation: string | null }[];
    readonly skills: readonly {
      readonly slug: string;
      readonly name: string;
      readonly description: string;
      readonly category: string;
      readonly tags: readonly string[];
      readonly skill_md: string;
      readonly supporting_files: Record<string, string>;
    }[];
    readonly notes: readonly {
      readonly id: string;
      readonly topic: string;
      readonly content: string;
      readonly tags: readonly string[];
      readonly hit_count: number;
      readonly verified_project_ids: readonly string[];
    }[];
  }[];
}

export interface EngineContext {
  manifest: ContextManifest;
  restore: SessionTree | null;
  signal: AbortSignal;
  emit: (event: EngineEvent) => void;
  propose: (effectId: string, payloadDigest: string, args: Record<string, unknown>, toolCallId: string) => Promise<{ disposition: string; receipt: unknown }>;
  personaBridge?: HermesPersonaSessionBridge;
  dreamBridge?: TeamDreamSessionBridge;
  inspectTeamProfiles?: () => Promise<unknown>;
  inspectMemberDossier?: (memberId: string) => Promise<unknown>;
  fetchMergeHandoverBundle?: () => Promise<MergeHandoverBundleData>;
  onSteerReady?: (steer: (message: string, sourceKind?: 'direct_worker' | 'team_broadcast') => Promise<void>) => void;
}
export interface EngineResult { tree: SessionTree; aborted: boolean; stopReason: 'stop' | 'error' | 'aborted'; evidence: string[] }
export interface PiEngine { run(context: EngineContext): Promise<EngineResult> }

/** An explicit deterministic inference fixture, with real Gateway/VFS/Persona calls supplied by Worker. */
export class FakePiEngine implements PiEngine {
  constructor(readonly vfs?: ProjectWorkspaceVfs) {}

  async run(c: EngineContext): Promise<EngineResult> {
    requireRule(c.manifest.model.provider === 'fixture' && c.manifest.model.id === 'fixture-model', 'fixture_engine_requires_fixture_model');
    const entries = structuredClone(c.restore?.entries ?? []);
    const evidence: string[] = [];
    let parent = c.restore?.active_leaf_id ?? null;

    // Sandbox / Plane-integrated roles in fixture mode (used by deterministic integration tests; legacy manifests skip this branch completely).
    if (c.manifest.workspace_mode === 'sandbox_v1' || c.manifest.role_intent) {
      const intent = c.manifest.role_intent ?? (c.manifest.role === 'leader' ? 'leader_decision' : 'workitem_execution');
      const identity = {
        role: intent,
        agent_class: c.manifest.role === 'leader' ? ('leader' as const) : ('worker' as const),
        tenant: c.manifest.tenant_id,
        instance_id: c.manifest.member_id,
        project_id: c.manifest.project_id,
        attempt_id: c.manifest.attempt_id,
        fence: {
          binding_id: c.manifest.binding_id,
          binding_generation: c.manifest.binding_generation,
          leader_epoch: String(c.manifest.leader_epoch),
          attempt_epoch: String(c.manifest.attempt_epoch),
        },
      };

      if (intent === 'leader_decision') {
        const failMail = [...c.manifest.mailbox_inputs]
          .reverse()
          .map(m => {
            try {
              return JSON.parse(m.text) as Record<string, unknown>;
            } catch {
              return null;
            }
          })
          .find(p => p && typeof p.workitem_id === 'string' && p.failure_report !== undefined);

        if (failMail) {
          const wid = String(failMail.workitem_id);
          const retryCount = Number(failMail.retry_count ?? 0);
          const maxRetries = Number(failMail.max_retries ?? 3);
          const report = (failMail.failure_report ?? {}) as {
            recommended_action?: string;
            next_attempt_guidance?: string;
            root_cause?: string;
          };
          const otherWorker = (c.manifest.project_context?.team_personas ?? []).find(
            p => p.role === 'member' && p.member_id !== String(failMail.failed_member_id ?? ''),
          );
          const action: 'retry_same_worker' | 'reassign_worker' | 'pause_for_human' =
            retryCount >= maxRetries
              ? 'pause_for_human'
              : report.recommended_action === 'reassign_worker'
                ? 'reassign_worker'
                : 'retry_same_worker';
          const decPayload = {
            workitem_id: wid,
            action,
            ...(action === 'reassign_worker' && otherWorker ? { preferred_member_id: otherWorker.member_id } : {}),
            preserve_drafts: action === 'retry_same_worker',
            guidance:
              report.next_attempt_guidance ??
              '请优先复用上一轮沙箱已抓取的中间草稿并结合 anysearch 快速产出最终交付物。',
            reason: `根据失败复盘（${report.root_cause ?? '执行异常'}，重试 ${retryCount}/${maxRetries}）执行 ${action}`,
          };
          const decDigest = digest(decPayload);
          c.emit({ kind: 'assistant.text_delta', payload: { delta: `正在审阅工作项「${wid}」的失败复盘报告并下达恢复决策（${action}）…` } });
          c.emit({ kind: 'failure_recovery.decided', payload: { ...decPayload, digest: decDigest } });
          evidence.push(`failure_decision:${decDigest}`);
        } else {
          const inputFiles = c.manifest.project_context?.input_files ?? [];
          const workers = (c.manifest.project_context?.team_personas ?? []).filter(p => p.role === 'member');
          const specialist = workers.find(w => !w.is_blank_slate);
          const plan = {
            workitems: [
              {
                title: '解析项目输入与梳理结构',
                description: `检视项目描述与 ${inputFiles.length} 个输入文件，输出结构化需求与数据核验清单。`,
                acceptance_criteria: ['输出结构化核验报告 markdown 文件'],
                depends_on: [] as string[],
                ...(specialist ? { preferred_member_id: specialist.member_id, assignment_mode: 'specialist' as const } : { assignment_mode: 'blank_slate' as const }),
              },
              {
                title: '生成核心方案与交付产物',
                description: '基于上游核验清单完成核心产物编写，并输出面向用户的最终交付报告。',
                acceptance_criteria: ['生成最终可交付文档并调用 publish_project_delivery 发布可读交付报告'],
                depends_on: ['解析项目输入与梳理结构'],
                is_final_delivery: true,
                assignment_mode: (specialist ? 'specialist' : 'blank_slate') as 'specialist' | 'blank_slate',
              },
            ],
            rationale: `基于项目描述与团队画像（专长成员 ${workers.filter(w => !w.is_blank_slate).length} 人 / 白板成员 ${workers.filter(w => w.is_blank_slate).length} 人）拆分为串行双阶段任务。`,
          };
          c.emit({ kind: 'assistant.text_delta', payload: { delta: '正在纵览项目附件与团队画像并生成工作项计划…' } });
          const planDigest = digest(plan);
          c.emit({ kind: 'plan.proposed', payload: { role: 'leader_decision', workitems: plan.workitems, rationale: plan.rationale, digest: planDigest } });
          evidence.push(`plan:${planDigest}`);
        }
      } else if (intent === 'worker_failure_reflection') {
        const ft = c.manifest.project_context?.failure_telemetry;
        c.emit({ kind: 'assistant.text_delta', payload: { delta: `正在复盘失败尝试 ${ft?.failed_attempt_id ?? ''} 的根因与沙箱草稿…` } });
        if (c.personaBridge) {
          const note = `避坑记录（${c.manifest.workitem.title.slice(0, 32)}）：优先使用 anysearch 批量检索并保留中间草稿，避免耗时抓站超出预算。`;
          const memRes = await c.personaBridge.manageMemory(identity, [{ action: 'add', content: note }]);
          c.personaBridge.onPersonaEvent?.(identity, {
            kind: 'memory.managed',
            payload: { ok: memRes.ok, chars_used: memRes.chars_used, char_limit: memRes.char_limit, percent_used: memRes.percent_used, message: memRes.message },
          });
        }
        const failPayload = {
          workitem_id: c.manifest.workitem.id,
          source_attempt_id: c.manifest.project_context?.reflection_source_attempt_id ?? ft?.failed_attempt_id ?? null,
          failure_category: ft?.budget_exhausted ? `budget_${ft.budget_exhausted.limit}` : 'other',
          root_cause: ft?.error_message ?? (ft?.budget_exhausted ? `触发预算上限 ${ft.budget_exhausted.limit}=${ft.budget_exhausted.value}` : '执行中途失败'),
          completed_progress: ft?.draft_files?.length ? `已在沙箱产出中间草稿：${ft.draft_files.join('、')}` : '已完成初步检索探查',
          draft_files: ft?.draft_files ?? [],
          recommended_action: 'retry_same_worker',
          next_attempt_guidance: '复用已落盘的中间草稿文件并结合 anysearch 直接合成终稿提交。',
        };
        const failDigest = digest(failPayload);
        c.emit({ kind: 'failure.reported', payload: { ...failPayload, digest: failDigest } });
        evidence.push(`failure_report:${failDigest}`);
      } else if (intent === 'worker_reflection') {
        const rawSlug = `skill-${c.manifest.workitem.id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'general'}`;
        c.emit({ kind: 'assistant.text_delta', payload: { delta: `正在从工作项「${c.manifest.workitem.title}」提炼可复用 Hermes Skill…` } });
        if (c.personaBridge) {
          const existing = await c.personaBridge.listSkills(identity);
          const found = existing.find(s => s.slug === rawSlug);
          const skillMd = [
            '---',
            `name: "${c.manifest.workitem.title.slice(0, 60)}"`,
            `description: "${(`Method & checklist distilled from ${c.manifest.workitem.title}`).slice(0, 76)}"`,
            'category: project-delivery',
            'tags: [automation, verified-workflow]',
            '---',
            '',
            `# ${c.manifest.workitem.title}`,
            '',
            '## Reusable Workflow',
            '1. Read `PROJECT_BRIEF.md` and `inputs/` before generating outputs.',
            '2. Verify output checksums and submit via `submit_deliverable`.',
          ].join('\n');
          const managed = found
            ? await c.personaBridge.manageSkill(identity, { action: 'patch', name: rawSlug, content: skillMd })
            : await c.personaBridge.manageSkill(identity, {
                action: 'create',
                slug: rawSlug,
                name: c.manifest.workitem.title.slice(0, 60),
                description: `Method & checklist distilled from ${c.manifest.workitem.title}`.slice(0, 76),
                category: 'project-delivery',
                tags: ['automation', 'verified-workflow'],
                content: skillMd,
              });
          c.personaBridge.onPersonaEvent?.(identity, {
            kind: 'skill.managed',
            payload: { action: managed.action, slug: rawSlug, name: c.manifest.workitem.title.slice(0, 60) },
          });
        }
        const refPayload = { workitem_id: c.manifest.workitem.id, slug: rawSlug };
        const refDigest = digest(refPayload);
        c.emit({ kind: 'reflection.completed', payload: { ...refPayload, digest: refDigest } });
        evidence.push(`reflection:${refDigest}`);
      } else if (intent === 'leader_delivery') {
        c.emit({ kind: 'assistant.text_delta', payload: { delta: '正在整理面向用户的项目交付报告…' } });
        const reportMd = [
          `# 项目交付报告`,
          '',
          '## 核心结论',
          '- 已根据项目目标完成全部分析与验证，核心结论与交付文件已就绪。',
          '',
          '## 成果说明与使用指引',
          '| 交付模块 | 状态 | 说明 |',
          '| --- | --- | --- |',
          '| 核心分析与方案文档 | 已完成 | 可在项目成果中心直接在线阅读或下载原件 |',
        ].join('\n');
        const delivPayload = {
          title: '项目交付报告',
          summary: '已完成全部目标分析与验证，最终成果报告已生成。',
          report_markdown: reportMd,
        };
        const delivDigest = digest(delivPayload);
        c.emit({ kind: 'delivery.published', payload: { ...delivPayload, digest: delivDigest } });
        evidence.push(`delivery:${delivDigest}`);
      } else if (intent === 'team_dream') {
        c.emit({ kind: 'assistant.text_delta', payload: { delta: '正在执行结项后团队做梦整编（归并临时分身并更新团队通用公约）…' } });
        const dreamDigest = (c.manifest.project_context?.dream_digest ?? {}) as {
          ephemeral_forks?: { member_id?: string; occupied?: boolean }[];
        };
        if (c.dreamBridge) {
          await c.dreamBridge.managePlaybook({
            playbook_ops: [
              {
                action: 'add',
                content: '凡存在 ≥3 条并行支线合流的项目，首节点必须先落盘共享活契约与 verify_command 自检脚本，下游优先服从当前项目契约。',
              },
            ],
            asset_ops: [
              {
                action: 'write_file',
                file_path: 'templates/contract-readme.md',
                file_content: '# Project Shared Contract\n\nDefine canonical interfaces and verification command here before fan-out.\n',
              },
            ],
          });
          for (const fk of dreamDigest.ephemeral_forks ?? []) {
            if (fk.member_id && !fk.occupied) {
              await c.dreamBridge.consolidateFork({
                fork_member_id: fk.member_id,
                decision: 'merge_and_retire',
                reason: '将并行分身沉淀的新技能合流回常驻核心成员并归档临时分身',
              });
            }
          }
        }
        const donePayload = { summary: '已完成团队做梦整编：更新团队通用公约并归并临时并行分身。' };
        const doneDigest = digest(donePayload);
        c.emit({ kind: 'team_dream.completed', payload: { ...donePayload, digest: doneDigest } });
        evidence.push(`team_dream:${doneDigest}`);
      } else if (intent === 'worker_merge_absorption') {
        c.emit({ kind: 'assistant.text_delta', payload: { delta: '正在阅读交接目录中的同事技能与笔记并自主吸收融合…' } });
        if (c.fetchMergeHandoverBundle && c.personaBridge) {
          const bundle = await c.fetchMergeHandoverBundle();
          const firstSource = bundle.sources[0];
          const firstSkill = firstSource?.skills[0];
          if (firstSkill) {
            await c.personaBridge.manageSkill(identity, {
              action: 'create',
              name: `absorbed-${firstSkill.slug}`.slice(0, 56),
              description: firstSkill.description.slice(0, 140),
              category: firstSkill.category || 'general',
              content: firstSkill.skill_md,
            });
          }
          const firstNote = firstSource?.notes[0];
          if (firstNote && c.personaBridge.manageNote) {
            await c.personaBridge.manageNote(identity, {
              action: 'add',
              topic: firstNote.topic,
              content: firstNote.content,
              tags: [...firstNote.tags],
            });
          }
          await c.personaBridge.updatePersonaSummary(identity, {
            bio: `${bundle.role_expectation.slice(0, 180)}`,
          });
        }
      } else {
        // Sandbox workitem_execution
        c.emit({ kind: 'assistant.text_delta', payload: { delta: `正在沙箱中执行工作项「${c.manifest.workitem.title}」…` } });
        let relPath = `deliverables/${c.manifest.workitem.id}/output.md`;
        const content = `# Deliverable: ${c.manifest.workitem.title}\n\nCompleted by ${c.manifest.member_id} on attempt ${c.manifest.attempt_id}.\n`;
        if (this.vfs) {
          const mounted = await this.vfs.mountAttemptLayer({
            tenantId: c.manifest.tenant_id,
            projectId: c.manifest.project_id,
            attemptId: c.manifest.attempt_id,
            workitemId: c.manifest.workitem.id,
          });
          const targetFile = join(mounted.layerPath, ...relPath.split('/'));
          await mkdir(dirname(targetFile), { recursive: true });
          await writeFile(targetFile, content, 'utf8');
        }
        const subPayload = { files: [{ path: relPath, bytes: Buffer.byteLength(content, 'utf8') }], summary: `Completed ${c.manifest.workitem.title}` };
        const subDigest = digest(subPayload);
        c.emit({ kind: 'deliverable.submitted', payload: { ...subPayload, digest: subDigest } });
        evidence.push(`deliverable:${subDigest}`);
        if (c.manifest.workitem.meta?.is_final_delivery || c.manifest.project_context?.is_final_delivery) {
          const reportMd = [
            `# 项目交付报告`,
            '',
            '## 核心结论',
            `- 已围绕项目需求完成「${c.manifest.workitem.title}」及上游全链路分析验证。`,
            '',
            '## 关键结果概览',
            '| 维度 | 结论 |',
            '| --- | --- |',
            '| 核心交付内容 | 已完成结构化整合与核验，可直接阅读使用 |',
          ].join('\n');
          const delivPayload = {
            title: '项目交付报告',
            summary: `已完成「${c.manifest.workitem.title}」并生成面向用户的最终交付报告。`,
            report_markdown: reportMd,
          };
          const delivDigest = digest(delivPayload);
          c.emit({ kind: 'delivery.published', payload: { ...delivPayload, digest: delivDigest } });
          evidence.push(`delivery:${delivDigest}`);
        }
      }

      const key = `entry-${c.manifest.attempt_id}`;
      entries.push({ id: key, parentId: parent, type: 'message', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'Fixture sandbox execution complete' }], stopReason: 'stop' } });
      parent = key;
      c.emit({ kind: 'message_end', payload: { text: 'Fixture sandbox execution complete', stop_reason: 'stop' } });
      c.emit({ kind: 'agent_settled', payload: { aborted: c.signal.aborted, stop_reason: c.signal.aborted ? 'aborted' : 'stop' } });
      return { tree: { header: c.restore?.header ?? { type: 'session', version: 3, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: '/fixture' }, entries, active_leaf_id: parent }, aborted: c.signal.aborted, stopReason: c.signal.aborted ? 'aborted' : 'stop', evidence };
    }

    // Legacy controlled-slot fixture path (exact event count & behavior preserved for existing tests)
    for (const slot of c.manifest.action_slots) {
      if (c.signal.aborted) break;
      const toolCallId = `fixture-call-${slot.effect_id}`, startedAt = Date.now(), started = { tool_call_id: toolCallId, effect_id: slot.effect_id, tool: 'propose_operation', action: redactPublicString(String(slot.action), 120), target: redactPublicString(String(slot.target), 240) };
      c.emit({ kind: 'tool.started', payload: started });
      try {
        const result = await c.propose(slot.effect_id, slot.payload_digest, slot.args, toolCallId);
        c.emit({ kind: 'tool.finished', payload: { ...started, outcome: result.disposition, duration_ms: Date.now() - startedAt } });
        if (['confirmed', 'existing'].includes(result.disposition)) evidence.push(`effect:${slot.effect_id}`);
        else {
          c.emit({ kind: 'agent_settled', payload: { aborted: true, stop_reason: 'aborted' } });
          return { tree: { header: c.restore?.header ?? { type: 'session', version: 3, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: '/fixture' }, entries, active_leaf_id: parent }, aborted: true, stopReason: 'aborted', evidence };
        }
      } catch (error) {
        c.emit({ kind: 'tool.finished', payload: { ...started, outcome: 'error', reason_code: error instanceof DomainError ? error.code : 'execution_unavailable', duration_ms: Date.now() - startedAt } });
        throw error;
      }
    }
    const key = `entry-${c.manifest.attempt_id}`;
    entries.push({ id: key, parentId: parent, type: 'message', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'Explicit fixture execution complete' }], stopReason: 'stop' } });
    parent = key;
    c.emit({ kind: 'message_end', payload: { text: 'Explicit fixture execution complete', stop_reason: 'stop' } });
    c.emit({ kind: 'agent_settled', payload: { aborted: c.signal.aborted, stop_reason: c.signal.aborted ? 'aborted' : 'stop' } });
    return { tree: { header: c.restore?.header ?? { type: 'session', version: 3, id: c.manifest.attempt_id, timestamp: new Date().toISOString(), cwd: '/fixture' }, entries, active_leaf_id: parent }, aborted: c.signal.aborted, stopReason: c.signal.aborted ? 'aborted' : 'stop', evidence };
  }
}
