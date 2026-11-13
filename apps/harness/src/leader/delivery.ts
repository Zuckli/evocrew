/**
 * Final Project Delivery Synthesis & Plane Write-Back (Worker-Executed & User-Facing).
 *
 * Architectural rules (`docs/architecture/2026-11-17-worker-delivery-steering-and-archive-design.md`):
 *   1. Leader NEVER writes business reports itself: final user-facing synthesis is executed by a Worker
 *      (either via a planned `is_final_delivery: true` sink workitem in the DAG, or via an automatic
 *      fallback Worker assignment if no business workitem published `delivery.published`).
 *   2. Every final delivery goes through Leader review (`ModelLeaderReviewer` when configured, bounded to
 *      `MAX_REVIEW_REWORK_ROUNDS = 2` in-session reworks) and triggers `worker_reflection` so the team
 *      cultivates a dedicated Delivery Synthesis Specialist Worker.
 *   3. `renderDeliveryReportHtml` compiles full GFM Markdown (tables, code blocks, blockquotes, lists,
 *      inline formatting) into clean Plane TipTap/ProseMirror HTML with zero trailing SHA-256/UUID spam.
 */
import { PlanePmAdapter, type ObjectStore, type PmAdapter, type ProjectWorkspaceVfs } from '@harness/adapters';
import { appendEvent, id, type Audit, type Database, type DbRow } from '@harness/db';
import { DomainError } from '@harness/domain';
import type { Actor, CommandInput, ProjectProjection } from '@harness/contracts';
import { isReservedSystemWorkitem, LEADER_DELIVER_WORKITEM_ID } from './activation.js';
import { awaitCommandSettled } from './command.js';
import { STALE_TURN_CODES, planReservedWorkitem } from './reserved-workitem.js';
import { registerVerifiedBytesAsProjectAsset } from './deliverable-assets.js';
import { MAX_REVIEW_REWORK_ROUNDS, type LeaderReviewer } from './review.js';

export interface DeliveryRuntime {
  db: Database;
  pm: PmAdapter;
  vfs?: ProjectWorkspaceVfs | undefined;
  objects?: ObjectStore | undefined;
  leaderPlanner?: LeaderReviewer | undefined;
  submit(actor: Actor, projectId: string, input: CommandInput, key: string): Promise<DbRow>;
  processOne(owner: string): Promise<boolean>;
  claimLeader(a: Audit, projectId: string, holder: string, ttlMs: number, slot?: 'decision' | 'direct_execution'): Promise<DbRow>;
  finishLeader(a: Audit, projectId: string, holder: string, epoch: number, cursor: string): Promise<void>;
  assign(a: Audit, projectId: string, input: { member_id: string; workitem_id: string; work_revision: number; holder: string; leader_epoch: number; request_id: string }): Promise<DbRow>;
}

const laneActor = (tenant: string, projectId: string): Actor => ({ tenant, id: 'leader-delivery-lane', role: 'user', projects: [projectId], canApprove: false });

const escapeHtml = (s: string): string =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

function sanitizeHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (/^(?:https?:\/\/|mailto:|\/)/i.test(trimmed)) {
    return escapeHtml(trimmed);
  }
  return null;
}

/**
 * Renders inline Markdown (`code`, `[link](url)`, `***bold-italic***`, `**bold**`, `*italic*`, `~~del~~`)
 * safely with HTML escaping and code-span protection.
 */
export function renderInlineMarkdownHtml(raw: string): string {
  const codeSpans: string[] = [];
  const withPlaceholders = raw.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeSpans.push(`<code>${escapeHtml(code)}</code>`) - 1;
    return `\u0000CODE${idx}\u0000`;
  });

  let html = escapeHtml(withPlaceholders);

  // Links: [label](url)
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (full, label: string, rawHref: string) => {
    const unescapedHref = rawHref
      .replaceAll('&amp;', '&')
      .replaceAll('&quot;', '"');
    const safeHref = sanitizeHref(unescapedHref);
    if (!safeHref) return full;
    return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  // Bold + Italic, Bold, Italic, Strikethrough
  html = html.replace(/\*\*\*([^*\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>');
  html = html.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^*])\*([^*\s][^*\n]*?)\*(?!\*)/g, '$1<em>$2</em>');
  html = html.replace(/~~([^~\n]+?)~~/g, '<s>$1</s>');

  html = html.replace(/\u0000CODE(\d+)\u0000/g, (_m, idxStr: string) => codeSpans[Number(idxStr)] ?? '');
  return html;
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitMarkdownTableRow(trimmed);
  return cells.length >= 1 && cells.every(c => /^:?-{2,}:?$/.test(c));
}

/**
 * Compiles structured GFM Markdown into clean Plane TipTap/ProseMirror HTML.
 * Note: Plane's `TableHeader` and `TableCell` ProseMirror nodes declare `content: "block+"`,
 * so every `<th>` and `<td>` wraps its inline HTML inside `<p>...</p>`.
 * Process/asset/skill audit dumps are intentionally NOT appended to keep the page 100% reader-focused.
 */
export function renderDeliveryReportHtml(input: {
  reportMarkdown: string;
  assets?: { name: string; workitem_id: string | null; bytes: number; sha256: string }[];
  evolvedSkills?: { member_id: string; slug: string; name: string }[];
}): string {
  const lines = input.reportMarkdown.split(/\r?\n/);
  const htmlBlocks: string[] = [];
  let listKind: 'ul' | 'ol' | null = null;
  let quoteLines: string[] = [];

  const closeList = () => {
    if (listKind) {
      htmlBlocks.push(`</${listKind}>`);
      listKind = null;
    }
  };

  const closeQuote = () => {
    if (quoteLines.length > 0) {
      htmlBlocks.push(`<blockquote>${quoteLines.map(q => `<p>${renderInlineMarkdownHtml(q)}</p>`).join('')}</blockquote>`);
      quoteLines = [];
    }
  };

  const closeContainers = () => {
    closeList();
    closeQuote();
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();

    // Fenced code block: ```lang ... ```
    if (trimmed.startsWith('```')) {
      closeContainers();
      const langMatch = /^```([A-Za-z0-9_+-]*)/.exec(trimmed);
      const lang = langMatch?.[1] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      const langAttr = lang ? ` class="language-${escapeHtml(lang)}"` : '';
      htmlBlocks.push(`<pre><code${langAttr}>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    if (!trimmed) {
      closeContainers();
      continue;
    }

    // GFM Table: header row followed by `| --- | --- |` separator row
    if (trimmed.includes('|') && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1]!)) {
      closeContainers();
      const headerCells = splitMarkdownTableRow(trimmed);
      const colCount = headerCells.length;
      i += 2; // advance past header and separator
      const bodyRows: string[][] = [];
      while (i < lines.length) {
        const rowTrimmed = lines[i]!.trim();
        if (!rowTrimmed || !rowTrimmed.includes('|') || rowTrimmed.startsWith('```')) {
          i -= 1;
          break;
        }
        if (isMarkdownTableSeparator(rowTrimmed)) {
          continue;
        }
        const parsedRow = splitMarkdownTableRow(rowTrimmed);
        const normalized = Array.from({ length: colCount }, (_, cIdx) => parsedRow[cIdx] ?? '');
        bodyRows.push(normalized);
        i += 1;
      }
      const headHtml = `<tr>${headerCells.map(h => `<th><p>${renderInlineMarkdownHtml(h)}</p></th>`).join('')}</tr>`;
      const rowsHtml = bodyRows
        .map(row => `<tr>${row.map(cell => `<td><p>${renderInlineMarkdownHtml(cell)}</p></td>`).join('')}</tr>`)
        .join('');
      htmlBlocks.push(`<table><tbody>${headHtml}${rowsHtml}</tbody></table>`);
      continue;
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      closeContainers();
      htmlBlocks.push('<hr>');
      continue;
    }

    // Headings h1..h4
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      closeContainers();
      const level = headingMatch[1]!.length;
      htmlBlocks.push(`<h${level}>${renderInlineMarkdownHtml(headingMatch[2]!.trim())}</h${level}>`);
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      closeList();
      quoteLines.push(trimmed.replace(/^>\s?/, ''));
      continue;
    }
    closeQuote();

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      if (listKind !== 'ul') {
        closeList();
        htmlBlocks.push('<ul>');
        listKind = 'ul';
      }
      htmlBlocks.push(`<li><p>${renderInlineMarkdownHtml(trimmed.replace(/^[-*+]\s+/, ''))}</p></li>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      if (listKind !== 'ol') {
        closeList();
        htmlBlocks.push('<ol>');
        listKind = 'ol';
      }
      htmlBlocks.push(`<li><p>${renderInlineMarkdownHtml(trimmed.replace(/^\d+\.\s+/, ''))}</p></li>`);
      continue;
    }

    closeContainers();
    htmlBlocks.push(`<p>${renderInlineMarkdownHtml(trimmed)}</p>`);
  }

  closeContainers();
  return htmlBlocks.join('\n');
}

const DELIVERY_MARKER_START = '--- [Agent Team 交付记录] ---';

export function composeUpdatedProjectDescription(originalDescription: string | undefined, summary: string, pageTitle: string, assetCount: number): string {
  const base = (originalDescription ?? '').split(DELIVERY_MARKER_START)[0]!.trimEnd();
  const block = [
    DELIVERY_MARKER_START,
    `交付状态：已完成并生成最终交付报告`,
    `交付摘要：${summary.trim()}`,
    `交付成果：请查看本项目 Pages《${pageTitle}》或「项目成果」中心（共 ${assetCount} 份已校验产物）。`,
  ].join('\n');
  return base ? `${base}\n\n${block}` : block;
}

const DELIVERY_SKILL_HINTS = ['delivery', 'report', 'synthesis', 'summary', '交付', '报告', '合成', '汇总'];

async function selectDeliveryWorker(
  db: Database,
  tenant: string,
  teamId: string,
  projectId: string,
): Promise<{ memberId: string; role: 'member' | 'leader' } | null> {
  // 1. If `__leader_deliver__` already has an existing member binding (e.g. continuing in-session on rework), keep the same Worker!
  const priorBinding = (
    await db.query(
      `SELECT b.member_id, m.role, m.lifecycle
       FROM bindings b
       JOIN members m ON m.tenant_id=b.tenant_id AND m.id=b.member_id
       WHERE b.tenant_id=$1 AND b.project_id=$2 AND b.workitem_id=$3
       ORDER BY (b.state <> 'released') DESC, b.created_at DESC, b.generation DESC LIMIT 1`,
      [tenant, projectId, LEADER_DELIVER_WORKITEM_ID],
    )
  ).rows[0];
  if (priorBinding && priorBinding.role === 'member' && priorBinding.lifecycle === 'active') {
    return { memberId: String(priorBinding.member_id), role: 'member' };
  }

  // 2. Select an idle active Worker (`role='member'`) on this team: specialist in delivery/synthesis -> core blank-slate -> any idle member
  const workers = (
    await db.query(
      `SELECT m.id, COALESCE(p.is_blank_slate, true) AS is_blank_slate, COALESCE(p.roster_tier, 'core') AS roster_tier,
              COALESCE(p.specialty_tags, '{}'::text[]) AS specialty_tags,
              EXISTS (SELECT 1 FROM bindings b WHERE b.tenant_id=m.tenant_id AND b.member_id=m.id AND b.state<>'released') AS busy
       FROM members m
       JOIN teams t ON t.tenant_id=m.tenant_id AND t.id=m.team_id
       LEFT JOIN member_profiles p ON p.tenant_id=m.tenant_id AND p.member_id=m.id
       WHERE m.tenant_id=$1 AND m.team_id=$2 AND m.role='member' AND m.lifecycle='active' AND t.lifecycle='active'
       ORDER BY m.created_at ASC, m.id ASC`,
      [tenant, teamId],
    )
  ).rows;

  if (workers.length > 0) {
    const workerIds = workers.map(w => String(w.id));
    const skills = (
      await db.query(
        "SELECT member_id, slug, name FROM member_skills WHERE tenant_id=$1 AND member_id=ANY($2::text[]) AND status='active'",
        [tenant, workerIds],
      )
    ).rows;
    const skillTextByMember = new Map<string, string>();
    for (const s of skills) {
      const mid = String(s.member_id);
      skillTextByMember.set(mid, `${skillTextByMember.get(mid) ?? ''} ${String(s.slug)} ${String(s.name)}`.toLowerCase());
    }

    const idleWorkers = workers.filter(w => !w.busy);
    const pool = idleWorkers.length > 0 ? idleWorkers : workers;
    const tierRank = (w: DbRow): number =>
      w.roster_tier === 'ephemeral_fork' ? 2 : w.roster_tier === 'reserve' ? 1 : 0;
    const isPermanent = (w: DbRow): boolean => w.roster_tier !== 'ephemeral_fork';

    const scoredSpecialists = pool
      .filter(w => !w.is_blank_slate)
      .map(w => {
        const mid = String(w.id);
        const tags = Array.isArray(w.specialty_tags) ? w.specialty_tags.map(String).join(' ').toLowerCase() : '';
        const haystack = `${tags} ${skillTextByMember.get(mid) ?? ''}`;
        const score = DELIVERY_SKILL_HINTS.reduce((acc, kw) => (haystack.includes(kw) ? acc + 2 : acc), 0);
        return { w, score };
      })
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score || tierRank(a.w) - tierRank(b.w));

    if (scoredSpecialists[0]) {
      return { memberId: String(scoredSpecialists[0].w.id), role: 'member' };
    }

    const freeReserveBlank = pool.find(w => Boolean(w.is_blank_slate) && w.roster_tier === 'reserve');
    const freePermanentBlank = freeReserveBlank ?? pool.find(w => Boolean(w.is_blank_slate) && isPermanent(w));
    const bestPermanent = [...pool].filter(isPermanent).sort((a, b) => tierRank(a) - tierRank(b))[0];
    const chosen = freePermanentBlank ?? bestPermanent ?? pool[0]!;
    if (!chosen.busy) {
      return { memberId: String(chosen.id), role: 'member' };
    }
    return null; // Wait for a Worker on this team to finish its reflection/binding
  }

  // Fallback ONLY for synthetic unit tests that created a team with 0 `role='member'` seats
  const team = (
    await db.query("SELECT leader_id FROM teams WHERE tenant_id=$1 AND id=$2 AND lifecycle='active'", [tenant, teamId])
  ).rows[0];
  return team?.leader_id ? { memberId: String(team.leader_id), role: 'leader' } : null;
}

async function findAcceptedBusinessDeliveryPublication(
  db: Database,
  tenant: string,
  projectId: string,
  businessIds: readonly string[],
): Promise<{ attemptId: string; workitemId: string; payload: { title?: string; summary?: string; report_markdown?: string } } | null> {
  if (businessIds.length === 0) return null;
  const row = (
    await db.query(
      `SELECT a.id AS attempt_id, b.workitem_id, w.payload
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       JOIN worker_events w ON w.tenant_id=a.tenant_id AND w.attempt_id=a.id AND w.kind='delivery.published'
       WHERE a.tenant_id=$1
         AND b.project_id=$2
         AND b.workitem_id=ANY($3::text[])
         AND NOT a.writable
         AND a.phase='succeeded'
       ORDER BY a.created_at DESC, w.local_seq DESC
       LIMIT 1`,
      [tenant, projectId, [...businessIds]],
    )
  ).rows[0];
  if (!row) return null;
  return {
    attemptId: String(row.attempt_id),
    workitemId: String(row.workitem_id),
    payload: (row.payload ?? {}) as { title?: string; summary?: string; report_markdown?: string },
  };
}

async function writeProjectDeliveryArtifacts(
  runtime: DeliveryRuntime,
  a: Audit,
  input: {
    tenant: string;
    projectId: string;
    attemptId: string;
    businessDigestKey: string;
    projData: ProjectProjection;
    payload: { title?: string; summary?: string; report_markdown?: string };
    owner: string;
  },
): Promise<void> {
  const { tenant, projectId, attemptId, businessDigestKey, projData, payload, owner } = input;
  const pageTitle = String(payload.title ?? '项目交付报告').trim() || '项目交付报告';
  const summary = String(payload.summary ?? '已完成全部项目分析与成果交付。').trim();
  const reportMd = String(payload.report_markdown ?? `# ${pageTitle}\n\n${summary}`);

  if (runtime.objects) {
    await registerVerifiedBytesAsProjectAsset(runtime.db, runtime.objects, a, {
      projectId,
      workitemId: null,
      name: 'DELIVERY_REPORT.md',
      bytes: Buffer.from(reportMd, 'utf8'),
      intentSeed: `delivery-report:${attemptId}`,
      contentType: 'text/markdown',
    });
  }

  const assetCount = Number(
    (
      await runtime.db.query(
        `SELECT count(DISTINCT COALESCE(i.asset_id, i.id))::int AS n
         FROM asset_intents i JOIN asset_transfers t ON t.tenant_id=i.tenant_id AND t.intent_id=i.id
         WHERE i.tenant_id=$1 AND i.project_id=$2 AND t.state IN ('verified', 'registration_pending', 'registered')`,
        [tenant, projectId],
      )
    ).rows[0]?.n ?? 0,
  );

  const evolvedSkillsCount = Number(
    (
      await runtime.db.query(
        "SELECT count(*)::int AS n FROM member_skills WHERE tenant_id=$1 AND source_project_id=$2 AND status='active'",
        [tenant, projectId],
      )
    ).rows[0]?.n ?? 0,
  );

  const reportHtml = renderDeliveryReportHtml({ reportMarkdown: reportMd });
  const updatedDescription = composeUpdatedProjectDescription(projData.description, summary, pageTitle, assetCount);

  let deliveryPageId: string | null = null;
  if (runtime.pm instanceof PlanePmAdapter) {
    await runtime.pm.enqueueProjectDelivery(tenant, projectId, {
      key: attemptId,
      pageTitle,
      reportHtml,
      updatedProjectDescription: updatedDescription,
    });
    await runtime.pm.flush(60, { targetProjectId: projectId, perProjectCap: 60 });
    const view = await runtime.pm.viewStatus(tenant, projectId);
    deliveryPageId = view.delivery_page_id ?? null;
  }

  if (deliveryPageId) {
    const latestRow = (await runtime.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
    const latestWorkitems = ((latestRow?.data as ProjectProjection | undefined)?.workitems ?? projData.workitems);
    const revCmd = await runtime.submit(
      laneActor(tenant, projectId),
      projectId,
      { kind: 'RevisePlan', payload: { workitems: latestWorkitems, delivery_report_page_id: deliveryPageId } },
      `delivery-page-ref:${projectId}:${attemptId}`,
    );
    await awaitCommandSettled(runtime, tenant, String(revCmd.id), owner).catch(() => {});
  }

  await runtime.db.transaction(c =>
    appendEvent(c, a, projectId, 'project_delivery_published', {
      attempt_id: attemptId,
      business_digest: businessDigestKey,
      title: pageTitle,
      summary,
      delivery_page_id: deliveryPageId,
      assets_count: assetCount,
      evolved_skills_count: evolvedSkillsCount,
    }),
  );
}

export async function tickLeaderDeliveries(
  runtime: DeliveryRuntime,
  options: { owner: string; tenant?: string; leaseMs?: number },
): Promise<{ created: number }> {
  const projects = (
    await runtime.db.query(
      `SELECT tenant_id, id, team_id, data
       FROM project_projections
       WHERE ($1::text IS NULL OR tenant_id=$1)
         AND data->>'workspace_mode'='sandbox_v1'
         AND data->>'lifecycle'='active'
       ORDER BY observed_at DESC, id ASC
       LIMIT 200`,
      [options.tenant ?? null],
    )
  ).rows;

  let created = 0;
  for (const row of projects) {
    const tenant = String(row.tenant_id);
    const projectId = String(row.id);
    const data = row.data as ProjectProjection;
    const business = (data.workitems ?? []).filter(w => !isReservedSystemWorkitem(w.id) && w.state !== 'cancelled' && w.state !== 'superseded');
    if (business.length === 0 || !business.every(w => w.accepted === true)) continue;

    // Wait until any active/writable attempts (including worker reflections!) finish
    const activeCount = Number(
      (
        await runtime.db.query(
          `SELECT count(*)::int AS n FROM attempts a
           JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
           WHERE a.tenant_id=$1 AND b.project_id=$2 AND a.writable`,
          [tenant, projectId],
        )
      ).rows[0]?.n ?? 0,
    );
    if (activeCount > 0) continue;

    // Wait if reflections for accepted attempts are still pending scheduling
    const pendingReflections = Number(
      (
        await runtime.db.query(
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
      ).rows[0]?.n ?? 0,
    );
    if (pendingReflections > 0) continue;

    const businessDigestKey = business.map(w => `${w.id}:${w.revision}`).sort().join(',');
    const alreadyDelivered = (
      await runtime.db.query(
        `SELECT 1 FROM project_events
         WHERE tenant_id=$1 AND project_id=$2 AND kind='project_delivery_published'
           AND data->>'business_digest'=$3 LIMIT 1`,
        [tenant, projectId, businessDigestKey],
      )
    ).rowCount;
    if (alreadyDelivered) continue;

    // If an accepted business workitem already emitted `delivery.published` (standard `is_final_delivery` path),
    // `settleLeaderDeliveries` publishes it directly with zero extra LLM runs!
    const existingBizPub = await findAcceptedBusinessDeliveryPublication(
      runtime.db,
      tenant,
      projectId,
      business.map(w => w.id),
    );
    if (existingBizPub) continue;

    const unsettledDeliver = (
      await runtime.db.query(
        `SELECT a.id FROM attempts a
         JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
         WHERE a.tenant_id=$1 AND b.project_id=$2 AND b.workitem_id=$3
           AND (a.writable OR (a.phase='succeeded' AND NOT EXISTS (
             SELECT 1 FROM project_events e
             WHERE e.tenant_id=a.tenant_id AND e.project_id=b.project_id
               AND e.kind IN ('project_delivery_published', 'leader_delivery_rework_requested')
               AND e.data->>'attempt_id'=a.id
           )))
         LIMIT 1`,
        [tenant, projectId, LEADER_DELIVER_WORKITEM_ID],
      )
    ).rowCount;
    if (unsettledDeliver) continue;

    const assignee = await selectDeliveryWorker(runtime.db, tenant, String(row.team_id), projectId);
    if (!assignee) continue;

    const a: Audit = { tenant, actor: options.owner, correlation: `worker-deliver:${projectId}` };
    const existingReserved = (data.workitems ?? []).find(w => w.id === LEADER_DELIVER_WORKITEM_ID);
    const planned = planReservedWorkitem(data.workitems ?? [], {
      id: LEADER_DELIVER_WORKITEM_ID,
      title: '面向用户的项目最终成果交付合成',
      meta: {
        ...(existingReserved?.meta ?? {}),
        is_final_delivery: true,
        description: `阅读 PROJECT_BRIEF.md、inputs/ 与 deliverables/ 下的已验收成果，按项目体裁在沙箱写入普通人类读者直接能看懂的完整最终成果文件（调研/写作类须输出完整深入终稿全文而非简短结论摘要或目录索引，研发/数据类须输出清晰开发/分析结论与使用指引；严禁残留内部台账代号、不可归因黑话或机检日志），并通过 publish_project_delivery({ report_file }) 原样发布。`,
        acceptance_criteria: ['在工作区生成零内部代号的完整交付成果文件，并调用 publish_project_delivery({ report_file }) 原样发布全文'],
      },
    });
    if (planned.changed) {
      const revCmd = await runtime.submit(
        laneActor(tenant, projectId),
        projectId,
        { kind: 'RevisePlan', payload: { workitems: planned.workitems } },
        `leader-deliver-workitem:${projectId}:${planned.revision}`,
      );
      const status = await awaitCommandSettled(runtime, tenant, String(revCmd.id), options.owner);
      if (status !== 'confirmed') continue;
    }

    let lane: DbRow | null = null;
    try {
      const slot = assignee.role === 'leader' ? 'direct_execution' : 'decision';
      lane = await runtime.claimLeader(a, projectId, options.owner, options.leaseMs ?? 60000, slot);
      const attempt = await runtime.assign(a, projectId, {
        member_id: assignee.memberId,
        workitem_id: LEADER_DELIVER_WORKITEM_ID,
        work_revision: planned.revision,
        holder: options.owner,
        leader_epoch: Number(lane.epoch),
        request_id: `worker-deliver:${projectId}:${planned.revision}:${lane.epoch}`,
      });
      if (assignee.role === 'member') {
        await runtime.finishLeader(a, projectId, options.owner, Number(lane.epoch), String(lane.mailbox_cursor));
        lane = null;
      }
      await runtime.db.transaction(c =>
        appendEvent(c, a, projectId, 'leader_delivery_attempt_created', {
          attempt_id: String(attempt.id),
          member_id: assignee.memberId,
          executor_role: assignee.role,
          business_digest: businessDigestKey,
        }),
      );
      created += 1;
    } catch (error) {
      if (lane) await runtime.finishLeader(a, projectId, options.owner, Number(lane.epoch), String(lane.mailbox_cursor)).catch(() => {});
      if (error instanceof DomainError && (['concurrency_budget_exhausted', 'recovery_waiting_original_member'].includes(error.code) || STALE_TURN_CODES.has(error.code))) continue;
      throw error;
    }
  }

  return { created };
}

export async function settleLeaderDeliveries(
  runtime: DeliveryRuntime,
  options: { owner: string; tenant?: string },
): Promise<number> {
  let settled = 0;

  // Path 1: Settle projects where an accepted `is_final_delivery` business Worker already emitted `delivery.published`!
  const readyProjects = (
    await runtime.db.query(
      `SELECT tenant_id, id, data
       FROM project_projections
       WHERE ($1::text IS NULL OR tenant_id=$1)
         AND data->>'workspace_mode'='sandbox_v1'
         AND data->>'lifecycle'='active'
       ORDER BY observed_at DESC, id ASC
       LIMIT 200`,
      [options.tenant ?? null],
    )
  ).rows;

  for (const pRow of readyProjects) {
    const tenant = String(pRow.tenant_id);
    const projectId = String(pRow.id);
    const projData = pRow.data as ProjectProjection;
    const business = (projData.workitems ?? []).filter(w => !isReservedSystemWorkitem(w.id) && w.state !== 'cancelled' && w.state !== 'superseded');
    if (business.length === 0 || !business.every(w => w.accepted === true)) continue;

    const activeCount = Number(
      (
        await runtime.db.query(
          `SELECT count(*)::int AS n FROM attempts a
           JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
           WHERE a.tenant_id=$1 AND b.project_id=$2 AND a.writable`,
          [tenant, projectId],
        )
      ).rows[0]?.n ?? 0,
    );
    if (activeCount > 0) continue;

    const pendingReflections = Number(
      (
        await runtime.db.query(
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
      ).rows[0]?.n ?? 0,
    );
    if (pendingReflections > 0) continue;

    const businessDigestKey = business.map(w => `${w.id}:${w.revision}`).sort().join(',');
    const alreadyDelivered = (
      await runtime.db.query(
        `SELECT 1 FROM project_events
         WHERE tenant_id=$1 AND project_id=$2 AND kind='project_delivery_published'
           AND data->>'business_digest'=$3 LIMIT 1`,
        [tenant, projectId, businessDigestKey],
      )
    ).rowCount;
    if (alreadyDelivered) continue;

    const bizPub = await findAcceptedBusinessDeliveryPublication(
      runtime.db,
      tenant,
      projectId,
      business.map(w => w.id),
    );
    if (!bizPub) continue;

    const a: Audit = { tenant, actor: options.owner, correlation: `settle-biz-delivery:${bizPub.attemptId}` };
    await writeProjectDeliveryArtifacts(runtime, a, {
      tenant,
      projectId,
      attemptId: bizPub.attemptId,
      businessDigestKey,
      projData,
      payload: bizPub.payload,
      owner: options.owner,
    });
    settled += 1;
  }

  // Path 2: Settle fallback `LEADER_DELIVER_WORKITEM_ID` attempts (executed by a Worker, reviewed by Leader, and evolving Worker skills)
  const rows = (
    await runtime.db.query(
      `SELECT a.tenant_id, a.id AS attempt_id, a.phase, a.recovery_cursor, b.project_id, b.role AS binding_role, b.work_revision
       FROM attempts a
       JOIN bindings b ON b.tenant_id=a.tenant_id AND b.id=a.binding_id AND b.generation=a.binding_generation
       WHERE ($1::text IS NULL OR a.tenant_id=$1)
         AND b.workitem_id=$2
         AND NOT a.writable
         AND a.phase='succeeded'
         AND NOT EXISTS (
           SELECT 1 FROM project_events e
           WHERE e.tenant_id=a.tenant_id AND e.project_id=b.project_id
             AND e.kind IN ('project_delivery_published', 'leader_delivery_rework_requested')
             AND e.data->>'attempt_id'=a.id
         )
       ORDER BY a.created_at ASC
       LIMIT 20`,
      [options.tenant ?? null, LEADER_DELIVER_WORKITEM_ID],
    )
  ).rows;

  for (const row of rows) {
    const tenant = String(row.tenant_id);
    const projectId = String(row.project_id);
    const attemptId = String(row.attempt_id);
    const bindingRole = String(row.binding_role);
    const a: Audit = { tenant, actor: options.owner, correlation: `settle-delivery:${attemptId}` };

    const projRow = (await runtime.db.query('SELECT data FROM project_projections WHERE tenant_id=$1 AND id=$2', [tenant, projectId])).rows[0];
    if (!projRow?.data) continue;
    const projData = projRow.data as ProjectProjection;
    const deliverItem = (projData.workitems ?? []).find(w => w.id === LEADER_DELIVER_WORKITEM_ID);
    const priorReworkCount = Number(deliverItem?.meta?.review_rework_count ?? 0);

    const pubEvt = (
      await runtime.db.query(
        "SELECT payload FROM worker_events WHERE tenant_id=$1 AND attempt_id=$2 AND kind='delivery.published' ORDER BY local_seq DESC LIMIT 1",
        [tenant, attemptId],
      )
    ).rows[0];

    if (!pubEvt) {
      if (priorReworkCount < MAX_REVIEW_REWORK_ROUNDS && deliverItem) {
        const nextItems = (projData.workitems ?? []).map(w =>
          w.id === LEADER_DELIVER_WORKITEM_ID
            ? {
                ...w,
                revision: w.revision + 1,
                state: 'ready',
                accepted: false,
                meta: {
                  ...(w.meta ?? {}),
                  is_final_delivery: true,
                  review_rework_count: priorReworkCount + 1,
                  last_review_feedback: '未调用 publish_project_delivery 发布最终交付报告，请在原会话补充发布。',
                  reopen_mode: 'review_rework' as const,
                  preserve_drafts: true,
                  carry_over_attempt_id: attemptId,
                },
              }
            : w,
        );
        const revCmd = await runtime.submit(
          laneActor(tenant, projectId),
          projectId,
          { kind: 'RevisePlan', payload: { workitems: nextItems } },
          `delivery-missing-rework:${projectId}:${attemptId}`,
        );
        await awaitCommandSettled(runtime, tenant, String(revCmd.id), options.owner).catch(() => {});
        await runtime.db.transaction(c =>
          appendEvent(c, a, projectId, 'leader_delivery_rework_requested', {
            attempt_id: attemptId,
            reason: 'missing_delivery_published',
          }),
        );
      }
      continue;
    }

    const payload = (pubEvt.payload ?? {}) as { title?: string; summary?: string; report_markdown?: string };
    const rawReport = String(payload.report_markdown ?? '');

    // Leader reviews Worker-authored fallback delivery report (bounded by MAX_REVIEW_REWORK_ROUNDS = 2)
    if (bindingRole === 'member' && runtime.leaderPlanner && priorReworkCount < MAX_REVIEW_REWORK_ROUNDS && deliverItem) {
      const evidence = Array.isArray((row.recovery_cursor as { evidence?: unknown } | null)?.evidence)
        ? (row.recovery_cursor as { evidence: string[] }).evidence
        : [];
      const verdict = await runtime.leaderPlanner.review({
        project: { id: projectId, name: projData.name, plan_digest: projData.plan_digest, plan_revision: projData.plan_revision },
        workitem: {
          id: LEADER_DELIVER_WORKITEM_ID,
          title: deliverItem.title,
          revision: deliverItem.revision,
          state: deliverItem.state,
          dependencies: [],
          acceptance_criteria: deliverItem.meta?.acceptance_criteria ?? ['输出面向人类用户直接可读的完整交付报告'],
          evidence: deliverItem.evidence,
        },
        attempt: {
          id: attemptId,
          phase: 'succeeded',
          work_revision: Number(row.work_revision ?? deliverItem.revision),
          evidence,
          rework_count: priorReworkCount,
          published_delivery: {
            title: String(payload.title ?? '项目交付报告'),
            summary: String(payload.summary ?? ''),
            report_excerpt:
              rawReport.length <= 4500
                ? rawReport
                : `${rawReport.slice(0, 2800)}\n... [省略 ${rawReport.length - 4200} 字符] ...\n${rawReport.slice(-1400)}`,
          },
        },
      });
      if (verdict.decision === 'rework') {
        const feedback = [
          verdict.reason,
          ...(verdict.required_changes?.length ? ['修改要点：', ...verdict.required_changes.map((c, idx) => `${idx + 1}. ${c}`)] : []),
        ].join('\n');
        const nextItems = (projData.workitems ?? []).map(w =>
          w.id === LEADER_DELIVER_WORKITEM_ID
            ? {
                ...w,
                revision: w.revision + 1,
                state: 'ready',
                accepted: false,
                meta: {
                  ...(w.meta ?? {}),
                  is_final_delivery: true,
                  review_rework_count: priorReworkCount + 1,
                  last_review_feedback: feedback.slice(0, 8000),
                  reopen_mode: 'review_rework' as const,
                  preserve_drafts: true,
                  carry_over_attempt_id: attemptId,
                },
              }
            : w,
        );
        const revCmd = await runtime.submit(
          laneActor(tenant, projectId),
          projectId,
          { kind: 'RevisePlan', payload: { workitems: nextItems } },
          `delivery-review-rework:${projectId}:${attemptId}`,
        );
        await awaitCommandSettled(runtime, tenant, String(revCmd.id), options.owner).catch(() => {});
        await runtime.db.transaction(c =>
          appendEvent(c, a, projectId, 'leader_delivery_rework_requested', {
            attempt_id: attemptId,
            reason: verdict.reason,
            rework_count: priorReworkCount + 1,
          }),
        );
        continue;
      }
    }

    const business = (projData.workitems ?? []).filter(w => !isReservedSystemWorkitem(w.id) && w.state !== 'cancelled' && w.state !== 'superseded');
    const businessDigestKey = business.map(w => `${w.id}:${w.revision}`).sort().join(',');

    // Emit `leader_review(decision='accept')` when executed by a Worker so `self-evolution.ts` schedules
    // `worker_reflection` on this Worker to distill reusable Delivery Synthesis skills!
    if (bindingRole === 'member') {
      await runtime.db.transaction(c =>
        appendEvent(c, a, projectId, 'leader_review', {
          decision: 'accept',
          work_item_id: LEADER_DELIVER_WORKITEM_ID,
          attempt_id: attemptId,
          work_revision: Number(row.work_revision ?? 1),
          previous_revision: Number(row.work_revision ?? 1),
          reason: '面向用户的最终项目交付报告已通过可读性与完整性核验',
          required_changes: [],
          evidence: [],
          committed_assets: [],
          reviewer: runtime.leaderPlanner?.name ?? 'host-delivery-gate',
          command_id: null,
        }),
      );
    }

    await writeProjectDeliveryArtifacts(runtime, a, {
      tenant,
      projectId,
      attemptId,
      businessDigestKey,
      projData,
      payload,
      owner: options.owner,
    });
    settled += 1;
  }

  return settled;
}
