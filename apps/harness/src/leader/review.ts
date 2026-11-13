/**
 * Leader review of a settled member attempt (WBS-2.5 + Sandbox Deliverable Commit).
 *
 * A settled agent is evidence, not a verdict: `agent_settled` never marks work done. The leader port
 * answers one of three decisions — accept, rework (new work revision, old evidence kept) or request
 * supplement (state unchanged). Only an explicit `accept` records `leader_accepted`, commits Worker
 * sandbox write-layer deliverables into Project VFS, and registers verified SHA-256 project assets.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ObjectStore, ProjectWorkspaceVfs } from '@harness/adapters';
import { PersonaStore, appendEvent, id, type Audit, type Database, type DbRow } from '@harness/db';
import { DomainError, requireRule } from '@harness/domain';
import type { Actor, CommandInput, ProjectProjection } from '@harness/contracts';
import { awaitCommandSettled } from './command.js';
import { registerVerifiedBytesAsProjectAsset } from './deliverable-assets.js';

export type LeaderReviewDecision = 'accept' | 'rework' | 'request_supplement';
export const LEADER_REVIEW_DECISIONS: readonly LeaderReviewDecision[] = ['accept', 'rework', 'request_supplement'];
/** Hard upper bound on review rework rounds per workitem specification to prevent infinite ping-pong loops. */
export const MAX_REVIEW_REWORK_ROUNDS = 2;

export interface LeaderReviewWorkItem {
  id: string;
  title: string;
  revision: number;
  state: string;
  dependencies: string[];
  acceptance_criteria: string[];
  evidence: string[];
  leader_retry_guidance?: string | null;
}
export interface DeliverableVerificationReceipt {
  command?: string;
  exit_code?: number;
  output_excerpt?: string;
  bypassed?: boolean;
  bypass_reason?: string;
}

export interface LeaderReviewInput {
  project: { id: string; name: string; description?: string; plan_digest: string; plan_revision: number };
  workitem: LeaderReviewWorkItem;
  attempt: {
    id: string;
    phase: string;
    work_revision: number;
    evidence: string[];
    deliverables?: { path: string; bytes: number; sha256?: string }[];
    file_excerpts?: { path: string; excerpt: string }[];
    verification?: DeliverableVerificationReceipt;
    published_delivery?: { title: string; summary: string; report_excerpt: string; total_chars?: number; report_file?: string };
    rework_count?: number;
    summary?: string;
  };
}

export interface LeaderReview {
  decision: LeaderReviewDecision;
  reason: string;
  required_changes?: string[];
}

export interface LeaderReviewer {
  readonly name: string;
  review(input: LeaderReviewInput): Promise<LeaderReview>;
}

/**
 * Default deterministic reviewer (used in fixture mode and as safe fallback).
 */
export function deterministicReview(input: LeaderReviewInput): LeaderReview {
  const criteria = input.workitem.acceptance_criteria;
  if (input.attempt.evidence.length) {
    const delivNote = input.attempt.deliverables?.length
      ? `（含沙箱交付产物 ${input.attempt.deliverables.map(d => d.path).join('、')}）`
      : '';
    return {
      decision: 'accept',
      reason: `证据齐全（${input.attempt.evidence.length} 条）${delivNote}，判定验收标准已覆盖`,
    };
  }
  return {
    decision: 'rework',
    reason: '尝试没有留下可核验证据',
    required_changes: criteria.length ? criteria.map(item => `提供满足「${item}」的证据`) : ['重新执行并提交可核验的证据'],
  };
}

export type ReviewThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

function isDeepResearchV2ReviewProfile(): boolean {
  return process.env.HARNESS_RESEARCH_PROFILE?.trim().toLowerCase() === 'deep_research_v2';
}

/**
 * Real LLM-backed Leader reviewer for production Pi mode, with strict JSON validation and fallback.
 */
export class ModelLeaderReviewer implements LeaderReviewer {
  readonly name = 'pi-model-reviewer';
  private readonly thinkingLevel: ReviewThinkingLevel;
  constructor(
    private readonly runtime: ModelRuntime,
    private readonly provider: string,
    private readonly modelId: string,
    options?: { thinkingLevel?: ReviewThinkingLevel },
  ) {
    this.thinkingLevel = options?.thinkingLevel ?? 'off';
  }

  async review(input: LeaderReviewInput): Promise<LeaderReview> {
    if (!input.attempt.evidence.length) return deterministicReview(input);
    const bypassed = input.attempt.verification?.bypassed === true;
    const deepResearchV2 = isDeepResearchV2ReviewProfile();
    const fallbackOnError = (): LeaderReview =>
      bypassed
        ? {
            decision: 'rework',
            reason: 'Worker 跳过了失败的契约自检命令，且 Leader 模型未能产出有效评审结论，拒绝自动放行',
            required_changes: ['修复交付物使其通过 verify_command 自检，或明确解决契约冲突后重新提交'],
          }
        : deterministicReview(input);

    const model = this.runtime.getModel(this.provider, this.modelId);
    if (!model) return fallbackOnError();

    const verifLine = input.attempt.verification
      ? input.attempt.verification.bypassed
        ? `契约自检回执：【警告：Worker 申诉跳过了失败的自检】命令=${input.attempt.verification.command ?? ''}｜退出码=${String(input.attempt.verification.exit_code ?? '?')}｜申诉理由=${input.attempt.verification.bypass_reason ?? ''}｜输出=${input.attempt.verification.output_excerpt ?? ''}`
        : `契约自检回执：PASS（命令=${input.attempt.verification.command ?? ''}，退出码=${String(input.attempt.verification.exit_code ?? 0)}${input.attempt.verification.output_excerpt ? `，输出摘要=${input.attempt.verification.output_excerpt}` : ''}）`
      : '';
    const excerptBlock = input.attempt.file_excerpts?.length
      ? [
          '提交产物内容抽样：',
          ...input.attempt.file_excerpts.map(f => `--- ${f.path} ---\n${f.excerpt}`),
        ].join('\n')
      : '';

    const briefBlock = input.project.description?.trim()
      ? [
          '【项目原始需求（逐字核对基准）】',
          input.project.description.trim(),
        ].join('\n')
      : '';

    const isFinalDeliveryReview = Boolean(input.attempt.published_delivery);
    const deliveryBlock = input.attempt.published_delivery
      ? [
          `【终局面向用户交付报告审查（${deepResearchV2 ? 'DeepResearch v2 全文质量门禁' : '重点核验完整性与可读性'}）】`,
          `- 报告标题：${input.attempt.published_delivery.title}`,
          `- 执行摘要：${input.attempt.published_delivery.summary}`,
          ...(typeof input.attempt.published_delivery.total_chars === 'number'
            ? [`- 发布正文总字符数：${input.attempt.published_delivery.total_chars}`]
            : []),
          `- 报告正文${deepResearchV2 ? '（完整或高覆盖审阅）' : '抽样'}：\n${input.attempt.published_delivery.report_excerpt}`,
          `- 终局审查纪律：该报告直接呈现给终端人类用户！若正文残留内部工程外键代号（如 [F-01][R-03] 悬空标签）、只是简短结论摘要/目录索引而未发布完整终稿全文、或写成内部机检验收账单导致用户看不懂，必须判 rework 并要求通过 publish_project_delivery({ report_file }) 发布完整脱壳正文！`,
          ...(deepResearchV2
            ? [
                '- 【DeepResearch v2 终局严审 5 项硬核门禁】（请逐项对照上方《项目原始需求》核验终稿全文）：',
                '  1) **逐字结构与表名对齐**：题目要求的所有分节、子问题、指定对比维度与**精确表格标题**是否全部出现且与原题措辞逐字一致（尤其是显式命名的比较表/汇总表）；',
                '  2) **对比表显式极值与经典优缺点**：凡涉及制度/方案/算法/模型对比表，是否不仅平铺描述，而且明确写出了**横纵向极值与排序结论**（例如哪项总福利最高/福利损失最大、哪项收入最多/最少、哪项最灵活/现实可行性最差等）及学界公认的核心优缺点；',
                '  3) **主流共识、经典概念树、算法机理与权威资源完备性**：是否漏掉该学科公认的教科书级经典方法/机理/权威数据库/典型实证案例；是否错误自我推翻主流学术或历史共识；关键定量论点是否给出具体数字、年份及必要的多统计口径并列说明；',
                '  4) **规范 Canonical URL 与行文语言**：资源/数据库/工具表中的官方 URL 是否为规范可访问的正式入口（而非明显失效或未规范化的裸占位符），全文语言是否与原题严格一致且零内部工程代号；',
                '  5) **防无谓返工纪律**：仅当存在上述 1–4 项中的明确、实质性硬缺口时才判 `rework` 并给出具体可逐条执行的 `required_changes`（明确指出缺哪张表名、缺哪项极值对比、缺哪些经典算法/数据库/案例或 URL 需用 `deep_read(action="resolve_urls")` 校准）；若 1–4 项已全面达标，必须果断 `accept`！',
              ]
            : []),
        ].join('\n')
      : '';

    const prompt = [
      '你是团队 Leader，请评审下属 Worker 提交的工作项执行结果，只输出一个 JSON 对象：{"decision":"accept"|"rework","reason":"中文理由","required_changes":["如需返工列出具体可操作修改项"]}。不要输出任何额外说明。',
      '【评审准则】仅当存在实质性硬伤时判 rework：① 缺失核心验收产出、核心子问题漏答或违规跳过 verify_command；② 终局面向用户的交付报告被缩写成简短摘要（未发布完整成果文件）、混入内部台账代号/机检过程账，或在 DeepResearch v2 终局门禁中遗漏题目逐字要求的表格标题/对比表显式极值结论/经典核心方法与权威数据库清单/主流共识；③ 明显违背用户明确需求或以空洞免责声明代替实质分析。严禁因细枝末节的措辞偏好或后台候选台账未全量引用等非实质问题随意打回！',
      `当前系统真实日期：${new Date().toISOString().slice(0, 10)}（凡不晚于该日期的公开统计数据与网页均属真实已发生时间，切勿按旧训练截止日误判为“未来数据”！）`,
      `项目：${input.project.name}`,
      briefBlock,
      `工作项：${input.workitem.title}（已返工次数：${input.attempt.rework_count ?? 0}/${MAX_REVIEW_REWORK_ROUNDS}）`,
      `验收标准：${input.workitem.acceptance_criteria.join('；') || '提交可验证产出'}`,
      ...(input.workitem.leader_retry_guidance?.trim()
        ? [
            `【Leader 故障恢复 / 授权范围调整指引（优先级高于冲突的原验收条款）】${input.workitem.leader_retry_guidance.trim()}`,
          ]
        : []),
      `可核验证据：${input.attempt.evidence.join(', ')}`,
      `提交的沙箱产物文件：${(input.attempt.deliverables ?? []).map(d => `${d.path} (${d.bytes}B)`).join(', ') || '（无独立文件）'}`,
      `Worker 完成总结：${input.attempt.summary ?? '（无附加总结）'}`,
      verifLine,
      deliveryBlock,
      excerptBlock,
    ]
      .filter(Boolean)
      .join('\n');

    const useReasoning =
      model.reasoning === true &&
      this.thinkingLevel !== 'off' &&
      (deepResearchV2 || isFinalDeliveryReview);
    const timeoutMs = deepResearchV2 && isFinalDeliveryReview ? 180_000 : useReasoning ? 120_000 : 60_000;
    const primaryMaxTokens = useReasoning ? 16384 : 8192;

    const tryComplete = async (userPrompt: string, maxTokens: number, allowReasoning: boolean): Promise<LeaderReview | null> => {
      const opts: Record<string, unknown> = { maxTokens, signal: AbortSignal.timeout(timeoutMs) };
      if (allowReasoning && useReasoning) {
        opts.reasoningEffort = this.thinkingLevel;
      }
      const res = await this.runtime.complete(
        model,
        { messages: [{ role: 'user', content: userPrompt, timestamp: Date.now() }] },
        opts as never,
      );
      const rawText = res.content.filter(c => c.type === 'text').map(c => c.text).join('').trim();
      const jsonMatch = /\{[\s\S]*\}/.exec(rawText);
      if (!jsonMatch) return null;
      const parsed = JSON.parse(jsonMatch[0]) as LeaderReview;
      if (!LEADER_REVIEW_DECISIONS.includes(parsed.decision) || !parsed.reason?.trim()) return null;
      return normalizeReview(parsed);
    };

    try {
      const first = await tryComplete(prompt, primaryMaxTokens, true);
      if (first) return first;
      if (bypassed || (deepResearchV2 && isFinalDeliveryReview)) {
        const second = await tryComplete(`${prompt}\n\n请立刻直接输出单行 JSON 判定，不要长篇思考。`, 4096, false);
        if (second) return second;
      }
      return fallbackOnError();
    } catch {
      return fallbackOnError();
    }
  }
}

function normalizeReview(raw: LeaderReview): LeaderReview {
  requireRule(LEADER_REVIEW_DECISIONS.includes(raw?.decision), 'leader_review_decision_invalid');
  const reason = typeof raw.reason === 'string' ? raw.reason.trim() : '';
  requireRule(reason.length > 0, 'leader_review_reason_missing');
  const changes = Array.isArray(raw.required_changes)
    ? raw.required_changes.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map(c => c.trim()).slice(0, 8)
    : [];
  return { decision: raw.decision, reason: reason.slice(0, 4000), ...(changes.length ? { required_changes: changes } : {}) };
}

export interface ReviewRuntime {
  db: Database;
  submit(actor: Actor, projectId: string, input: CommandInput, key: string): Promise<DbRow>;
  processOne(owner: string): Promise<boolean>;
  vfs?: ProjectWorkspaceVfs;
  objects?: ObjectStore;
}

export interface ReviewOutcome {
  workitem_id: string;
  attempt_id: string;
  decision: LeaderReviewDecision;
  reason: string;
  required_changes: string[];
  workitem_state: string;
  work_revision: number;
  command_id: string | null;
  idempotent_replay: boolean;
  committed_assets?: { asset_id: string; name: string; sha256: string; byte_length: number }[];
}

export interface ReviewOptions {
  project_id: string;
  workitem_id: string;
  attempt_id: string;
  reviewer: LeaderReviewer;
  owner: string;
}

const projectionQuery = 'SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2';
const planQuery = "SELECT data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='plan.recorded' ORDER BY seq DESC LIMIT 1";
const reviewQuery = "SELECT data FROM project_events WHERE tenant_id=$1 AND project_id=$2 AND kind='leader_review' AND data->>'attempt_id'=$3 ORDER BY seq DESC LIMIT 1";

async function loadPlanCriteria(db: Database, tenant: string, projectId: string): Promise<Map<string, string[]>> {
  const row = (await db.query(planQuery, [tenant, projectId])).rows[0];
  const items = Array.isArray((row?.data as { workitems?: unknown } | undefined)?.workitems)
    ? (row!.data as { workitems: { id?: unknown; acceptance_criteria?: unknown }[] }).workitems
    : [];
  const criteria = new Map<string, string[]>();
  for (const item of items) {
    const wid = typeof item.id === 'string' ? item.id : '';
    const list = Array.isArray(item.acceptance_criteria) ? item.acceptance_criteria.filter((c): c is string => typeof c === 'string') : [];
    if (wid) criteria.set(wid, list);
  }
  return criteria;
}

export async function reviewSettledResult(runtime: ReviewRuntime, a: Audit, actor: Actor, options: ReviewOptions): Promise<ReviewOutcome> {
  requireRule(actor.canApprove === false, 'leader_self_approval');
  const attempt = (
    await runtime.db.query(
      `SELECT a.phase,a.recovery_cursor,b.project_id,b.workitem_id,b.work_revision,b.member_id
       FROM attempts a JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       WHERE a.tenant_id=$1 AND a.id=$2`,
      [a.tenant, options.attempt_id],
    )
  ).rows[0];
  requireRule(attempt, 'review_attempt_not_found');
  requireRule(String(attempt.project_id) === options.project_id, 'review_project_mismatch');
  requireRule(String(attempt.workitem_id) === options.workitem_id, 'review_workitem_mismatch');
  requireRule(String(attempt.phase) === 'succeeded', 'review_result_not_settled');
  const evidence = Array.isArray((attempt.recovery_cursor as { evidence?: unknown } | null)?.evidence)
    ? [...new Set((attempt.recovery_cursor as { evidence: string[] }).evidence)]
    : [];
  requireRule(evidence.length > 0, 'result_evidence_required');

  const replay = (await runtime.db.query(reviewQuery, [a.tenant, options.project_id, options.attempt_id])).rows[0];
  const project = (await runtime.db.query(projectionQuery, [a.tenant, options.project_id])).rows[0]?.data as ProjectProjection | undefined;
  requireRule(project, 'project_not_found');
  const workitem = (project!.workitems ?? []).find(item => item.id === options.workitem_id);
  requireRule(workitem, 'review_workitem_not_found');
  if (replay || workitem!.accepted) {
    const data = replay?.data as { decision?: string; reason?: string; required_changes?: string[] } | undefined;
    return {
      workitem_id: options.workitem_id,
      attempt_id: options.attempt_id,
      decision: (data?.decision as LeaderReviewDecision | undefined) ?? 'accept',
      reason: data?.reason ?? '工作项已接受',
      required_changes: data?.required_changes ?? [],
      workitem_state: workitem!.state,
      work_revision: workitem!.revision,
      command_id: null,
      idempotent_replay: true,
    };
  }

  // Extract Worker-submitted deliverables summary & optional final delivery publication if present
  const delivEvents = (
    await runtime.db.query(
      "SELECT kind, payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind IN ('deliverable.submitted', 'delivery.published') ORDER BY local_seq ASC",
      [a.tenant, options.attempt_id],
    )
  ).rows;
  const submittedFiles: { path: string; bytes: number; sha256?: string }[] = [];
  const summaries: string[] = [];
  let verificationReceipt: DeliverableVerificationReceipt | undefined;
  let publishedDelivery: { title: string; summary: string; report_excerpt: string; total_chars: number; report_file?: string } | undefined;
  const deepResearchV2 = isDeepResearchV2ReviewProfile();
  const reportExcerptLimit = deepResearchV2 ? 90_000 : 4_500;
  const reportExcerptHead = deepResearchV2 ? 60_000 : 2_800;
  const reportExcerptTail = deepResearchV2 ? 30_000 : 1_400;

  for (const r of delivEvents) {
    if (r.kind === 'delivery.published') {
      const dp = (r.payload ?? {}) as { title?: string; summary?: string; report_markdown?: string; report_file?: string };
      const rawReport = String(dp.report_markdown ?? '');
      publishedDelivery = {
        title: String(dp.title ?? '项目交付报告'),
        summary: String(dp.summary ?? ''),
        total_chars: rawReport.length,
        ...(typeof dp.report_file === 'string' && dp.report_file ? { report_file: dp.report_file } : {}),
        report_excerpt:
          rawReport.length <= reportExcerptLimit
            ? rawReport
            : `${rawReport.slice(0, reportExcerptHead)}\n... [省略 ${rawReport.length - (reportExcerptHead + reportExcerptTail)} 字符] ...\n${rawReport.slice(-reportExcerptTail)}`,
      };
      continue;
    }
    const p = (r.payload ?? {}) as {
      files?: { path?: string; bytes?: number; sha256?: string }[];
      summary?: string;
      verification?: DeliverableVerificationReceipt;
      verification_bypassed?: boolean;
      bypass_reason?: string;
    };
    if (typeof p.summary === 'string' && p.summary.trim()) summaries.push(p.summary.trim());
    if (p.verification && typeof p.verification === 'object') {
      verificationReceipt = p.verification;
    } else if (p.verification_bypassed) {
      verificationReceipt = { bypassed: true, ...(typeof p.bypass_reason === 'string' ? { bypass_reason: p.bypass_reason } : {}) };
    }
    for (const f of Array.isArray(p.files) ? p.files : []) {
      if (typeof f.path === 'string') {
        submittedFiles.push({ path: f.path, bytes: Number(f.bytes ?? 0), ...(typeof f.sha256 === 'string' ? { sha256: f.sha256 } : {}) });
      }
    }
  }

  const fileExcerpts: { path: string; excerpt: string }[] = [];
  let maxSubmittedMdChars = 0;
  let maxSubmittedMdPath = '';
  let projectBriefText: string | undefined = typeof project!.description === 'string' && project!.description.trim()
    ? project!.description.trim().slice(0, 16_000)
    : undefined;
  if (project!.workspace_mode === 'sandbox_v1' && runtime.vfs) {
    const layerDir = runtime.vfs.layerPath(options.attempt_id);
    if (deepResearchV2) {
      try {
        const briefRaw = (await readFile(join(layerDir, 'PROJECT_BRIEF.md'), 'utf8')).trim();
        if (briefRaw) projectBriefText = briefRaw.slice(0, 16_000);
      } catch {
        /* fallback to project.description */
      }
    }
    if (submittedFiles.length > 0) {
      let remainingChars = deepResearchV2 ? 24_000 : 6_000;
      const perFileCap = deepResearchV2 ? 8_000 : 1_500;
      for (const f of submittedFiles) {
        if (/\.(?:md|markdown)$/i.test(f.path)) {
          try {
            const fullMd = (await readFile(join(layerDir, ...f.path.split('/')), 'utf8')).trim();
            if (fullMd.length > maxSubmittedMdChars) {
              maxSubmittedMdChars = fullMd.length;
              maxSubmittedMdPath = f.path;
            }
          } catch {
            /* ignore */
          }
        }
      }
      for (const f of submittedFiles.slice(0, 6)) {
        if (remainingChars <= 200) break;
        try {
          const raw = await readFile(join(layerDir, ...f.path.split('/')), 'utf8');
          const cap = Math.min(remainingChars, perFileCap);
          const excerpt =
            raw.length <= cap
              ? raw
              : `${raw.slice(0, Math.floor(cap * 0.65))}\n... [省略 ${raw.length - cap} 字符] ...\n${raw.slice(-Math.floor(cap * 0.35))}`;
          fileExcerpts.push({ path: f.path, excerpt });
          remainingChars -= excerpt.length;
        } catch {
          /* binary or unreadable file skipped cleanly */
        }
      }
    }
  }

  const criteria = workitem!.meta?.acceptance_criteria ?? (await loadPlanCriteria(runtime.db, a.tenant, options.project_id)).get(options.workitem_id) ?? [];
  const priorReworkCount = Number(workitem!.meta?.review_rework_count ?? 0);
  const requiresFinalDeliveryPub = workitem!.meta?.is_final_delivery === true;
  const hasRealSandboxEvidence =
    project!.workspace_mode !== 'sandbox_v1' ||
    submittedFiles.length > 0 ||
    Boolean(publishedDelivery) ||
    evidence.some(e => e.startsWith('deliverable:') || e.startsWith('delivery:') || e.startsWith('effect:'));

  const isAbridgedFinalDelivery =
    requiresFinalDeliveryPub &&
    Boolean(publishedDelivery) &&
    maxSubmittedMdChars >= 2000 &&
    publishedDelivery!.total_chars < maxSubmittedMdChars * 0.7;

  let review: LeaderReview = !hasRealSandboxEvidence
    ? {
        decision: 'rework',
        reason: '沙箱执行未调用 submit_deliverable（或 publish_project_delivery）提交任何可验证交付成果，不能仅凭会话快照通过验收',
        required_changes: ['在沙箱工作目录生成完整交付文件并显式调用 submit_deliverable / publish_project_delivery 提交'],
      }
    : requiresFinalDeliveryPub && !publishedDelivery
      ? {
          decision: 'rework',
          reason: '当前工作项承担面向用户的最终成果交付职责，尚未调用 publish_project_delivery 发布可读的最终交付报告',
          required_changes: ['基于已核验成果合成为面向人类用户的完整交付报告，并调用 publish_project_delivery 发布'],
        }
      : isAbridgedFinalDelivery
        ? {
            decision: 'rework',
            reason: `终局交付报告发生严重缩水：沙箱已提交完整成果文件 ${maxSubmittedMdPath}（${maxSubmittedMdChars} 字符），但 publish_project_delivery 发布正文仅 ${publishedDelivery!.total_chars} 字符`,
            required_changes: [
              `严禁另写简短结论摘要替代完整报告！请确保 ${maxSubmittedMdPath} 已清除内部编号痕迹，然后调用 publish_project_delivery({ report_file: "${maxSubmittedMdPath}", ... }) 原样发布全文`,
            ],
          }
      : normalizeReview(
          await options.reviewer.review({
            project: {
              id: options.project_id,
              name: project!.name,
              ...(projectBriefText ? { description: projectBriefText } : {}),
              plan_digest: project!.plan_digest,
              plan_revision: project!.plan_revision,
            },
            workitem: {
              id: workitem!.id,
              title: workitem!.title,
              revision: workitem!.revision,
              state: workitem!.state,
              dependencies: [...workitem!.dependencies],
              acceptance_criteria: criteria,
              evidence: [...workitem!.evidence],
              ...(workitem!.meta?.leader_retry_guidance ? { leader_retry_guidance: workitem!.meta.leader_retry_guidance } : {}),
            },
            attempt: {
              id: options.attempt_id,
              phase: String(attempt.phase),
              work_revision: Number(attempt.work_revision),
              evidence,
              rework_count: priorReworkCount,
              ...(submittedFiles.length ? { deliverables: submittedFiles } : {}),
              ...(fileExcerpts.length ? { file_excerpts: fileExcerpts } : {}),
              ...(verificationReceipt ? { verification: verificationReceipt } : {}),
              ...(publishedDelivery ? { published_delivery: publishedDelivery } : {}),
              ...(summaries.length ? { summary: summaries.join('；') } : {}),
            },
          }),
        );

  // Re-verify post-LLM review state in case a sibling Harness replica settled or advanced this workitem while LLM was running
  const postLlmReplay = (await runtime.db.query(reviewQuery, [a.tenant, options.project_id, options.attempt_id])).rows[0];
  const postLlmProj = (await runtime.db.query(projectionQuery, [a.tenant, options.project_id])).rows[0]?.data as ProjectProjection | undefined;
  const postLlmWork = (postLlmProj?.workitems ?? []).find(item => item.id === options.workitem_id);
  if (postLlmReplay || !postLlmWork || postLlmWork.accepted || postLlmWork.revision > Number(attempt.work_revision)) {
    const rData = postLlmReplay?.data as { decision?: string; reason?: string; required_changes?: string[] } | undefined;
    return {
      workitem_id: options.workitem_id,
      attempt_id: options.attempt_id,
      decision: (rData?.decision as LeaderReviewDecision | undefined) ?? 'accept',
      reason: rData?.reason ?? '并发副本已完成评审',
      required_changes: rData?.required_changes ?? [],
      workitem_state: postLlmWork?.state ?? workitem!.state,
      work_revision: postLlmWork?.revision ?? workitem!.revision,
      command_id: null,
      idempotent_replay: true,
    };
  }

  // Bounded rework convergence: once a workitem has already been sent back `MAX_REVIEW_REWORK_ROUNDS` times
  // and now submits real non-empty evidence (and non-abridged final delivery publication when required), prevent infinite rework ping-pong!
  if (
    review.decision === 'rework' &&
    priorReworkCount >= MAX_REVIEW_REWORK_ROUNDS &&
    hasRealSandboxEvidence &&
    (!requiresFinalDeliveryPub || (Boolean(publishedDelivery) && !isAbridgedFinalDelivery)) &&
    verificationReceipt?.bypassed !== true
  ) {
    review = {
      decision: 'accept',
      reason: `已完成 ${priorReworkCount} 轮同会话返工改进并提交有效产物（达有界返工上限 ${MAX_REVIEW_REWORK_ROUNDS} 轮，自动收敛验收；评审备注：${review.reason}）`,
    };
  }

  const recordResult = async (key: string): Promise<{ id: string; status: string }> => {
    const command = await runtime.submit(
      actor,
      options.project_id,
      { kind: 'RecordResult', payload: { attempt_id: options.attempt_id, workitem_id: options.workitem_id, evidence } },
      key,
    );
    return { id: String(command.id), status: await awaitCommandSettled(runtime, a.tenant, String(command.id), options.owner) };
  };

  let commandId: string | null = null;
  let workRevision = workitem!.revision;
  const committedAssets: { asset_id: string; name: string; sha256: string; byte_length: number }[] = [];

  if (review.decision === 'accept') {
    // Commit sandbox write-layer deliverables to immutable Project VFS and register verified SHA-256 assets!
    if (project!.workspace_mode === 'sandbox_v1' && runtime.vfs) {
      const layerMeta = await runtime.vfs.readLayerMeta(options.attempt_id);
      if (layerMeta && !layerMeta.fenced) {
        const selectedPaths = submittedFiles.map(f => f.path).filter(Boolean);
        try {
          const committed = await runtime.vfs.commitAttemptDeliverables({
            tenantId: a.tenant,
            projectId: options.project_id,
            attemptId: options.attempt_id,
            workitemId: options.workitem_id,
            ...(selectedPaths.length > 0 ? { selectedPaths } : {}),
          });
          if (runtime.objects) {
            for (const deliv of committed.deliverables) {
              const reg = await registerVerifiedBytesAsProjectAsset(runtime.db, runtime.objects, a, {
                projectId: options.project_id,
                workitemId: options.workitem_id,
                name: deliv.name,
                bytes: deliv.bytes,
                intentSeed: `${options.attempt_id}:${deliv.rel_path}`,
              });
              committedAssets.push({ asset_id: reg.asset_id, name: reg.name, sha256: reg.sha256, byte_length: reg.byte_length });
            }
          }
        } catch (error) {
          if (error instanceof DomainError && error.code === 'vfs_concurrent_write_conflict') {
            review = {
              decision: 'rework',
              reason: '沙箱提交检测到并发文件写冲突（其他并发任务已更新同一路径），请基于最新 VFS 基线合并更改后重新提交',
              required_changes: ['在新挂载的最新基线写层上合并修改并重新调用 submit_deliverable'],
            };
          } else {
            throw error;
          }
        }
      }
    }
  }

  if (review.decision === 'accept') {
    const command = await runtime.submit(
      actor,
      options.project_id,
      { kind: 'RecordResult', payload: { attempt_id: options.attempt_id, workitem_id: options.workitem_id, evidence, leader_accepted: true } },
      `review:${options.attempt_id}:accept`,
    );
    commandId = String(command.id);
    const status = await awaitCommandSettled(runtime, a.tenant, commandId, options.owner);
    requireRule(status === 'confirmed', 'leader_review_accept_failed');
    const projected = (await runtime.db.query(projectionQuery, [a.tenant, options.project_id])).rows[0]?.data as ProjectProjection | undefined;
    requireRule(projected?.workitems?.find(item => item.id === options.workitem_id)?.accepted === true, 'leader_review_accept_not_projected');
    workRevision = workitem!.revision;
    // Clear transient reopen/rework flags once accepted cleanly so downstream state stays tidy
    if (workitem!.meta?.reopen_mode || workitem!.meta?.self_check_broadcast_id || workitem!.meta?.last_review_feedback) {
      const cleanedItems = (projected!.workitems ?? []).map(item =>
        item.id === options.workitem_id && item.meta
          ? {
              ...item,
              meta: {
                ...item.meta,
                reopen_mode: null,
                self_check_broadcast_id: null,
              },
            }
          : item,
      );
      const cleanCmd = await runtime.submit(
        actor,
        options.project_id,
        { kind: 'RevisePlan', payload: { workitems: cleanedItems } },
        `review:${options.attempt_id}:accept-clean`,
      );
      await awaitCommandSettled(runtime, a.tenant, String(cleanCmd.id), options.owner).catch(() => {});
    }
  } else {
    if (project!.workspace_mode === 'sandbox_v1' && runtime.vfs) {
      await runtime.vfs.fenceAttemptLayer(options.attempt_id).catch(() => {});
    }
    const recorded = await recordResult(`review:${options.attempt_id}:record`);
    requireRule(recorded.status === 'confirmed', 'leader_review_record_failed');
    commandId = recorded.id;
    if (review.decision === 'rework') {
      const current = (await runtime.db.query(projectionQuery, [a.tenant, options.project_id])).rows[0]?.data as ProjectProjection;
      const formattedFeedback = [
        review.reason,
        ...(review.required_changes?.length ? ['修改要点：', ...review.required_changes.map((c, idx) => `${idx + 1}. ${c}`)] : []),
      ].join('\n');
      const bumped = (current.workitems ?? []).map(item =>
        item.id === options.workitem_id
          ? {
              ...item,
              revision: item.revision + 1,
              state: 'ready',
              accepted: false,
              evidence: [...new Set([...item.evidence, ...evidence])],
              meta: {
                ...(item.meta ?? {}),
                preferred_member_id: String(attempt.member_id),
                review_rework_count: priorReworkCount + 1,
                last_review_feedback: formattedFeedback.slice(0, 8000),
                reopen_mode: 'review_rework' as const,
                ...(project!.workspace_mode === 'sandbox_v1'
                  ? { preserve_drafts: true, carry_over_attempt_id: options.attempt_id }
                  : {}),
              },
            }
          : item,
      );
      workRevision = workitem!.revision + 1;
      const plan = await runtime.submit(actor, options.project_id, { kind: 'RevisePlan', payload: { workitems: bumped } }, `review:${options.attempt_id}:rework:${workRevision}`);
      const status = await awaitCommandSettled(runtime, a.tenant, String(plan.id), options.owner);
      requireRule(status === 'confirmed', 'leader_review_rework_failed');
      commandId = String(plan.id);
    }
  }

  const latest = (await runtime.db.query(projectionQuery, [a.tenant, options.project_id])).rows[0]?.data as ProjectProjection | undefined;
  const state = (latest?.workitems ?? []).find(item => item.id === options.workitem_id)?.state ?? workitem!.state;
  await runtime.db.transaction(async c => {
    await appendEvent(c, a, options.project_id, 'leader_review', {
      decision: review.decision,
      work_item_id: options.workitem_id,
      attempt_id: options.attempt_id,
      work_revision: workRevision,
      previous_revision: workitem!.revision,
      reason: review.reason,
      required_changes: review.required_changes ?? [],
      evidence,
      committed_assets: committedAssets,
      reviewer: options.reviewer.name,
      command_id: commandId,
    });
  });

  // v2.5 post-acceptance persona evolution hooks (best-effort, idempotent, never blocks review result):
  // 1) Auto-promote a `reserve` specialist back to `core` once their work is accepted.
  // 2) Award clean-project milestone tier promotion (+1 full tier / +3 rank levels per K=3 clean projects).
  if (review.decision === 'accept' && String(attempt.member_id ?? '')) {
    try {
      const projMeta = (
        await runtime.db.query('SELECT team_id FROM project_projections WHERE tenant_id=$1 AND id=$2', [a.tenant, options.project_id])
      ).rows[0];
      if (projMeta?.team_id) {
        const teamId = String(projMeta.team_id);
        const memberId = String(attempt.member_id);
        const personas = new PersonaStore(runtime.db);
        const reservePromoted = await personas.promoteReserveSpecialistOnWorkAccepted(a, {
          teamId,
          memberId,
          projectId: options.project_id,
          attemptId: options.attempt_id,
        });
        if (reservePromoted) {
          await runtime.db.transaction(c =>
            appendEvent(c, a, options.project_id, 'member_promoted_to_core', {
              member_id: memberId,
              work_item_id: options.workitem_id,
              attempt_id: options.attempt_id,
              reason: 'reserve_specialist_work_accepted',
            }),
          );
        }
        const milestone = await personas.maybeAwardCleanProjectTierPromotion(a, {
          teamId,
          memberId,
          projectId: options.project_id,
        });
        if (milestone.promoted) {
          await runtime.db.transaction(c =>
            appendEvent(c, a, options.project_id, 'member_rank_milestone_promoted', {
              member_id: memberId,
              work_item_id: options.workitem_id,
              attempt_id: options.attempt_id,
              clean_project_count: milestone.clean_projects,
              previous_rank_level: milestone.rank_before,
              new_rank_level: milestone.rank_after,
              tiers_awarded: milestone.tiers_delta,
            }),
          );
        }
      }
    } catch {
      // Never fail an accepted review due to auxiliary persona progression hooks.
    }
  }
  return {
    workitem_id: options.workitem_id,
    attempt_id: options.attempt_id,
    decision: review.decision,
    reason: review.reason,
    required_changes: review.required_changes ?? [],
    workitem_state: state,
    work_revision: workRevision,
    command_id: commandId,
    idempotent_replay: false,
    ...(committedAssets.length ? { committed_assets: committedAssets } : {}),
  };
}

export interface AcceptanceRepair {
  project_id: string;
  workitem_id: string;
  attempt_id: string;
  work_revision: number;
  command_id: string;
}

const acceptJournalQuery = `SELECT DISTINCT ON (e.project_id, e.data->>'work_item_id') e.project_id, e.data, p.revision AS projection_revision, p.data->'workitems' AS items
 FROM project_events e JOIN project_projections p ON p.tenant_id=e.tenant_id AND p.id=e.project_id
 WHERE e.tenant_id=$1 AND e.kind='leader_review' AND e.data->>'decision'='accept'
 ORDER BY e.project_id, e.data->>'work_item_id', e.seq DESC`;

const attemptEvidenceQuery = `SELECT a.recovery_cursor->'evidence' AS evidence FROM attempts a
 JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
 WHERE a.tenant_id=$1 AND a.id=$2 AND b.project_id=$3 AND b.workitem_id=$4 AND a.phase='succeeded'`;

export async function reapplyLostAcceptances(runtime: ReviewRuntime, actorFor: (tenant: string) => Actor, options: { owner: string; tenant?: string }): Promise<AcceptanceRepair[]> {
  const rows =
    options.tenant === undefined
      ? (await runtime.db.query('SELECT DISTINCT tenant_id FROM project_projections ORDER BY tenant_id')).rows.map(row => String(row.tenant_id))
      : [options.tenant];
  const repairs: AcceptanceRepair[] = [];
  for (const tenant of rows) {
    const a: Audit = { tenant, actor: 'leader-lane', correlation: id() };
    for (const row of (await runtime.db.query(acceptJournalQuery, [tenant])).rows) {
      const projectId = String(row.project_id);
      const data = row.data as { attempt_id?: unknown; work_item_id?: unknown; work_revision?: unknown; evidence?: unknown };
      const attemptId = String(data.attempt_id ?? '');
      const workitemId = String(data.work_item_id ?? '');
      const workRevision = Number(data.work_revision ?? 0);
      const evidence = Array.isArray(data.evidence) ? data.evidence.filter((item): item is string => typeof item === 'string') : [];
      if (!attemptId || !workitemId || !evidence.length) continue;
      const item = (Array.isArray(row.items) ? row.items : []).find(
        (entry): entry is { id?: unknown; revision?: unknown; state?: unknown; accepted?: unknown } => (entry as { id?: unknown })?.id === workitemId,
      );
      if (!item || item.accepted === true || item.state === 'cancelled') continue;
      if (Number(item.revision ?? 0) > workRevision) continue;
      const owned = (await runtime.db.query(attemptEvidenceQuery, [tenant, attemptId, projectId, workitemId])).rows[0];
      const held = Array.isArray(owned?.evidence) ? (owned!.evidence as unknown[]).map(String) : [];
      if (!evidence.every(ref => held.includes(ref))) continue;
      const command = await runtime.submit(
        actorFor(tenant),
        projectId,
        { kind: 'RecordResult', payload: { attempt_id: attemptId, workitem_id: workitemId, evidence, leader_accepted: true } },
        `review:${attemptId}:accept:repair:${Number(row.projection_revision ?? 0)}`,
      );
      const status = await awaitCommandSettled(runtime, tenant, String(command.id), options.owner);
      requireRule(status === 'confirmed', 'leader_review_repair_failed');
      await runtime.db.transaction(async c => {
        await appendEvent(c, a, projectId, 'leader_review_reapplied', {
          work_item_id: workitemId,
          attempt_id: attemptId,
          work_revision: workRevision,
          command_id: String(command.id),
        });
      });
      repairs.push({ project_id: projectId, workitem_id: workitemId, attempt_id: attemptId, work_revision: workRevision, command_id: String(command.id) });
    }
  }
  return repairs;
}
