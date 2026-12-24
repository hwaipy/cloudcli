import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';
import { Eye, X } from 'lucide-react';

import { useImageDownloadAction } from '@/modules/chat/hooks/useImageDownloadAction';
import { useAppContextMenu } from '@/shared/ui';
import { getHubResourceBackend } from '@/shared/utils';
import { api } from '@/shared/api';
import type { ChatImage } from '@/shared/types';

type ChatMessageImagesProps = {
  images: ChatImage[];
  projectId?: string | null;
};

/**
 * Resolves one chat image to a displayable src. Inline data URLs are used
 * directly; path-based attachments are fetched as blobs (a bare <img src>
 * cannot carry the auth header) — first from the global assets route
 * (`~/.cloudcli/assets`), then from the project files route as a fallback for
 * sessions recorded before attachments moved to the global store.
 */
function useChatImageSrc(image: ChatImage, projectId?: string | null, visible = true): { src: string | null; failed: boolean } {
  const [src, setSrc] = useState<string | null>(image.data || null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (image.data) {
      // eslint-disable-next-line react/set-state-in-effect -- Authenticated blob URLs belong to this committed effect and are revoked by its cleanup.
      setSrc(image.data);
      setFailed(false);
      return;
    }

    if(!visible)return;
    const imagePath = image.path;
    if (!imagePath && !image.historyAsset) {
      setSrc(null);
      setFailed(true);
      return;
    }

    const filename = (imagePath || '').split(/[\\/]/).pop() || '';
    let objectUrl: string | null = null;
    const controller = new AbortController();

    const candidateRequests: Array<() => Promise<Response>> = [
      ...(image.historyAsset ? [() => api.providers.historyAsset(image.historyAsset!, {signal:controller.signal})] : []),
      () => api.assets.image(filename, { signal: controller.signal, hubBackendId: getHubResourceBackend('project', projectId) ?? undefined }),
      ...(projectId
        ? [() => api.readFileBlob(projectId, imagePath!, { signal: controller.signal })]
        : []),
    ];

    const load = async () => {
      setFailed(false);
      for (const requestCandidate of candidateRequests) {
        try {
          const response = await requestCandidate();
          if (!response.ok) {
            continue;
          }
          const blob = await response.blob();
          objectUrl = URL.createObjectURL(blob);
          setSrc(objectUrl);
          return;
        } catch (error) {
          if (error instanceof Error && error.name === 'AbortError') {
            return;
          }
        }
      }
      setSrc(null);
      setFailed(true);
    };

    void load();

    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [image.data, image.path, image.historyAsset, projectId, visible]);

  return { src, failed };
}

/**
 * Fullscreen image overlay in the claude.ai style: dark backdrop, centered
 * image, closes on backdrop click, close button, or Escape.
 *
 * Used by chat's ChatMessageImages and ComposerAttachment to expand a
 * thumbnail to full size.
 */
export function ImageLightbox({ src, alt, filename, onClose }: { src: string; alt: string; filename?: string; onClose: () => void }) {
  const openContextMenu = useAppContextMenu();
  const downloadAction = useImageDownloadAction(src, filename);
  const { t } = useTranslation();
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={alt}
    >
      <button
        type="button"
        onClick={onClose}
        aria-label={t('chat:misc.closeImagePreview')}
        className="absolute right-4 top-4 rounded-full bg-white/10 p-2 text-white transition-colors hover:bg-white/20"
      >
        <X className="h-5 w-5" />
      </button>
      <img
        src={src}
        alt={alt}
        onContextMenu={event => openContextMenu(event, [downloadAction])}
        onClick={(event) => event.stopPropagation()}
        className="max-h-[90vh] max-w-[92vw] rounded-lg object-contain shadow-2xl"
      />
    </div>,
    document.body,
  );
}

function ChatMessageImage({ image, projectId }: { image: ChatImage; projectId?: string | null }) {
  const openContextMenu = useAppContextMenu();
  const { t } = useTranslation();
  const imageRef=useRef<HTMLDivElement>(null);
  // Complete text layouts keep every thumbnail slot mounted; network image
  // reads still wait until that slot approaches the viewport.
  const [visible,setVisible]=useState(typeof IntersectionObserver==='undefined');
  useEffect(()=>{
    const node=imageRef.current;if(!node||visible)return;
    const observer=new IntersectionObserver(entries=>{if(entries.some(entry=>entry.isIntersecting)){setVisible(true);observer.disconnect();}},{rootMargin:'300px'});
    observer.observe(node);return()=>observer.disconnect();
  },[visible]);
  const { src, failed } = useChatImageSrc(image, projectId, visible);
  const [expanded, setExpanded] = useState(false);
  const alt = image.name || 'Attached image';
  const downloadAction = useImageDownloadAction(src, image.name);

  if (failed) {
    return (
      <div ref={imageRef} className="flex h-28 w-28 items-center justify-center rounded-xl border border-border/50 bg-muted px-2 text-center text-[10px] text-muted-foreground">
        {alt}
      </div>
    );
  }

  if (!src) {
    return <div ref={imageRef} className="h-28 w-28 animate-pulse rounded-xl border border-border/50 bg-muted" />;
  }

  return (
    <div ref={imageRef}>
      <button
        type="button"
        onContextMenu={(event) => openContextMenu(event, [
          { icon: Eye, key: 'preview', label: '查看大图', onSelect: () => setExpanded(true) },
          downloadAction,
        ])}
        onClick={() => setExpanded(true)}
        aria-label={t('chat:misc.expandImage', { name: alt })}
        className="block h-28 w-28 overflow-hidden rounded-xl border border-border/50 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/60"
      >
        <img
          src={src}
          alt={alt}
          className="h-full w-full cursor-zoom-in object-cover transition-transform duration-200 hover:scale-105"
        />
      </button>
      {expanded && <ImageLightbox src={src} filename={image.name} alt={alt} onClose={() => setExpanded(false)} />}
    </div>
  );
}

/**
 * Image attachments for a user turn, rendered claude.ai-style: standalone
 * rounded square cards shown above the message bubble. Each thumbnail
 * expands to a fullscreen lightbox on click.
 *
 * Rendered by chat's MessageComponent for the images attached to a user turn.
 */
export default function ChatMessageImages({ images, projectId }: ChatMessageImagesProps) {
  if (!images || images.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-wrap justify-end gap-2">
      {images.map((image, index) => (
        <ChatMessageImage key={image.path || image.name || index} image={image} projectId={projectId} />
      ))}
    </div>
  );
}
