/**
 * ZTTeam: Định dạng caption trước khi gửi lên Facebook cho dễ đọc, tự nhiên hơn.
 *
 * ai_caption trong DB giữ nguyên cấu trúc để dựng video (nhãn, headline, banner, thân bài có [[...]], kết, hashtag).
 * Khi đăng, ta chỉ đổi bản gửi Facebook:
 *  - Bỏ ký hiệu tô sáng [[...]].
 *  - Bỏ dòng "banner" (vd "VIETNAM 1968 Cold Case — ...") vì nó lặp lại nhãn và headline ngay phía trên.
 *  - Chia đoạn thân bài dài thành các đoạn ngắn 2–3 câu.
 */

const ZTTEAM_MAX_SENTENCES_PER_PARAGRAPH = 3;
const ZTTEAM_LONG_PARAGRAPH_CHARS = 350;

export function ztteam_stripHighlightMarkers(text: string): string {
  return (text || '').replace(/\[\[([\s\S]*?)\]\]/g, '$1').replace(/\[\[|\]\]/g, '');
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

function ztteam_splitLongParagraph(block: string): string[] {
  const b = block.trim();
  if (b.length <= ZTTEAM_LONG_PARAGRAPH_CHARS || b.includes('\n')) return [b];
  const sentences = b.split(/(?<=[.!?…]["”']?)\s+(?=["“'(]?[A-Z0-9])/).filter((s) => s.trim());
  if (sentences.length <= ZTTEAM_MAX_SENTENCES_PER_PARAGRAPH) return [b];
  const out: string[] = [];
  for (let i = 0; i < sentences.length; i += ZTTEAM_MAX_SENTENCES_PER_PARAGRAPH) {
    out.push(sentences.slice(i, i + ZTTEAM_MAX_SENTENCES_PER_PARAGRAPH).join(' '));
  }
  return out;
}

export function ztteam_formatFbCaption(text: string): string {
  const cleaned = ztteam_stripHighlightMarkers(text).replace(/\r\n/g, '\n').trim();
  if (!cleaned) return '';
  const blocks = cleaned.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);

  /** Chỉ bỏ banner khi caption đúng khuôn: [link?] nhãn → headline → banner. Tránh xoá nhầm nội dung bài khác. */
  let start = 0;
  if (blocks[0] && /^[^\n]*https?:\/\/\S+$/.test(blocks[0]) && blocks[0].length < 300) start = 1;
  const labelIdx = start;
  const bannerIdx = start + 2;
  if (
    blocks.length > bannerIdx + 1 &&
    ztteam_isTopLabelBlock(blocks[labelIdx]) &&
    ztteam_isBannerBlock(blocks[bannerIdx])
  ) {
    blocks.splice(bannerIdx, 1);
  }

  return blocks.flatMap(ztteam_splitLongParagraph).join('\n\n');
}
