/**
 * ZTTeam: Chế độ cào sâu - quét các trang danh sách cũ (/page/N) của nguồn để lấy bài cũ khi trang đầu đã cào hết.
 * Mỗi lượt luôn xem trang 1 (bài mới) rồi đi tiếp từ trang đã dừng lần trước (con trỏ), để không phải tải lại từ đầu.
 */
export const ZTTEAM_DEEP_SCAN_DEFAULT_PAGES = 100;
export const ZTTEAM_DEEP_SCAN_MAX_PAGES = 1000;
/** Số trang danh sách tối đa quét trong một lượt cào, phần còn lại để lượt sau */
export const ZTTEAM_DEEP_SCAN_PAGES_PER_CYCLE = 25;

/** Số trang quét sâu tối đa của nguồn: mặc định 100, giới hạn 1-1000 */
export function ztteam_normalizeMaxScanPages(value: unknown): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n <= 0) return ZTTEAM_DEEP_SCAN_DEFAULT_PAGES;
  return Math.min(ZTTEAM_DEEP_SCAN_MAX_PAGES, n);
}

/** Danh sách trang cần quét lượt này: trang 1, rồi từ con trỏ trở đi tối đa perCycle trang và không vượt maxPages */
export function ztteam_planScanPages(cursor: unknown, maxPages: number, perCycle = ZTTEAM_DEEP_SCAN_PAGES_PER_CYCLE): number[] {
  const pages = [1];
  if (maxPages < 2) return pages;
  let start = Math.floor(Number(cursor));
  if (!Number.isFinite(start) || start < 2 || start > maxPages) start = 2;
  for (let p = start; p <= maxPages && pages.length <= perCycle; p++) pages.push(p);
  return pages;
}
