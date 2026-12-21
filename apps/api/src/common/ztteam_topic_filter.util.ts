import { ztteam_pickLeastLoadedPage, ZTTeamPageLoad } from './ztteam_page_balance.util';

/**
 * ZTTeam: Bộ lọc & ưu tiên video theo chủ đề đang cắn đề xuất (Viral Topic Priority Filter).
 * - Kết hợp từ khóa ngữ nghĩa + nhãn chủ đề AI để nhận diện bài viết cùng chủ đề (vd: "Saigon 1968",
 *   "Tet Offensive", "Ho Chi Minh Trail" đều khớp với chủ đề "Vietnam War").
 * - Luôn hoạt động theo cơ chế ƯU TIÊN MỀM: bài khớp chủ đề được đẩy lên đầu, nếu hết bài cùng chủ đề
 *   thì giữ nguyên thứ tự FIFO để Fanpage không bao giờ bị trống lịch đăng.
 */

export interface ZTTeamViralTopic {
  topic: string;
  topicVi: string;
  keywords: string[];
  sourcePostId?: string | null;
  sourcePostTitle?: string | null;
  sourcePostViews?: number;
}

export interface ZTTeamTopicCandidateText {
  title?: string | null;
  caption?: string | null;
  topicLabel?: string | null;
  topicKeywords?: string[] | null;
}

export interface ZTTeamTopicMatchResult {
  matched: boolean;
  score: number;
  matchedKeywords: string[];
  reason: string;
}

export interface ZTTeamPageTopicCandidate extends ZTTeamPageLoad {
  viralTopic: ZTTeamViralTopic | null;
}

/**
 * Từ đơn quá chung chung - nếu đứng một mình sẽ gây nhận diện nhầm giữa các chủ đề lịch sử khác nhau.
 * Các cụm nhiều từ như "vietnam war", "world war ii", "civil war", "cold war" vẫn được giữ nguyên.
 */
const GENERIC_SINGLE_WORDS = new Set([
  'war',
  'wars',
  'history',
  'historical',
  'story',
  'stories',
  'battle',
  'battles',
  'soldier',
  'soldiers',
  'army',
  'military',
  'troops',
  'world',
  'american',
  'america',
  'usa',
  'us',
  'united',
  'states',
  'video',
  'photo',
  'photos',
  'secret',
  'secrets',
  'hidden',
  'true',
  'real',
  'old',
  'ancient',
  'famous',
  'forgotten',
  'mystery',
  'life',
  'death',
  'time',
  'year',
  'years',
  'day',
  'days',
  'man',
  'men',
  'woman',
  'women',
  'people',
  'king',
  'queen',
  'empire',
  'crime',
  'murder',
  'killer',
  'case',
  'ship',
  'disaster',
  'general',
  'president',
  'veteran',
  'veterans',
  'hero',
  'heroes',
  'fighting',
  'combat',
  'conflict',
  'operation',
]);

const TOPIC_MATCH_THRESHOLD = 20;

/** Chuẩn hóa chuỗi để so khớp không phân biệt hoa/thường, bỏ dấu tiếng Việt & ký tự đặc biệt */
export function ztteam_normalizeTopicText(text: string | null | undefined): string {
  if (!text) return '';
  return text
    .toString()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Lọc & chuẩn hóa danh sách từ khóa đại diện cho 1 chủ đề, loại bỏ từ đơn quá chung chung */
export function ztteam_sanitizeTopicKeywords(
  rawKeywords: Array<string | null | undefined>,
  topicName?: string | null,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  const candidates = [topicName, ...(Array.isArray(rawKeywords) ? rawKeywords : [])];
  for (const raw of candidates) {
    const normalized = ztteam_normalizeTopicText(raw);
    if (!normalized || normalized.length < 3) continue;

    const words = normalized.split(' ').filter(Boolean);
    if (words.length === 1 && (GENERIC_SINGLE_WORDS.has(words[0]) || /^\d{1,4}$/.test(words[0]))) {
      continue;
    }

    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
    if (result.length >= 25) break;
  }

  return result;
}

/** Trích cấu hình chủ đề đang cắn đề xuất từ bản ghi ztteam_pages (trả về null nếu tắt hoặc chưa có) */
export function ztteam_extractPageViralTopic(page: any): ZTTeamViralTopic | null {
  if (!page || page.topic_priority_enabled === false) {
    return null;
  }
  const topic = (page.detected_viral_topic || '').trim();
  if (!topic) {
    return null;
  }
  const keywords = ztteam_sanitizeTopicKeywords(page.detected_viral_keywords || [], topic);
  if (keywords.length === 0) {
    return null;
  }
  return {
    topic,
    topicVi: (page.detected_viral_topic_vi || topic).trim(),
    keywords,
    sourcePostId: page.detected_viral_post_id || null,
    sourcePostTitle: page.detected_viral_post_title || null,
    sourcePostViews: Number(page.detected_viral_post_views) || 0,
  };
}

function ztteam_containsWholePhrase(normalizedHaystack: string, normalizedPhrase: string): boolean {
  if (!normalizedHaystack || !normalizedPhrase) return false;
  return ` ${normalizedHaystack} `.includes(` ${normalizedPhrase} `);
}

/**
 * Chấm điểm mức độ khớp giữa một bài viết/video ứng viên và chủ đề đang cắn đề xuất.
 * - Khớp trực tiếp nhãn AI topic_label -> +100 điểm
 * - Khớp từng từ khóa AI topic_keywords -> +25 điểm/từ khóa
 * - Khớp cụm nhiều từ trong tiêu đề -> +40 điểm, từ đơn đặc trưng trong tiêu đề -> +24 điểm
 * - Khớp cụm nhiều từ trong caption/nội dung -> +22 điểm, từ đơn đặc trưng trong caption -> +12 điểm
 */
export function ztteam_scoreTopicMatch(
  candidate: ZTTeamTopicCandidateText,
  viralTopic: ZTTeamViralTopic | null | undefined,
): ZTTeamTopicMatchResult {
  if (!viralTopic || !viralTopic.topic) {
    return { matched: false, score: 0, matchedKeywords: [], reason: '' };
  }

  const normalizedTopic = ztteam_normalizeTopicText(viralTopic.topic);
  const keywords = ztteam_sanitizeTopicKeywords(viralTopic.keywords || [], viralTopic.topic);
  if (!normalizedTopic && keywords.length === 0) {
    return { matched: false, score: 0, matchedKeywords: [], reason: '' };
  }

  let score = 0;
  const matchedKeywords: string[] = [];
  const reasons: string[] = [];

  /** 1. So khớp trực tiếp nhãn chủ đề AI (topic_label) */
  const candidateTopicNorm = ztteam_normalizeTopicText(candidate.topicLabel);
  if (candidateTopicNorm && normalizedTopic) {
    if (
      candidateTopicNorm === normalizedTopic ||
      ztteam_containsWholePhrase(candidateTopicNorm, normalizedTopic) ||
      ztteam_containsWholePhrase(normalizedTopic, candidateTopicNorm)
    ) {
      score += 100;
      reasons.push(`AI topic: ${candidate.topicLabel}`);
    }
  }

  /** 2. So khớp tập từ khóa AI gắn trên bài viết (topic_keywords) */
  const candidateKwNorms = new Set(
    (candidate.topicKeywords || []).map((k) => ztteam_normalizeTopicText(k)).filter(Boolean),
  );
  for (const kw of keywords) {
    if (candidateKwNorms.has(kw)) {
      score += 25;
      if (!matchedKeywords.includes(kw)) matchedKeywords.push(kw);
    }
  }

  /** 3. So khớp từ khóa ngữ nghĩa trên tiêu đề (trọng số cao) & caption/mô tả */
  const normTitle = ztteam_normalizeTopicText(candidate.title);
  const normCaption = ztteam_normalizeTopicText(candidate.caption);

  for (const kw of keywords) {
    const isMultiWord = kw.includes(' ');
    const inTitle = ztteam_containsWholePhrase(normTitle, kw);
    const inCaption = !inTitle && ztteam_containsWholePhrase(normCaption, kw);

    if (inTitle) {
      score += isMultiWord ? 40 : 24;
      if (!matchedKeywords.includes(kw)) matchedKeywords.push(kw);
    } else if (inCaption) {
      score += isMultiWord ? 22 : 12;
      if (!matchedKeywords.includes(kw)) matchedKeywords.push(kw);
    }
  }

  if (matchedKeywords.length > 0) {
    reasons.push(`keywords: ${matchedKeywords.slice(0, 5).join(', ')}`);
  }

  const matched = score >= TOPIC_MATCH_THRESHOLD;
  return {
    matched,
    score,
    matchedKeywords,
    reason: reasons.join(' | '),
  };
}

/**
 * Sắp xếp ưu tiên mềm một danh sách ứng viên (video trong hàng đợi hoặc bài WordPress):
 * - Các mục khớp chủ đề đang cắn đề xuất được đẩy lên đầu (điểm cao trước, hòa điểm giữ thứ tự FIFO gốc)
 * - Các mục còn lại giữ nguyên thứ tự gốc phía sau (không bao giờ loại bỏ -> không trống lịch)
 */
export function ztteam_prioritizeCandidatesByTopic<T>(
  items: T[],
  viralTopic: ZTTeamViralTopic | null | undefined,
  extractor: (item: T) => ZTTeamTopicCandidateText,
): {
  items: T[];
  matchedCount: number;
  matches: Array<{ item: T; match: ZTTeamTopicMatchResult }>;
} {
  if (!items || items.length === 0) {
    return { items: [], matchedCount: 0, matches: [] };
  }
  if (!viralTopic) {
    const emptyMatch: ZTTeamTopicMatchResult = { matched: false, score: 0, matchedKeywords: [], reason: '' };
    return {
      items: [...items],
      matchedCount: 0,
      matches: items.map((item) => ({ item, match: emptyMatch })),
    };
  }

  const scored = items.map((item, index) => ({
    item,
    index,
    match: ztteam_scoreTopicMatch(extractor(item), viralTopic),
  }));

  const matchedItems = scored
    .filter((entry) => entry.match.matched)
    .sort((a, b) => b.match.score - a.match.score || a.index - b.index);

  const otherItems = scored
    .filter((entry) => !entry.match.matched)
    .sort((a, b) => a.index - b.index);

  const ordered = [...matchedItems, ...otherItems];
  return {
    items: ordered.map((e) => e.item),
    matchedCount: matchedItems.length,
    matches: ordered.map((e) => ({ item: e.item, match: e.match })),
  };
}

/**
 * Chọn Fanpage tốt nhất nhận một bài viết mới cào về (Ưu tiên mềm theo chủ đề đề xuất):
 * 1. Nếu có >= 1 Fanpage đang có chủ đề cắn đề xuất KHỚP với bài viết -> chỉ xét nhóm Page khớp này,
 *    chọn Page có hàng đợi ít bài nhất (cân bằng tải trong nhóm khớp).
 * 2. Nếu không Page nào khớp -> fallback về ztteam_pickLeastLoadedPage như mặc định.
 */
export function ztteam_pickBestPageWithTopicPriority(
  candidates: ZTTeamPageTopicCandidate[],
  article: ZTTeamTopicCandidateText,
): {
  pageId: string | null;
  matchedTopic: boolean;
  matchScore: number;
  matchedKeywords: string[];
  matchedTopicName?: string;
} {
  if (!candidates || candidates.length === 0) {
    return { pageId: null, matchedTopic: false, matchScore: 0, matchedKeywords: [] };
  }

  const matchedPages: Array<{
    candidate: ZTTeamPageTopicCandidate;
    match: ZTTeamTopicMatchResult;
  }> = [];

  for (const candidate of candidates) {
    if (!candidate.viralTopic) continue;
    const match = ztteam_scoreTopicMatch(article, candidate.viralTopic);
    if (match.matched) {
      matchedPages.push({ candidate, match });
    }
  }

  if (matchedPages.length > 0) {
    /** Trong nhóm Page khớp chủ đề: ưu tiên Page ít bài chờ hơn để vẫn cân bằng tải giữa các Page cùng trend */
    const pickedId = ztteam_pickLeastLoadedPage(
      matchedPages.map((entry) => ({
        pageId: entry.candidate.pageId,
        queued: entry.candidate.queued,
        lastAssignedAt: entry.candidate.lastAssignedAt,
      })),
    );
    const chosen = matchedPages.find((m) => m.candidate.pageId === pickedId) || matchedPages[0];
    return {
      pageId: chosen.candidate.pageId,
      matchedTopic: true,
      matchScore: chosen.match.score,
      matchedKeywords: chosen.match.matchedKeywords,
      matchedTopicName: chosen.candidate.viralTopic?.topicVi || chosen.candidate.viralTopic?.topic,
    };
  }

  const fallbackId = ztteam_pickLeastLoadedPage(candidates);
  return {
    pageId: fallbackId,
    matchedTopic: false,
    matchScore: 0,
    matchedKeywords: [],
  };
}

/** Prompt AI trích xuất chủ đề cụ thể + từ khóa mở rộng từ video đang cắn đề xuất */
export function ztteam_buildExtractTopicPrompt(
  title: string,
  description?: string | null,
): { system: string; user: string } {
  const system = `You are an expert content strategist for English-language history & documentary Facebook Pages.
Given the title and description of a viral video that is getting strong Facebook recommendations, identify its SPECIFIC historical sub-topic and generate high-precision English semantic keywords so the system can prioritize publishing more videos on the SAME topic.

RULES:
1. "topic": A concise, canonical English sub-topic name (2-4 words). Be SPECIFIC, NOT generic like "History" or "War".
   Examples: "Vietnam War", "World War II", "American Civil War", "Cold War", "Ancient Rome", "Ancient Egypt", "Korean War", "World War I", "Titanic & Maritime Disasters", "Wild West", "True Crime & Cold Cases", "Vintage Hollywood", "Space Race", "Medieval Europe", "Native American History".
2. "topic_vi": Natural Vietnamese translation of "topic" (e.g., "Chiến tranh Việt Nam", "Thế chiến thứ II", "Nội chiến Mỹ").
3. "keywords": 12 to 18 highly specific, unambiguous lowercase English keywords/phrases/places/battles/figures/terms strongly tied to THIS exact topic (for example, for "Vietnam War": ["vietnam war", "vietnam", "saigon", "viet cong", "tet offensive", "ho chi minh trail", "khe sanh", "my lai", "hue", "mekong delta", "fall of saigon", "agent orange", "napalm", "tunnel rats", "macv-sog", "north vietnam", "south vietnam", "da nang"]).
   - Do NOT include overly generic single words like "war", "soldier", "battle", "history", "army", "military", "story", "american", "old", "secret".
   - Prefer distinct proper nouns, places, operations, multi-word phrases, and era-specific terms.

Respond with ONLY this JSON object:
{"topic": "...", "topic_vi": "...", "keywords": ["...", "..."]}`;

  const cleanDesc = (description || '').trim().slice(0, 1200);
  const user = `<viral_video>\n<title>${(title || '').trim()}</title>\n<description>${cleanDesc}</description>\n</viral_video>`;
  return { system, user };
}

/** Đọc kết quả trích xuất chủ đề từ AI */
export function ztteam_parseExtractTopicResult(raw: string): ZTTeamViralTopic {
  const match = (raw || '').match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error('AI không trả về JSON hợp lệ khi phân tích chủ đề video');
  }
  const data = JSON.parse(match[0]);
  const topic = String(data.topic || '').trim().slice(0, 120);
  if (!topic) {
    throw new Error('AI trả về JSON thiếu trường topic');
  }
  const topicVi = String(data.topic_vi || topic).trim().slice(0, 120);
  const rawKeywords = Array.isArray(data.keywords) ? data.keywords.map((k: any) => String(k || '')) : [];
  const keywords = ztteam_sanitizeTopicKeywords(rawKeywords, topic);

  return {
    topic,
    topicVi,
    keywords: keywords.length > 0 ? keywords : [ztteam_normalizeTopicText(topic)].filter(Boolean),
  };
}

/** Prompt AI phân loại hàng loạt nhiều bài viết/video (1 call duy nhất cho tối đa 30 bài) để bắt khớp ngữ nghĩa */
export function ztteam_buildBatchTopicMatchPrompt(
  viralTopic: ZTTeamViralTopic,
  candidates: Array<{ id: string; title: string; excerpt?: string | null }>,
): { system: string; user: string } {
  const system = `You are a topic classifier for a Facebook Page currently trending on the topic: "${viralTopic.topic}" (${viralTopic.topicVi}).
Reference keywords: ${viralTopic.keywords.slice(0, 15).join(', ')}.

For each candidate video/article below, determine:
1. "matched": true if its MAIN subject belongs to the SAME topic "${viralTopic.topic}" (even if the exact topic name is not in the title, e.g. "Tunnel Rats of Cu Chi" or "Saigon 1968" -> matched=true for "Vietnam War"). Be accurate: do NOT match unrelated wars or eras (e.g. Normandy/WWII is matched=false for Vietnam War).
2. "topic": short canonical English sub-topic of that candidate (2-4 words, e.g. "Vietnam War", "World War II", "Ancient Rome").
3. "keywords": 2-4 specific lowercase keywords for that candidate's topic.

Respond with ONLY a JSON object:
{"results": [{"id": "...", "matched": true|false, "topic": "...", "keywords": ["..."]}]}`;

  const listText = candidates
    .map((c, idx) => {
      const snippet = (c.excerpt || '').replace(/\s+/g, ' ').trim().slice(0, 220);
      return `${idx + 1}. [id=${c.id}] Title: ${(c.title || '').trim()}${snippet ? ` | Snippet: ${snippet}` : ''}`;
    })
    .join('\n');

  const user = `<candidates>\n${listText}\n</candidates>`;
  return { system, user };
}

export interface ZTTeamBatchTopicMatchItem {
  id: string;
  matched: boolean;
  topic: string;
  keywords: string[];
}

export function ztteam_parseBatchTopicMatchResult(raw: string): ZTTeamBatchTopicMatchItem[] {
  const match = (raw || '').match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error('AI không trả về JSON hợp lệ khi phân loại hàng loạt chủ đề');
  }
  const data = JSON.parse(match[0]);
  const arr = Array.isArray(data.results) ? data.results : [];
  return arr
    .filter((item: any) => item && item.id !== undefined && item.id !== null)
    .map((item: any) => {
      const topic = String(item.topic || '').trim().slice(0, 120);
      const rawKws = Array.isArray(item.keywords) ? item.keywords.map((k: any) => String(k || '')) : [];
      return {
        id: String(item.id),
        matched: Boolean(item.matched),
        topic,
        keywords: ztteam_sanitizeTopicKeywords(rawKws, topic),
      };
    });
}
