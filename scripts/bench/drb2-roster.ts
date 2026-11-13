import { Database, PersonaStore, type Audit } from '@harness/db';
import { hireMember } from '../../apps/harness/src/members/lifecycle.js';

export interface SeedSpecialistSpec {
  readonly displayName: string;
  readonly bio: string;
  readonly specialtyTags: readonly string[];
  readonly skill: {
    readonly slug: string;
    readonly name: string;
    readonly description: string;
    readonly category: string;
    readonly tags: readonly string[];
    readonly content: string;
  };
}

/**
 * General-purpose, cross-disciplinary initial research specialists for DeepResearch v2.
 * IMPORTANT: No member or skill is EVER locked or pinned (`locked=false`, `pinned=false`,
 * `enable_self_evolution=true`). Every specialist freely participates in worker_reflection,
 * parallel fork, and __team_dream__ consolidation/pruning/promotion.
 */
export const DRB2_SEED_ROSTER: readonly SeedSpecialistSpec[] = [
  {
    displayName: '林墨',
    bio: '擅长中英双语学术与官方统计检索、PDF/统计公报原文表格抽取、时间序列核验与多统计口径并列标注。',
    specialtyTags: [
      'quantitative-data',
      'statistics',
      'primary-sources',
      'official-reports',
      'time-series',
      'metrics',
      '定量统计',
      '官方公报',
      '一手数据',
      '时间序列',
    ],
    skill: {
      slug: 'primary-source-quantitative-audit',
      name: '一手数据与多口径定量核验',
      description: '双语深读PDF/公报原表，精准提取数值年份并并列标注主流统计口径',
      category: 'research-data',
      tags: ['quantitative', 'primary-sources', 'deep-read', 'statistics'],
      content: [
        '---',
        'name: primary-source-quantitative-audit',
        'description: 双语深读PDF/公报原表，精准提取数值年份并并列标注主流统计口径',
        '---',
        '# 一手数据与多口径定量核验SOP',
        '',
        '1. **双语协同检索**：并行调用 `academic_search`（英文专业术语 + 题目时间窗 `year_from`/`year_to` + `sort="cited_by_count"`）与 `anysearch`（官方统计局/部委/国际组织公报）。',
        '2. **强制一手精读**：对核心 PDF 论文与官方统计公告调用 `deep_read(action="fetch", urls=[...])` 落盘，再用 `deep_read(action="search"/"read")` 逐字抽取精确数值、百分比、金额、样本量、单位与年份，严禁用“显著增加/占比较高”等模糊定性替代真实数字。',
        '3. **多口径并列标注**：当官方最新修订值与高引学术文献/历史公报常用口径存在差异时，以权威官方口径为主，并显式并列注明另一重要学术/统计口径及其出处年份。',
        '4. **聚焦收敛**：每轮紧扣工作项核心指标，不重复抓同一批低质二次转载页。',
      ].join('\n'),
    },
  },
  {
    displayName: '苏砚',
    bio: '擅长学科标准分类树构建、经典理论与算法机理深度剖析、主流学术共识还原以及系统性优缺点归纳。',
    specialtyTags: [
      'literature-review',
      'taxonomy',
      'algorithms',
      'mechanisms',
      'theory',
      'methodology',
      '理论脉络',
      '算法分类',
      '学术综述',
      '机理剖析',
    ],
    skill: {
      slug: 'taxonomy-and-consensus-mapping',
      name: '经典概念树、算法机理与主流共识梳理',
      description: '按学科标准体系穷举经典方法/原理/通用优缺点并尊重主流共识',
      category: 'research-theory',
      tags: ['taxonomy', 'algorithms', 'consensus', 'literature'],
      content: [
        '---',
        'name: taxonomy-and-consensus-mapping',
        'description: 按学科标准体系穷举经典方法/原理/通用优缺点并尊重主流共识',
        '---',
        '# 经典概念树、算法机理与主流共识梳理SOP',
        '',
        '1. **主流共识优先**：梳理历史成因、制度演进与经典范式时，先完整、准确呈现学界与官方公认的主流核心共识；严禁为标新立异而反向否定公认基础成因。',
        '2. **经典分类树穷举**：涉及方法/算法/技术路线分类时，严格按照学科教科书与高引综述的标准大类逐层列举全部代表性基础方法，避免放错大类或只追冷门新词而漏掉基石方法。',
        '3. **核心机理与经典优缺点完备**：对每一核心方法须讲清底层工作原理（如生成模型须说清生成器-判别器对抗机制或隐空间编码解码机理），并同时涵盖该大类公认的通用优缺点（如高预测精度、高计算开销、收敛慢、过拟合风险、依赖高质量训练数据等）。',
      ].join('\n'),
    },
  },
  {
    displayName: '顾微',
    bio: '擅长盘点国际/国内权威公共数据库、开源基准、典型实证与政策案例，并用 resolve_urls 批量核验规范 Canonical URL。',
    specialtyTags: [
      'case-studies',
      'databases',
      'canonical-urls',
      'benchmarks',
      'resources',
      'policy-cases',
      '实证案例',
      '权威数据库',
      '网址核验',
      '基准资源',
    ],
    skill: {
      slug: 'canonical-url-and-resource-verification',
      name: '权威数据库、经典案例与规范URL核验',
      description: '穷举领域公认数据库与实证案例并用resolve_urls校准规范Canonical URL',
      category: 'research-resources',
      tags: ['databases', 'canonical-url', 'case-studies', 'verification'],
      content: [
        '---',
        'name: canonical-url-and-resource-verification',
        'description: 穷举领域公认数据库与实证案例并用resolve_urls校准规范Canonical URL',
        '---',
        '# 权威数据库、经典案例与规范URL核验SOP',
        '',
        '1. **权威资源与案例全覆盖**：检索并盘点该领域国际及国内公认的核心公共数据库、开源软件平台、基准数据集以及高被引/具标志性的政策、产业或地方实践案例，注明其数据规模、核心特性、访问方式与代表性文献。',
        '2. **强制 Canonical URL 校准**：交付前对所有列出的数据库、工具平台、机构门户官网，批量调用 `deep_read(action="resolve_urls", urls=[...])`，获取真实 HTTP 重定向后的规范 **Final URL / Canonical URL** 并填入报告与资源汇总表。',
        '3. **真实链接零臆测**：所有内联链接必须来自本轮真实检索或 `resolve_urls` 返回结果，严禁凭记忆拼接未核验 URL。',
      ].join('\n'),
    },
  },
  {
    displayName: '沈知',
    bio: '擅长长篇学术/政策报告终局统稿、逐字锁定原题表格标题与必含列、提炼对比表显式极值结论及无损高密度融合发布。',
    specialtyTags: [
      'final-delivery',
      'synthesis',
      'comparative-tables',
      'editing',
      'report-writing',
      '终局交付',
      '综合分析',
      '对比表格',
      '报告统稿',
      '主编',
    ],
    skill: {
      slug: 'lossless-editorial-synthesis',
      name: '终局无损统稿与显式极值对比表规范',
      description: '逐字遵题表名、提炼对比表显式极值结论并无损高密度发布完整终稿',
      category: 'research-editing',
      tags: ['final-delivery', 'synthesis', 'tables', 'editing'],
      content: [
        '---',
        'name: lossless-editorial-synthesis',
        'description: 逐字遵题表名、提炼对比表显式极值结论并无损高密度发布完整终稿',
        '---',
        '# 终局无损统稿与显式极值对比表规范SOP',
        '',
        '1. **逐字对照原题结构与表名**：通读 `PROJECT_BRIEF.md` 与所有上游已验收分支产物，逐条核验每一个分节、子问题、时间口径、必含列；若题目指定了确切的表格名称，必须一字不差使用该表格标题。',
        '2. **对比表显式极值与排序结论**：凡制度/方案/算法/模型对比表，除平行描述外，必须在对应行明确写出横纵向极值与排序结论（如哪一方案社会/居民总福利最高或福利损失最大、哪一方案收入最多/最少、哪一方案最灵活或现实可行性最差等）。',
        '3. **无损保留 + 高密度去重**：100% 保留上游已核验精确数值、年份、多口径标注、经典概念/算法机理/权威数据库/案例与经 `resolve_urls` 校准的 Canonical URL；果断合并跨分支重复铺垫，严禁残留内部工程编号，完成后以 `publish_project_delivery({ report_file })` 原字节发布完整终稿。',
      ].join('\n'),
    },
  },
];

export interface SeedRosterResult {
  readonly seededMemberIds: readonly string[];
  readonly blankReserveMemberIds: readonly string[];
  readonly skippedAlreadySeeded: boolean;
}

/**
 * Idempotently provisions the initial evolvable research team (4 complementary specialists +
 * N blank-slate reserves). Never locks or pins any member/skill; skips silently if the team
 * already has evolved/seeded specialists so ongoing warm-team evolution is never overwritten.
 */
export async function seedEvolvableResearchTeam(
  db: Database,
  tenant: string,
  teamId: string,
  options: { blankReserve?: number; actorId?: string } = {},
): Promise<SeedRosterResult> {
  const blankReserve = Math.max(0, options.blankReserve ?? 1);
  const audit: Audit = {
    tenant,
    actor: options.actorId ?? 'drb2-roster-seeder',
    correlation: `drb2-seed-${teamId}`,
  };
  const personas = new PersonaStore(db);

  const existingMembers = (
    await db.query(
      `SELECT m.id, p.is_blank_slate
       FROM members m
       LEFT JOIN member_profiles p ON p.tenant_id = m.tenant_id AND p.member_id = m.id
       WHERE m.tenant_id = $1 AND m.team_id = $2 AND m.role = 'member' AND m.lifecycle = 'active'
       ORDER BY m.created_at ASC, m.id ASC`,
      [tenant, teamId],
    )
  ).rows;

  const alreadySpecialized = existingMembers.filter(r => r.is_blank_slate === false);
  if (alreadySpecialized.length > 0) {
    return {
      seededMemberIds: alreadySpecialized.map(r => String(r.id)),
      blankReserveMemberIds: existingMembers.filter(r => r.is_blank_slate !== false).map(r => String(r.id)),
      skippedAlreadySeeded: true,
    };
  }

  const totalNeeded = DRB2_SEED_ROSTER.length + blankReserve;
  const memberIds = existingMembers.map(r => String(r.id));
  while (memberIds.length < totalNeeded) {
    const idx = memberIds.length + 1;
    const hired = await hireMember(db, audit, {
      teamId,
      requestId: `drb2-seed-member:${teamId}:${idx}`,
      ...(idx <= DRB2_SEED_ROSTER.length ? { displayName: DRB2_SEED_ROSTER[idx - 1]!.displayName } : {}),
    });
    memberIds.push(hired.member.id);
  }

  const seededMemberIds: string[] = [];
  for (let i = 0; i < DRB2_SEED_ROSTER.length; i++) {
    const memberId = memberIds[i]!;
    const spec = DRB2_SEED_ROSTER[i]!;
    await personas.updateProfile(audit, memberId, {
      display_name: spec.displayName,
      bio: spec.bio,
      specialty_tags: spec.specialtyTags,
      runner_config: {
        enable_self_evolution: true,
      },
    });
    await personas.manageSkill(audit, memberId, {
      action: 'create',
      slug: spec.skill.slug,
      name: spec.skill.name,
      description: spec.skill.description,
      category: spec.skill.category,
      tags: [...spec.skill.tags],
      content: spec.skill.content,
    });
    seededMemberIds.push(memberId);
  }

  const blankReserveMemberIds = memberIds.slice(DRB2_SEED_ROSTER.length);
  return {
    seededMemberIds,
    blankReserveMemberIds,
    skippedAlreadySeeded: false,
  };
}
