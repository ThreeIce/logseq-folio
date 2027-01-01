import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';

export interface NodeRefTarget {
  readonly uuid: string;
  readonly isPage: boolean;
  readonly title?: string;
  readonly pageTitle?: string;
}

export type OpenNodeRefHandler = (
  target: NodeRefTarget,
  options: { readonly shiftKey: boolean },
) => void;

export async function openLogseqNodeRef(
  sdk: Pick<ILSPluginUser, 'App' | 'Editor'>,
  target: NodeRefTarget,
  options: { readonly shiftKey: boolean; readonly onCloseUi?: () => void },
): Promise<void> {
  if (options.shiftKey) {
    try {
      if (typeof sdk.Editor?.openInRightSidebar === 'function') {
        await sdk.Editor.openInRightSidebar(target.uuid);
      }
    } catch {
      return;
    }
    return;
  }

  options.onCloseUi?.();

  if (target.isPage) {
    try {
      if (typeof sdk.App?.pushState === 'function') {
        await sdk.App.pushState('page', { name: target.uuid || target.title || '' });
      }
    } catch {
      return;
    }
    return;
  }

  let scrolled = false;
  if (target.pageTitle && typeof sdk.Editor?.scrollToBlockInPage === 'function') {
    try {
      await sdk.Editor.scrollToBlockInPage(target.pageTitle, target.uuid);
      scrolled = true;
    } catch {
      scrolled = false;
    }
  }

  if (!scrolled) {
    try {
      if (typeof sdk.App?.pushState === 'function') {
        await sdk.App.pushState('page', { name: target.uuid });
      }
    } catch {
      return;
    }
  }
}
