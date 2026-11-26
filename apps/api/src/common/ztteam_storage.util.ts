import * as path from 'path';
import * as fs from 'fs';

export function ztteam_getStorageRoot(): string {
  return process.env.STORAGE_PATH || path.join(process.cwd(), 'storage');
}

export function ztteam_getReelsPath(...subpaths: string[]): string {
  return path.join(ztteam_getStorageRoot(), 'reels', ...subpaths);
}

export function ztteam_getImagesPath(...subpaths: string[]): string {
  return path.join(ztteam_getStorageRoot(), 'images', ...subpaths);
}

export function ztteam_getTemplatesPath(...subpaths: string[]): string {
  return path.join(ztteam_getStorageRoot(), 'templates', ...subpaths);
}

export function ztteam_getYoutubePath(...subpaths: string[]): string {
  return path.join(ztteam_getStorageRoot(), 'youtube', ...subpaths);
}

export function ztteam_getVideosPath(...subpaths: string[]): string {
  return path.join(ztteam_getStorageRoot(), 'videos', ...subpaths);
}

export function ztteam_getSourceOriginalsPath(...subpaths: string[]): string {
  return path.join(ztteam_getStorageRoot(), 'images', 'source-originals', ...subpaths);
}

/**
 * ZTTeam: Đánh dấu bài viết lỗi do mất file media trên máy chủ.
 * Các bài mang dấu này không kích hoạt "tạm dừng 5 phút" của Page và không được đưa lại hàng chờ khi bấm "Thử lại".
 */
export const ZTTEAM_MISSING_FILE_MARKER = '[MISSING_FILE]';
export const ZTTEAM_LEGACY_MISSING_FILE_PREFIX = 'File ảnh không tồn tại';

/** Đường dẫn tuyệt đối tới file ảnh của bài viết nếu tồn tại, ngược lại trả về null */
export function ztteam_resolveImageFile(imageId: string, imageUrl?: string | null): string | null {
  const standard = ztteam_getImagesPath(imageId, 'output.png');
  if (fs.existsSync(standard)) return standard;
  if (!imageUrl || imageUrl === 'DELETED') return null;

  let fallback: string;
  if (imageUrl.startsWith('/storage') || imageUrl.startsWith('storage')) {
    fallback = path.join(ztteam_getStorageRoot(), imageUrl.replace(/^\/?storage[/\\]?/, ''));
  } else if (fs.existsSync(imageUrl)) {
    fallback = imageUrl;
  } else {
    fallback = path.join(ztteam_getStorageRoot(), imageUrl.replace(/^[/\\]+/, ''));
  }
  return fs.existsSync(fallback) ? fallback : null;
}

/** Đường dẫn tuyệt đối tới file video của bài viết nếu tồn tại, ngược lại trả về null */
export function ztteam_resolveVideoFile(videoUrl?: string | null): string | null {
  if (!videoUrl || videoUrl === 'DELETED') return null;
  const abs = videoUrl.startsWith('/storage/')
    ? path.join(ztteam_getStorageRoot(), videoUrl.replace(/^\/storage\//, ''))
    : path.join(ztteam_getStorageRoot(), videoUrl.replace(/^[/\\]+/, ''));
  return fs.existsSync(abs) ? abs : null;
}

export function ztteam_getBgmPath(...subpaths: string[]): string {
  return path.join(ztteam_getStorageRoot(), 'bgm', ...subpaths);
}

export function ztteam_ensureStorageDirs(): void {
  const root = ztteam_getStorageRoot();
  const dirs = [
    root,
    path.join(root, 'reels'),
    path.join(root, 'images'),
    path.join(root, 'images', 'source-originals'),
    path.join(root, 'templates'),
    path.join(root, 'youtube'),
    path.join(root, 'videos'),
    path.join(root, 'bgm'),
  ];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  /** Đồng bộ các file nhạc mẫu từ assets/bgm sang storage/bgm nếu chưa tồn tại */
  try {
    const assetsBgmDir = path.join(process.cwd(), 'assets', 'bgm');
    const storageBgmDir = path.join(root, 'bgm');
    if (fs.existsSync(assetsBgmDir)) {
      const files = fs.readdirSync(assetsBgmDir);
      for (const file of files) {
        const dest = path.join(storageBgmDir, file);
        if (!fs.existsSync(dest)) {
          fs.copyFileSync(path.join(assetsBgmDir, file), dest);
        }
      }
    }
  } catch (err) {
    /** Bỏ qua nếu không thể copy */
  }
}
