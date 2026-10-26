// Shared by the Worker (category counts) and the frontend (filtering/icons) so the
// numbers on the type cards always match the list they filter.

export type FileCategory = 'all' | 'folder' | 'image' | 'document' | 'video' | 'audio' | 'archive' | 'other';
export type FileKind = 'image' | 'video' | 'audio' | 'archive' | 'document' | 'file';
export type FileCategoryCounts = Record<FileCategory, number>;

// Content categories can be listed across the whole drive. Folders ("folder") and
// the unfiltered view ("all") stay scoped to the folder the user is browsing.
export const RECURSIVE_FILE_CATEGORIES = ['image', 'document', 'video', 'audio', 'archive', 'other'] as const;
export type RecursiveFileCategory = (typeof RECURSIVE_FILE_CATEGORIES)[number];

export function isRecursiveFileCategory(value: unknown): value is RecursiveFileCategory {
  return typeof value === 'string' && (RECURSIVE_FILE_CATEGORIES as readonly string[]).includes(value);
}

const EXTENSIONS: Record<Exclude<FileKind, 'file'>, string[]> = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'tif', 'tiff', 'heic'],
  video: ['mp4', 'm4v', 'mov', 'webm', 'ogv', 'mkv', 'avi', 'mpeg', 'mpg', '3gp'],
  audio: ['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus', 'wma'],
  archive: ['zip', '7z', 'rar', 'gz', 'tar', 'bz2', 'xz', 'tgz'],
  document: ['txt', 'md', 'pdf', 'doc', 'docx', 'odt', 'rtf', 'csv', 'tsv', 'json', 'xml', 'yaml', 'yml', 'log', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'odp'],
};

export function emptyFileCategoryCounts(): FileCategoryCounts {
  return { all: 0, folder: 0, image: 0, document: 0, video: 0, audio: 0, archive: 0, other: 0 };
}

export function fileKindOf(name: string): FileKind {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  for (const [kind, extensions] of Object.entries(EXTENSIONS) as Array<[Exclude<FileKind, 'file'>, string[]]>) {
    if (extensions.includes(ext)) return kind;
  }
  return 'file';
}

export function fileCategoryOf(file: { name: string; contentType?: string | null; isFolder: boolean }): Exclude<FileCategory, 'all'> {
  if (file.isFolder) return 'folder';
  const contentType = (file.contentType ?? '').toLowerCase();
  if (contentType.startsWith('image/')) return 'image';
  if (contentType.startsWith('video/')) return 'video';
  if (contentType.startsWith('audio/')) return 'audio';
  if (contentType.startsWith('text/') || contentType === 'application/pdf' || /spreadsheet|wordprocessing|presentation|msword|ms-excel|ms-powerpoint|json|xml/.test(contentType)) return 'document';
  const kind = fileKindOf(file.name);
  return kind === 'file' ? 'other' : kind;
}
