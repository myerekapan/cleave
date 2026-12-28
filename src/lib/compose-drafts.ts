import type { Attachment } from '@/types/gmail';
import type { GmailDraft, ThreadMessage } from '@/lib/gmail';
import type { Recipient } from '@/lib/recipients';

/** Everything needed to reopen a compose pane exactly as the user left it. */
export interface ComposeDraft {
  to: Recipient[];
  cc: Recipient[];
  bcc: Recipient[];
  subject: string;
  html: string;
  attachments: File[];
  forwardedAttachments: Attachment[];
  quotePreviewHtml: string | null;
  quoteSendHtml: string | null;
  replyTarget: ThreadMessage | null;
  /** The Gmail draft being edited, if any. */
  gmailDraft: GmailDraft | null;
  /** False when the pane closed before the original message finished loading. */
  initialized: boolean;
}

// Memory only: Cleave never writes email content to storage.
const drafts = new Map<string, ComposeDraft>();

export function draftKey(
  userEmail: string | undefined,
  mode: string,
  threadId: string | undefined,
  replyAll: boolean,
): string {
  return [userEmail ?? '', mode, threadId ?? '', mode === 'reply' && !replyAll ? 'single' : ''].join('|');
}

export const getDraft = (key: string) => drafts.get(key);
export const saveDraft = (key: string, draft: ComposeDraft) => { drafts.set(key, draft); };
export const deleteDraft = (key: string) => { drafts.delete(key); };

if (typeof window !== 'undefined') {
  // Drafts don't survive a reload, so let the browser ask first
  window.addEventListener('beforeunload', (e) => {
    if (drafts.size > 0) e.preventDefault();
  });
}
