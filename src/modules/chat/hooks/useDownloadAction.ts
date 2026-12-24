import { useRef, useState } from 'react';
import { Download } from 'lucide-react';

import type { ActionMenuItem } from '@/shared/types';

/** Chat image and file reference menus share lazy downloads, duplicate guards and object URL cleanup. */
export function useDownloadAction(source: string | null | (() => Promise<Blob>), filename: string, { key, label, errorMessage }: { key: string; label: string; errorMessage: string }): ActionMenuItem {
  // Share busy state with the next menu opening and reject duplicate in-flight saves.
  const [downloading, setDownloading] = useState(false);
  const pending = useRef(false);
  return {
    key, label, icon: Download, disabled: !source || downloading,
    onSelect: async () => {
      if (!source || pending.current) return;
      pending.current = true;
      setDownloading(true);
      let temporaryUrl: string | undefined;
      try {
        let href: string;
        if (typeof source === 'function') {
          temporaryUrl = URL.createObjectURL(await source());
          href = temporaryUrl;
        } else if (/^https?:/i.test(source)) {
          const response = await fetch(source);
          if (!response.ok) throw new Error(errorMessage);
          temporaryUrl = URL.createObjectURL(await response.blob());
          href = temporaryUrl;
        } else {
          href = source;
        }
        const anchor = document.createElement('a');
        anchor.href = href;
        anchor.download = filename;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
      } catch {
        throw new Error(errorMessage);
      } finally {
        pending.current = false;
        setDownloading(false);
        if (temporaryUrl) window.setTimeout(() => URL.revokeObjectURL(temporaryUrl!), 1000);
      }
    },
  };
}
