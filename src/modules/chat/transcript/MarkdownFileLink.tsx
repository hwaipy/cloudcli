import type { ReactNode } from 'react';
import { Copy, FileText, FolderOpen } from 'lucide-react';

import { api } from '@/shared/api';
import { copyTextToClipboard } from '@/shared/utils';
import { useAppContextMenu } from '@/shared/ui';
import { useDownloadAction } from '@/modules/chat/hooks/useDownloadAction';
import { useMarkdownWorkspaceProjectId } from '@/modules/chat/context/MarkdownWorkspaceContext';

/** Markdown file references keep editor navigation and offer authenticated raw-byte downloads on demand. */
export function MarkdownFileLink({ href, filePath, title, directory, onOpen, children }: {
  href: string;
  filePath: string;
  title?: string;
  directory: boolean;
  onOpen: () => void;
  children: ReactNode;
}) {
  const projectId = useMarkdownWorkspaceProjectId();
  const openContextMenu = useAppContextMenu();
  const workspacePath = filePath.replace(/^file:\/\//, '').replace(/^\.\//, '');
  const filename = workspacePath.split(/[\\/]/).pop() || 'download';
  const downloadAction = useDownloadAction(projectId && !directory ? async () => {
    const response = await api.readFileBlob(projectId, workspacePath);
    if (!response.ok) throw new Error('文件下载失败，请重试。');
    return response.blob();
  } : null, filename, { key: 'download-file', label: '下载文件', errorMessage: '文件下载失败，请重试。' });

  return <a
    href={href}
    title={title}
    className="cursor-pointer text-blue-600 hover:underline dark:text-blue-400"
    onClick={event => { event.preventDefault(); onOpen(); }}
    onContextMenu={event => openContextMenu(event, [
      { key: 'open-file', label: directory ? '打开文件夹' : '打开文件', icon: directory ? FolderOpen : FileText, onSelect: onOpen },
      ...directory ? [] : [downloadAction],
      { key: 'copy-path', label: '复制路径', icon: Copy, onSelect: async () => {
        if (!await copyTextToClipboard(filePath)) throw new Error('无法复制，请检查浏览器剪贴板权限。');
      } },
    ])}
  >{children}</a>;
}
