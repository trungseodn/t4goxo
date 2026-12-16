/**
 * ZTTeam: Chọn Fanpage nhận bài mới cào về.
 * Ưu tiên Page có ít bài đang chờ đăng nhất, để Page mới hoặc Page ít bài được bù cho tới khi hàng chờ các Page bằng nhau.
 * Khi số bài chờ bằng nhau thì chọn Page lâu nhất chưa được giao bài (xoay vòng như cũ).
 */
export interface ZTTeamPageLoad {
  pageId: string;
  /** Số bài chưa đăng và không lỗi của Page */
  queued: number;
  /** Thời điểm Page được giao bài gần nhất (ms), 0 nếu chưa từng có bài */
  lastAssignedAt: number;
}

export function ztteam_pickLeastLoadedPage(loads: ZTTeamPageLoad[]): string | null {
  if (loads.length === 0) return null;
  const sorted = [...loads].sort((a, b) => a.queued - b.queued || a.lastAssignedAt - b.lastAssignedAt);
  return sorted[0].pageId;
}
