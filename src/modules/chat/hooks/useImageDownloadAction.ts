import type { ActionMenuItem } from '@/shared/types';
import { useDownloadAction } from '@/modules/chat/hooks/useDownloadAction';

/** Chat images use the shared download action with image-specific menu text. */
export function useImageDownloadAction(src: string | null, filename = 'image.png'): ActionMenuItem {
  return useDownloadAction(src, filename, { key: 'download-image', label: '下载图片', errorMessage: '图片下载失败，请重试。' });
}
