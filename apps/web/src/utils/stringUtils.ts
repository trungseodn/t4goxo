export const ztteam_decodeHtmlEntity = (str: string | null | undefined): string => {
  if (!str) return '';
  try {
    const textarea = document.createElement('textarea');
    textarea.innerHTML = str;
    return textarea.value;
  } catch (e) {
    return str;
  }
};

/**
 * Bỏ ký hiệu tô sáng [[...]] khỏi caption trước khi hiển thị hoặc sao chép.
 * Trong database vẫn giữ ký hiệu vì video cần nó để tô sáng câu; Facebook cũng nhận bản đã làm sạch.
 */
export const ztteam_cleanCaption = (text: string | null | undefined): string =>
  (text || '').replace(/\[\[([\s\S]*?)\]\]/g, '$1').replace(/\[\[|\]\]/g, '');
