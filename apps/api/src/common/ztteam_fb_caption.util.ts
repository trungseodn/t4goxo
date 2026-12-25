/**
 * ZTTeam: Định dạng caption ngắn gọn dạng teaser (không lộ hết nội dung) trước khi gửi lên Facebook,
 * nhằm kích thích người đọc bấm vào link hoặc mở bình luận để xem tiếp câu chuyện đầy đủ.
 *
 * ai_caption trong DB vẫn giữ nguyên cấu trúc đầy đủ để dựng video (nhãn, headline, banner, thân bài có [[...]], kết, hashtag).
 * Khi đăng lên Facebook hoặc cập nhật caption gắn link, ta chỉ rút gọn bản gửi Facebook:
 *  - Bỏ ký hiệu tô sáng [[...]].
 *  - Bỏ dòng "banner" lặp lại (vd "VIETNAM 1968 Cold Case — ...").
 *  - Chỉ giữ tối đa 1–2 câu mở đầu (~210 ký tự) kết thúc bằng "..." để tạo tò mò, tuyệt đối không tiết lộ hết nội dung.
 *  - Giữ CTA ngắn gọn đúng ngữ cảnh (kêu gọi bấm link nếu caption đã có link, hoặc xem dưới bình luận nếu chưa có link).
 */

const ZTTEAM_TEASER_MAX_SENTENCES = 2;
const ZTTEAM_TEASER_MAX_CHARS = 210;
const ZTTEAM_TEASER_SECOND_SENTENCE_CAP = 240;
const ZTTEAM_TEASER_SINGLE_SENTENCE_CUTOFF = 145;
const ZTTEAM_LINK_CTA = '👉 Click the link above to read the full story.';
const ZTTEAM_COMMENT_CTA = 'Full story in the comments 👇';

export function ztteam_stripHighlightMarkers(text: string): string {
  return (text || '').replace(/\[\[([\s\S]*?)\]\]/g, '$1').replace(/\[\[|\]\]/g, '');
}

/** Dòng link đầu hoặc cuối caption, vd "🔥 Read the full story: https://history.imsb.info/54294/" */
function ztteam_isLinkBlock(block: string): boolean {
  const b = block.trim();
  return !b.includes('\n') && /^[^\n]*https?:\/\/\S+$/.test(b) && b.length < 300;
}

/** Dòng hashtag ở cuối bài, vd "#History #WWII #MilitaryHistory" */
function ztteam_isHashtagBlock(block: string): boolean {
  const b = block.trim();
  return b.length > 0 && /^(?:#\S+\s*)+$/.test(b);
}

/** Dòng kêu gọi xem tiếp / bấm link / mở comment */
function ztteam_isCtaBlock(block: string): boolean {
  const b = block.trim();
  if (!b || b.length > 160 || /https?:\/\//.test(b)) return false;
  return (
    /(?:see|read|full)\s+(?:more|story|article|details|report)\s+(?:in|at)\s+(?:the\s+)?(?:comments?|link)/i.test(b) ||
    /(?:click|tap)\s+(?:the\s+)?link\s+(?:above|below)/i.test(b) ||
    /^\.{0,3}\s*full story in the comments/i.test(b) ||
    /^link in (?:the )?comments/i.test(b)
  );
}

/** Dòng banner: 1 dòng, có gạch ngang dài "—", không kết thúc bằng dấu câu, nằm sau nhãn và headline. */
function ztteam_isBannerBlock(block: string): boolean {
  const b = block.trim();
  return (
    !b.includes('\n') &&
    b.includes(' — ') &&
    b.length <= 220 &&
    !/[.!?…"”]$/.test(b) &&
    !/^#/.test(b) &&
    !/https?:\/\//.test(b)
  );
}

/** Nhãn đầu bài: ngắn, viết hoa, vd "VIETNAM 1968", "1970s AUTO HISTORY". */
function ztteam_isTopLabelBlock(block: string): boolean {
  const b = block.trim();
  /** Cho phép chữ "s" thường sau số năm như "1970s". */
  return !b.includes('\n') && b.length <= 40 && !/[a-z]/.test(b.replace(/(\d)s\b/g, '$1'));
}

function ztteam_splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?…]["”']?)\s+(?=["“'(]?[A-Z0-9])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function ztteam_toCliffhangerEnd(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (/(\.\.\.|…)$/.test(trimmed)) return trimmed;
  if (/[!?]["”']?$/.test(trimmed)) return trimmed;
  return trimmed.replace(/\.+$/, '').replace(/[,;:\-–—]+$/, '').trim() + '...';
}

function ztteam_buildTeaserFromBody(bodyBlocks: string[]): { teaser: string; wasTruncated: boolean } {
  const cleanedBlocks = bodyBlocks.map((b) => b.trim()).filter(Boolean);
  if (cleanedBlocks.length === 0) {
    return { teaser: '', wasTruncated: false };
  }

  const joined = cleanedBlocks.join(' ');
  const sentences = ztteam_splitSentences(joined);

  /** Nếu thân bài vốn đã rất ngắn (<= 2 câu & <= 210 ký tự) thì giữ nguyên */
  if (joined.length <= ZTTEAM_TEASER_MAX_CHARS && sentences.length <= ZTTEAM_TEASER_MAX_SENTENCES) {
    return { teaser: cleanedBlocks.join('\n\n'), wasTruncated: false };
  }

  if (sentences.length === 0) {
    return { teaser: cleanedBlocks[0], wasTruncated: false };
  }

  const first = sentences[0];
  if (first.length > ZTTEAM_TEASER_MAX_CHARS) {
    const slice = first.slice(0, ZTTEAM_TEASER_MAX_CHARS - 3);
    const cutAt = slice.lastIndexOf(' ');
    const base = (cutAt > 60 ? slice.slice(0, cutAt) : slice).trim();
    return { teaser: ztteam_toCliffhangerEnd(base), wasTruncated: true };
  }

  let selected = first;
  let keptCount = 1;

  if (sentences.length >= 2 && first.length < ZTTEAM_TEASER_SINGLE_SENTENCE_CUTOFF) {
    const combined = `${first} ${sentences[1]}`;
    if (combined.length <= ZTTEAM_TEASER_SECOND_SENTENCE_CAP) {
      selected = combined;
      keptCount = 2;
    }
  }

  const wasTruncated = keptCount < sentences.length || cleanedBlocks.length > 1;
  return {
    teaser: wasTruncated ? ztteam_toCliffhangerEnd(selected) : selected,
    wasTruncated,
  };
}

export function ztteam_formatFbCaption(text: string): string {
  const cleaned = ztteam_stripHighlightMarkers(text).replace(/\r\n/g, '\n').trim();
  if (!cleaned) return '';

  const blocks = cleaned
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);

  if (blocks.length === 0) return '';

  /** Giữ nguyên các câu đơn ngắn (không phải cấu trúc bài chuyện dài) */
  if (blocks.length === 1 && blocks[0].length <= ZTTEAM_TEASER_MAX_CHARS) {
    return blocks[0];
  }

  /** 1. Tách link đầu bài (nếu có) */
  let leadingLink = '';
  if (blocks[0] && ztteam_isLinkBlock(blocks[0])) {
    leadingLink = blocks.shift()!;
  }

  /** 2. Tách block hashtag cuối bài (nếu có) */
  let hashtags = '';
  if (blocks.length > 0 && ztteam_isHashtagBlock(blocks[blocks.length - 1])) {
    hashtags = blocks.pop()!;
  }

  /** 3. Tách link cuối bài (nếu có) */
  let trailingLink = '';
  if (blocks.length > 0 && ztteam_isLinkBlock(blocks[blocks.length - 1])) {
    trailingLink = blocks.pop()!;
  }

  const hasLink = Boolean(leadingLink || trailingLink || blocks.some((b) => /https?:\/\//.test(b)));

  /** 4. Tách dòng CTA cũ ở cuối bài (vd "See more in the comments section below 👇") */
  let hadCta = false;
  while (blocks.length > 0) {
    const last = blocks[blocks.length - 1];
    if (ztteam_isCtaBlock(last)) {
      hadCta = true;
      blocks.pop();
      continue;
    }
    /** Trường hợp CTA nằm ở dòng cuối cùng bên trong cùng 1 block (phân tách bởi \n đơn) */
    if (last.includes('\n')) {
      const lines = last.split('\n').map((l) => l.trim()).filter(Boolean);
      if (lines.length >= 2 && ztteam_isCtaBlock(lines[lines.length - 1])) {
        hadCta = true;
        lines.pop();
        blocks[blocks.length - 1] = lines.join('\n');
        continue;
      }
    }
    break;
  }

  /** 5. Nhận diện khung tiêu đề (nhãn + headline + banner lặp) hoặc tiêu đề đơn đầu bài */
  let topLabel = '';
  let headline = '';

  if (
    blocks.length >= 3 &&
    ztteam_isTopLabelBlock(blocks[0]) &&
    !blocks[1].includes('\n') &&
    blocks[1].length <= 180
  ) {
    topLabel = blocks.shift()!;
    headline = blocks.shift()!;
    if (blocks.length >= 1 && ztteam_isBannerBlock(blocks[0])) {
      blocks.shift();
    }
  } else if (
    blocks.length >= 2 &&
    !blocks[0].includes('\n') &&
    blocks[0].length <= 180 &&
    !ztteam_isHashtagBlock(blocks[0])
  ) {
    headline = blocks.shift()!;
  }

  /** 6. Rút gọn thân bài thành teaser ngắn 1–2 câu mở đầu (không lộ kết cục) */
  const { teaser, wasTruncated } = ztteam_buildTeaserFromBody(blocks);

  /** 7. Ghép lại bản caption ngắn gọn tối ưu CTR */
  const out: string[] = [];

  if (leadingLink) {
    out.push(leadingLink);
  }

  if (topLabel && headline) {
    if (leadingLink) {
      out.push(`${topLabel} — ${headline}`);
    } else {
      out.push(topLabel);
      out.push(headline);
    }
  } else if (topLabel) {
    out.push(topLabel);
  } else if (headline) {
    out.push(headline);
  }

  if (teaser) {
    out.push(teaser);
  }

  if (trailingLink) {
    out.push(trailingLink);
  }

  if (wasTruncated || hadCta) {
    out.push(hasLink ? ZTTEAM_LINK_CTA : ZTTEAM_COMMENT_CTA);
  }

  if (hashtags) {
    out.push(hashtags);
  }

  return out.join('\n\n');
}

