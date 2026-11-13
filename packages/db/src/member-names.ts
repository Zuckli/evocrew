import type { PoolClient } from 'pg';

/**
 * Neutral Chinese given-name pools for team Leaders and Workers.
 * Deliberately free of role/rank/specialty prefixes (no "储备成员 #N" or "XXX 专家")
 * so staffing relies purely on evolved profiles, skills, and dossiers.
 *
 * Expanded to 24 Leader names + 132 curated Worker names, backed by a deterministic
 * surname × given-name combinatorial generator (1,200+ unique natural names) so long
 * multi-domain runs never fall back to visually confusing `·2` / `·3` numeric suffixes.
 */
export const LEADER_DISPLAY_NAMES = [
  '陆衡',
  '沈枢',
  '周策',
  '宋钧',
  '纪纲',
  '方略',
  '秦章',
  '贺庭',
  '萧牧',
  '傅远',
  '顾衡',
  '程景',
  '梁越',
  '晏清',
  '谢明',
  '陶然',
  '韩岳',
  '魏沉',
  '范正',
  '徐慎',
  '钟鸣',
  '罗川',
  '严宽',
  '高瞻',
] as const;

export const WORKER_DISPLAY_NAMES = [
  // Curated batch 1 (original 24 preserved in order for deterministic compatibility)
  '林墨',
  '苏砚',
  '顾微',
  '沈知',
  '周澈',
  '许宁',
  '陈叙',
  '温言',
  '唐寻',
  '叶蓁',
  '江朔',
  '白榆',
  '季安',
  '夏禾',
  '闻笛',
  '纪星',
  '程野',
  '孟溪',
  '卓然',
  '韩序',
  '裴度',
  '谢清',
  '虞山',
  '乔木',
  // Curated batch 2–6 (108 additional distinct, neutral, graceful 2-char Chinese names = 132 total)
  '陆川',
  '宋弦',
  '方舟',
  '秦简',
  '贺兰',
  '萧羽',
  '傅青',
  '梁初',
  '晏平',
  '陶溪',
  '魏岚',
  '范遥',
  '徐行',
  '钟灵',
  '罗衣',
  '严冬',
  '高远',
  '杜若',
  '柳依',
  '何夕',
  '姜池',
  '潘宁',
  '田陌',
  '董越',
  '袁明',
  '于归',
  '余白',
  '叶舟',
  '蒋南',
  '蔡青',
  '贾安',
  '丁岚',
  '薛桐',
  '阎澄',
  '戴安',
  '夏桐',
  '汪澜',
  '姚远',
  '石青',
  '任遥',
  '姜禾',
  '崔岚',
  '谭溪',
  '廖羽',
  '邹平',
  '熊阔',
  '金声',
  '陆澄',
  '郝然',
  '孔昭',
  '白露',
  '康宁',
  '毛羽',
  '邱迟',
  '秦川',
  '江月',
  '史青',
  '顾朗',
  '侯明',
  '邵平',
  '孟冬',
  '龙渊',
  '万青',
  '段衡',
  '雷声',
  '钱舒',
  '汤澈',
  '尹禾',
  '黎明',
  '易安',
  '常青',
  '武宁',
  '乔松',
  '贺知',
  '赖川',
  '龚澄',
  '文心',
  '庞岳',
  '樊清',
  '兰亭',
  '殷素',
  '施明',
  '陶然',
  '洪川',
  '翟墨',
  '安澜',
  '颜青',
  '倪安',
  '严澈',
  '温岚',
  '芦青',
  '季枫',
  '俞白',
  '章衡',
  '鲁清',
  '葛明',
  '伍宁',
  '韦昭',
  '申明',
  '尤安',
  '毕川',
  '聂清',
  '丛青',
  '焦明',
  '向晚',
  '柳青',
  '邢越',
  '松韵',
  '裴远',
  '荣轩',
  '翁白',
  '荀清',
  '羊澈',
  '甄宁',
  '曲明',
  '封越',
  '芮宁',
  '储青',
  '靳川',
  '汲清',
  '井然',
  '富安',
  '池明',
  '云舒',
  '秋实',
  '青川',
  '沐阳',
  '知微',
] as const;

const FALLBACK_SURNAMES = [
  '林', '苏', '顾', '沈', '周', '许', '陈', '温', '唐', '叶',
  '江', '白', '季', '夏', '闻', '纪', '程', '孟', '韩', '裴',
  '谢', '虞', '乔', '陆', '宋', '方', '秦', '贺', '萧', '傅',
  '梁', '晏', '陶', '魏', '范', '徐', '钟', '罗', '严', '高',
] as const;

const FALLBACK_GIVEN_CHARS = [
  '砚', '墨', '微', '知', '澈', '宁', '叙', '言', '寻', '蓁',
  '朔', '榆', '安', '禾', '笛', '星', '野', '溪', '序', '清',
  '川', '弦', '舟', '简', '青', '初', '平', '岚', '遥', '行',
  '远', '若', '依', '池', '陌', '越', '归', '白', '南', '桐',
  '露', '澜', '松', '韵', '庭', '渊', '朗', '澄', '明', '景',
] as const;

function stableHash(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function pickNextDisplayNameFromPool(
  role: 'leader' | 'member',
  usedNames: ReadonlySet<string>,
  teamSeed = '',
): string {
  const pool: readonly string[] = role === 'leader' ? LEADER_DISPLAY_NAMES : WORKER_DISPLAY_NAMES;
  const start = teamSeed ? stableHash(`${teamSeed}:${role}`) % pool.length : 0;

  for (let i = 0; i < pool.length; i++) {
    const candidate = pool[(start + i) % pool.length]!;
    if (!usedNames.has(candidate)) return candidate;
  }

  // Deterministic collision-free surname × given-char generator (2,000 natural 2-char Chinese names)
  const sStart = teamSeed ? stableHash(`${teamSeed}:${role}:surname`) % FALLBACK_SURNAMES.length : 0;
  const gStart = teamSeed ? stableHash(`${teamSeed}:${role}:given`) % FALLBACK_GIVEN_CHARS.length : 0;
  const totalCombos = FALLBACK_SURNAMES.length * FALLBACK_GIVEN_CHARS.length;
  // Use coprime step to scatter surnames evenly so consecutive hires never share the same surname.
  for (let k = 0; k < totalCombos; k++) {
    const si = (sStart + k) % FALLBACK_SURNAMES.length;
    const gi = (gStart + k * 7 + Math.floor(k / FALLBACK_SURNAMES.length)) % FALLBACK_GIVEN_CHARS.length;
    const candidate = `${FALLBACK_SURNAMES[si]!}${FALLBACK_GIVEN_CHARS[gi]!}`;
    if (!usedNames.has(candidate)) return candidate;
  }

  return `${pool[start]!}·${Date.now().toString(36).slice(-4)}`;
}

/**
 * Picks the next unused natural Chinese display name within a team (across both active and retired
 * members so names never collide across team history).
 */
export async function pickNextMemberDisplayNameTx(
  c: PoolClient,
  tenant: string,
  teamId: string,
  role: 'leader' | 'member',
): Promise<string> {
  const rows = (
    await c.query(
      `SELECT mp.display_name
       FROM members m
       JOIN member_profiles mp ON mp.tenant_id = m.tenant_id AND mp.member_id = m.id
       WHERE m.tenant_id = $1 AND m.team_id = $2`,
      [tenant, teamId],
    )
  ).rows;
  const used = new Set<string>();
  for (const r of rows) {
    const raw = typeof r.display_name === 'string' ? r.display_name.trim() : '';
    if (!raw) continue;
    used.add(raw);
    const stripped = raw.replace(/\s*\(分支[^)]*\)$/, '').trim();
    if (stripped) used.add(stripped);
  }
  return pickNextDisplayNameFromPool(role, used, teamId);
}
