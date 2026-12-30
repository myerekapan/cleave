'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ParsedEmail, Attachment } from '@/types/gmail';
import { sendMessage, getThreadDraft, updateDraft, sendDraft, type GmailDraft, getThreadMessages, getAttachmentBytes, type ThreadMessage } from '@/lib/gmail';
import { getAccessToken } from '@/lib/gmail-token';
import { parseRecipientHeader, type Recipient } from '@/lib/recipients';
import { draftKey, getDraft, saveDraft, deleteDraft, type ComposeDraft } from '@/lib/compose-drafts';
import { sanitizeEmailHtml } from '@/lib/sanitize';
import { offerUndo } from '@/lib/undo';
import { getContactIndex, rankContacts, recordSentRecipients, type ContactEntry } from '@/lib/contacts';
import { Minimize2, X, Send, Paperclip } from 'lucide-react';

const MAX_ATTACHMENTS_BYTES = 25 * 1024 * 1024;

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
import { toast } from 'sonner';

export interface ComposeState {
  /** 'draft' edits the Gmail draft in `email`'s thread */
  mode: 'new' | 'reply' | 'forward' | 'draft';
  email?: ParsedEmail;
  /** Index into the thread messages array — reply to this specific message */
  replyToIndex?: number;
  /** When mode === 'reply', include original To/Cc as Cc (default false). */
  replyAll?: boolean;
  /** Set when undo reopens a discarded message, so the pane remounts with the restored draft. */
  restoreId?: number;
}

/** React key for a pane: a different message or a restored draft needs a fresh one. */
export function composeKey(state: ComposeState): string {
  return [state.mode, state.email?.threadId ?? '', !!state.replyAll, state.restoreId ?? 0].join(':');
}

interface ComposePaneProps extends ComposeState {
  userEmail?: string;
  /** Pre-loaded thread messages — avoids re-fetching when compose is inline */
  messages?: ThreadMessage[];
  /** When true, renders inline (no fixed positioning) */
  inline?: boolean;
  onClose: () => void;
  /** Called after a message is successfully sent — use to refetch thread */
  onSent?: () => void;
}

/* ---------- recipient helpers ---------- */

function dedup(recipients: Recipient[]): Recipient[] {
  const seen = new Set<string>();
  return recipients.filter((r) => {
    const key = r.email.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function excludeSelf(recipients: Recipient[], userEmail?: string): Recipient[] {
  if (!userEmail) return recipients;
  const me = userEmail.toLowerCase();
  return recipients.filter((r) => r.email.toLowerCase() !== me);
}

function chipLabel(r: Recipient): string {
  if (r.name === r.email.split('@')[0]) return r.email;
  return r.name;
}

/* ---------- subject helpers ---------- */

function initialSubject(mode: string, email?: ParsedEmail) {
  if (!email) return '';
  if (mode === 'reply') return email.subject.startsWith('Re:') ? email.subject : `Re: ${email.subject}`;
  if (mode === 'forward') return email.subject.startsWith('Fwd:') ? email.subject : `Fwd: ${email.subject}`;
  return '';
}

/* ---------- body helpers ---------- */

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Build the attribution + body for the quoted reply. Returns { attr, body } separately
 *  so the local preview can render them, and the send-time HTML can wrap them in gmail_quote. */
function buildQuoteParts(email: ParsedEmail, lastMsg: ThreadMessage) {
  const body = lastMsg.body.html
    ?? `<pre style="white-space:pre-wrap;font-family:inherit;margin:0">${escapeHtml(lastMsg.body.text ?? '')}</pre>`;
  const attr = `On ${escapeHtml(email.date)}, ${escapeHtml(email.fromName)} &lt;${escapeHtml(email.fromEmail)}&gt; wrote:`;
  return { attr, body };
}

/** For local preview inside compose */
function buildQuotePreviewHtml(attr: string, body: string) {
  return `<div style="margin-bottom:8px;font-size:11px;color:var(--text-muted)">${attr}</div>${sanitizeEmailHtml(body)}`;
}

/** For the actual sent email — uses gmail_quote class so Gmail auto-hides it */
function buildQuoteSendHtml(attr: string, body: string) {
  return [
    '<div class="gmail_quote">',
    `<div dir="ltr" class="gmail_attr">${attr}<br></div>`,
    '<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">',
    body,
    '</blockquote>',
    '</div>',
  ].join('');
}

function buildForwardEditorHtml(messages: ThreadMessage[], subject: string) {
  const parts = messages.map((msg) => {
    const body = msg.body.html
      ?? `<pre style="white-space:pre-wrap;font-family:inherit;margin:0">${escapeHtml(msg.body.text ?? '')}</pre>`;
    const lines = [
      '<div style="color:#555;padding-top:10px;margin-top:10px;border-top:1px solid #ddd;font-size:13px">',
      '<b>---------- Forwarded message ---------</b><br>',
      `<b>From:</b> ${escapeHtml(msg.fromName)} &lt;${escapeHtml(msg.fromEmail)}&gt;<br>`,
      `<b>Date:</b> ${escapeHtml(msg.date)}<br>`,
      `<b>Subject:</b> ${escapeHtml(subject)}<br>`,
      `<b>To:</b> ${escapeHtml(msg.to)}`,
    ];
    if (msg.cc) {
      lines.push(`<br><b>Cc:</b> ${escapeHtml(msg.cc)}`);
    }
    lines.push('</div>', '<div style="padding-top:8px">', body, '</div>');
    return lines.join('');
  });
  return `<div><br></div>${parts.join('')}`;
}

/* ---------- RecipientInput ---------- */

function RecipientInput({
  label,
  recipients,
  onChange,
  onMoveRecipient,
  moveLabel,
  userEmail,
  inputRef: givenInputRef,
}: {
  label: string;
  recipients: Recipient[];
  onChange: (r: Recipient[]) => void;
  /** Called when a chip is clicked — moves it to another field */
  onMoveRecipient?: (r: Recipient, index: number) => void;
  /** Tooltip for move action (e.g. "Move to Cc") */
  moveLabel?: string;
  /** User's own email, for reading the contact index */
  userEmail?: string;
  inputRef?: React.RefObject<HTMLInputElement | null>;
}) {
  const [inputValue, setInputValue] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const ownInputRef = useRef<HTMLInputElement>(null);
  const inputRef = givenInputRef ?? ownInputRef;

  const selectedEmailSet = useMemo(
    () => new Set(recipients.map((r) => r.email.toLowerCase())),
    [recipients],
  );

  const suggestions = useMemo<ContactEntry[]>(() => {
    if (!userEmail || !inputValue.trim()) return [];
    const index = getContactIndex(userEmail);
    return rankContacts(index, inputValue).filter(
      (c) => !selectedEmailSet.has(c.email),
    );
  }, [inputValue, userEmail, selectedEmailSet]);

  useEffect(() => {
    setHighlightedIndex(0);
    setDropdownOpen(suggestions.length > 0);
  }, [suggestions]);

  function addRecipient(rawOrRecipient: string | Recipient) {
    const next: Recipient = typeof rawOrRecipient === 'string'
      ? { name: rawOrRecipient.trim().split('@')[0], email: rawOrRecipient.trim() }
      : rawOrRecipient;
    if (!next.email) return;
    if (selectedEmailSet.has(next.email.toLowerCase())) {
      setInputValue('');
      setDropdownOpen(false);
      return;
    }
    onChange([...recipients, next]);
    setInputValue('');
    setDropdownOpen(false);
  }

  function removeRecipient(index: number) {
    onChange(recipients.filter((_, i) => i !== index));
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    const hasSuggestions = dropdownOpen && suggestions.length > 0;

    if (hasSuggestions && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      setHighlightedIndex((i) => (i + delta + suggestions.length) % suggestions.length);
      return;
    }

    if (e.key === 'Escape' && dropdownOpen) {
      e.stopPropagation();
      setDropdownOpen(false);
      return;
    }

    if (e.key === 'Enter' || e.key === 'Tab' || e.key === ',') {
      if (hasSuggestions && (e.key === 'Enter' || e.key === 'Tab')) {
        e.preventDefault();
        const pick = suggestions[highlightedIndex];
        if (pick) {
          addRecipient({ name: pick.name, email: pick.email });
          return;
        }
      }
      if (inputValue.trim()) {
        e.preventDefault();
        addRecipient(inputValue);
      }
      return;
    }

    if (e.key === 'Backspace' && !inputValue && recipients.length > 0) {
      removeRecipient(recipients.length - 1);
    }
  }

  function handleBlur() {
    // Delay so a click on a suggestion can fire before the dropdown disappears.
    window.setTimeout(() => {
      setDropdownOpen(false);
      if (inputValue.trim()) addRecipient(inputValue);
    }, 120);
  }

  return (
    <div
      className="field-row flex items-start gap-2 px-4 py-2 relative"
      style={{ borderBottom: '1px solid var(--border-subtle)' }}
      onClick={() => inputRef.current?.focus()}
    >
      <span style={{
        fontFamily: 'var(--font-mono)',
        fontSize: '11px',
        color: 'var(--text-muted)',
        width: '32px',
        flexShrink: 0,
        paddingTop: '3px',
      }}>
        {label}
      </span>
      <div className="flex flex-wrap items-center gap-1 flex-1 min-w-0 relative">
        {recipients.map((r, i) => (
          <span
            key={i}
            className="flex items-center gap-1"
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: '11px',
              color: 'var(--text-secondary)',
              background: 'var(--bg-elevated)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '4px',
              padding: '1px 6px',
              whiteSpace: 'nowrap',
              cursor: onMoveRecipient ? 'pointer' : 'default',
            }}
            title={moveLabel}
            onClick={(e) => {
              e.stopPropagation();
              if (onMoveRecipient) {
                onMoveRecipient(r, i);
              }
            }}
          >
            {chipLabel(r)}
            <button
              onClick={(e) => { e.stopPropagation(); removeRecipient(i); }}
              aria-label={`Remove ${r.email}`}
              style={{
                background: 'none',
                border: 'none',
                cursor: 'pointer',
                padding: 0,
                color: 'var(--text-muted)',
                fontSize: '12px',
                lineHeight: 1,
              }}
            >
              &times;
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          type="text"
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={handleBlur}
          onFocus={() => { if (suggestions.length > 0) setDropdownOpen(true); }}
          placeholder={recipients.length === 0 ? 'recipient@example.com' : ''}
          aria-label={label}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          data-1p-ignore="true"
          data-lpignore="true"
          data-form-type="other"
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: '12px',
            color: 'var(--text-primary)',
            background: 'transparent',
            outline: 'none',
            border: 'none',
            flex: 1,
            minWidth: '120px',
          }}
        />
        {dropdownOpen && suggestions.length > 0 && (
          <div
            style={{
              position: 'absolute',
              top: '100%',
              left: 0,
              right: 0,
              marginTop: '4px',
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-default)',
              borderRadius: '4px',
              boxShadow: '0 4px 20px rgba(0,0,0,0.15)',
              zIndex: 60,
              maxHeight: '240px',
              overflowY: 'auto',
            }}
            onMouseDown={(e) => e.preventDefault()}
          >
            {suggestions.map((c, i) => (
              <div
                key={c.email}
                onMouseEnter={() => setHighlightedIndex(i)}
                onClick={(e) => {
                  e.stopPropagation();
                  addRecipient({ name: c.name, email: c.email });
                }}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  padding: '6px 10px',
                  cursor: 'pointer',
                  background: i === highlightedIndex ? 'var(--bg-elevated)' : 'transparent',
                  borderBottom: i === suggestions.length - 1 ? 'none' : '1px solid var(--border-subtle)',
                }}
              >
                <span style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '11px',
                  color: 'var(--text-primary)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}>
                  {c.name}
                </span>
                <span style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '11px',
                  color: 'var(--text-muted)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}>
                  {c.email}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------- ComposePane ---------- */

export function ComposePane({ mode, email, userEmail, messages: preloadedMessages, replyToIndex, replyAll = false, inline, onClose, onSent }: ComposePaneProps) {
  const [key] = useState(() => draftKey(userEmail, mode, email?.threadId, replyAll));
  const [draft] = useState(() => getDraft(key));
  const [toRecipients, setToRecipients] = useState<Recipient[]>(draft?.to ?? []);
  const [ccRecipients, setCcRecipients] = useState<Recipient[]>(draft?.cc ?? []);
  const [bccRecipients, setBccRecipients] = useState<Recipient[]>(draft?.bcc ?? []);
  const [subject, setSubject] = useState(() => draft?.subject ?? initialSubject(mode, email));
  const [sending, setSending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [initialized, setInitialized] = useState(draft?.initialized ?? false);
  const [quotePreviewHtml, setQuotePreviewHtml] = useState<string | null>(draft?.quotePreviewHtml ?? null);
  const [quoteSendHtml, setQuoteSendHtml] = useState<string | null>(draft?.quoteSendHtml ?? null);
  const [quoteExpanded, setQuoteExpanded] = useState(false);
  const [attachments, setAttachments] = useState<File[]>(draft?.attachments ?? []);
  /** Files from the original message; downloaded when sending. */
  const [forwardedAttachments, setForwardedAttachments] = useState<Attachment[]>(draft?.forwardedAttachments ?? []);
  const [isDragging, setIsDragging] = useState(false);
  const paneRef = useRef<HTMLDivElement>(null);
  const toInputRef = useRef<HTMLInputElement>(null);
  const editableRef = useRef<HTMLDivElement>(null);
  const replyTargetRef = useRef<ThreadMessage | null>(draft?.replyTarget ?? null);
  const gmailDraftRef = useRef<GmailDraft | null>(draft?.gmailDraft ?? null);
  const editorHtmlRef = useRef(draft?.html ?? '');
  const dirtyRef = useRef(!!draft);
  const mountedRef = useRef(true);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragCounterRef = useRef(0);

  // Keep the draft current while the user works, so closing the pane in any way
  // (Esc, opening another email, switching section) never loses it.
  function persistDraft() {
    if (dirtyRef.current) saveDraft(key, currentDraft());
  }

  function currentDraft(): ComposeDraft {
    return {
      to: toRecipients,
      cc: ccRecipients,
      bcc: bccRecipients,
      subject,
      html: editorHtmlRef.current,
      attachments,
      forwardedAttachments,
      quotePreviewHtml,
      quoteSendHtml,
      replyTarget: replyTargetRef.current,
      gmailDraft: gmailDraftRef.current,
      initialized,
    };
  }

  function dropDraft() {
    dirtyRef.current = false;
    deleteDraft(key);
  }

  function discard() {
    const discarded = dirtyRef.current ? currentDraft() : null;
    dropDraft();
    onClose();
    if (!discarded) return;
    const restore = async () => {
      if (getDraft(key)) {
        offerUndo('finish or discard the newer message first', restore);
        return;
      }
      saveDraft(key, discarded);
      const state: ComposeState = { mode, email, replyAll, restoreId: Date.now() };
      window.dispatchEvent(new CustomEvent('cleave:compose', { detail: state }));
    };
    offerUndo('message discarded', restore);
  }

  /** Wraps a setter used for user edits, so the pane counts as a draft from then on. */
  function edit<T>(set: (value: T) => void) {
    return (value: T) => { dirtyRef.current = true; set(value); };
  }

  useEffect(persistDraft);

  useEffect(() => {
    mountedRef.current = true;
    if (draft) {
      toast.dismiss('draft-kept');
      setEditorHtml(draft.html);
    } else if (mode === 'new') {
      toInputRef.current?.focus();
    } else {
      // Hold the focus until the original has loaded, so early typing isn't taken as shortcuts
      paneRef.current?.focus({ preventScroll: true });
    }
    if (inline) paneRef.current?.scrollIntoView({ block: 'nearest' });
    return () => {
      mountedRef.current = false;
      if (dirtyRef.current) toast('draft kept, open it again to continue', { id: 'draft-kept' });
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function addFiles(incoming: File[]) {
    if (incoming.length === 0) return;
    const existingBytes = [...attachments, ...forwardedAttachments].reduce((acc, f) => acc + f.size, 0);
    const incomingBytes = incoming.reduce((acc, f) => acc + f.size, 0);
    if (existingBytes + incomingBytes > MAX_ATTACHMENTS_BYTES) {
      toast.error('attachments exceed 25MB limit');
      return;
    }
    dirtyRef.current = true;
    setAttachments((prev) => [...prev, ...incoming]);
  }

  function removeAttachment(index: number) {
    dirtyRef.current = true;
    setAttachments((prev) => prev.filter((_, i) => i !== index));
  }

  function removeForwardedAttachment(index: number) {
    dirtyRef.current = true;
    setForwardedAttachments((prev) => prev.filter((_, i) => i !== index));
  }

  function setEditorHtml(html: string) {
    requestAnimationFrame(() => {
      if (!editableRef.current) return;
      editableRef.current.innerHTML = sanitizeEmailHtml(html);
      editorHtmlRef.current = editableRef.current.innerHTML;
      // Place cursor at the very start
      const sel = window.getSelection();
      const firstDiv = editableRef.current.querySelector('div');
      if (sel && firstDiv) {
        const range = document.createRange();
        range.setStart(firstDiv, 0);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      editableRef.current.focus({ preventScroll: inline });
      if (inline) paneRef.current?.scrollIntoView({ block: 'nearest' });
    });
  }

  // Initialize recipients + body
  useEffect(() => {
    if (mode === 'new' || !email || initialized) return;
    const token = getAccessToken();
    if (!token) return;
    let cancelled = false;

    if (mode === 'draft') {
      getThreadDraft(token, email.threadId).then((found) => {
        if (cancelled) return;
        if (!found) throw new Error('draft not found');
        gmailDraftRef.current = found;
        const { message } = found;
        setToRecipients(parseRecipientHeader(message.to));
        setCcRecipients(parseRecipientHeader(message.cc));
        setBccRecipients(parseRecipientHeader(found.bcc));
        setSubject(found.subject);
        setForwardedAttachments(message.attachments);
        setEditorHtml(message.body.html
          ?? (message.body.text ?? '').split(/\r?\n/).map((line) => `<div>${escapeHtml(line) || '<br>'}</div>`).join(''));
        setInitialized(true);
      }).catch(() => {
        if (cancelled) return;
        toast.error('could not load the draft');
        onClose();
      });
      return () => { cancelled = true; };
    }

    // Always fetch fresh to ensure cc/references headers are available
    const messagesPromise = getThreadMessages(token, email.threadId);

    if (mode === 'reply') {
      messagesPromise.then((msgs) => {
        if (cancelled) return;
        const targetIdx = replyToIndex != null && replyToIndex >= 0 && replyToIndex < msgs.length
          ? replyToIndex
          : msgs.length - 1;
        const lastMsg = msgs[targetIdx];
        if (!lastMsg) return;
        replyTargetRef.current = lastMsg;

        // Reply-all: To = sender only, Cc = everyone else (original To + Cc, minus self).
        // Reply (single): To = sender only, no Cc.
        const sender: Recipient = { name: lastMsg.fromName, email: lastMsg.fromEmail };
        const originalTo = parseRecipientHeader(lastMsg.to);
        const originalCc = parseRecipientHeader(lastMsg.cc);
        // Replying to my own message continues the conversation with the people
        // I wrote to. Falls back to the sender for a note to self.
        const sentByMe = excludeSelf([sender], userEmail).length === 0;
        const othersInTo = dedup(excludeSelf(originalTo, userEmail));
        const to = sentByMe && othersInTo.length > 0 ? othersInTo : [sender];
        const toEmails = new Set(to.map((r) => r.email.toLowerCase()));
        const everyone = dedup(excludeSelf([...originalTo, ...originalCc], userEmail))
          .filter((r) => !toEmails.has(r.email.toLowerCase()));

        setToRecipients(to);
        setCcRecipients(replyAll ? everyone : []);

        const parts = buildQuoteParts(email, lastMsg);
        setQuotePreviewHtml(buildQuotePreviewHtml(parts.attr, parts.body));
        setQuoteSendHtml(buildQuoteSendHtml(parts.attr, parts.body));
        // Keep anything typed while the original was loading
        setEditorHtml(editorHtmlRef.current || '<div><br></div>');
        setInitialized(true);
      }).catch(() => {
        if (!cancelled) {
          setToRecipients(excludeSelf([{ name: email.fromName, email: email.fromEmail }], userEmail));
          setEditorHtml(editorHtmlRef.current || '<div><br></div>');
          setInitialized(true);
        }
      });
    } else if (mode === 'forward') {
      messagesPromise.then((messages) => {
        if (cancelled) return;
        setEditorHtml(editorHtmlRef.current + buildForwardEditorHtml(messages, email.subject));
        setForwardedAttachments(messages.flatMap((m) => m.attachments));
        setInitialized(true);
      }).catch(() => {
        if (!cancelled) {
          toast.error('could not load the original message');
          onClose();
        }
      });
    }

    return () => { cancelled = true; };
  }, [mode, email, userEmail, initialized, replyAll, replyToIndex]);

  /** Collect the pane's content, downloading files that still live in Gmail. */
  async function buildMessage(token: string) {
    let editorContent = editableRef.current?.innerHTML ?? '';
    // For reply, append the quoted content using Gmail's standard quote format
    if (mode === 'reply' && quoteSendHtml) editorContent += quoteSendHtml;

    // Threading headers, so the message lands in the right thread for the recipient
    const target = mode === 'reply' ? replyTargetRef.current : null;
    const gmailDraft = gmailDraftRef.current;
    const join = (list: Recipient[]) => list.map((r) => r.email).join(', ') || undefined;

    const files = await Promise.all([
      ...forwardedAttachments.map(async (a) => ({
        filename: a.filename,
        mimeType: a.mimeType || 'application/octet-stream',
        data: await getAttachmentBytes(token, a),
      })),
      ...attachments.map(async (f) => ({
        filename: f.name,
        mimeType: f.type || 'application/octet-stream',
        data: new Uint8Array(await f.arrayBuffer()),
      })),
    ]);
    return {
      to: join(toRecipients) ?? '',
      cc: join(ccRecipients),
      bcc: join(bccRecipients),
      subject: subject.trim(),
      body: (editableRef.current?.innerText ?? '').replace(/\u00a0/g, ' '),
      html: editorContent ? `<html><body>${editorContent}</body></html>` : undefined,
      inReplyTo: target?.rfc2822MessageId || gmailDraft?.inReplyTo || undefined,
      references: target
        ? [target.references, target.rfc2822MessageId].filter(Boolean).join(' ') || undefined
        : gmailDraft?.message.references || undefined,
      attachments: files,
      threadId: mode === 'forward' ? undefined : email?.threadId,
    };
  }

  function isTooBig() {
    const totalBytes = [...attachments, ...forwardedAttachments].reduce((acc, f) => acc + f.size, 0);
    if (totalBytes > MAX_ATTACHMENTS_BYTES) {
      toast.error('attachments exceed 25MB limit, remove some first');
      return true;
    }
    return false;
  }

  async function handleSaveDraft() {
    const gmailDraft = gmailDraftRef.current;
    if (!gmailDraft || sending || saving || isTooBig()) return;
    const token = getAccessToken();
    if (!token) { toast.error('not authenticated'); return; }
    setSaving(true);
    try {
      await updateDraft(token, gmailDraft.id, await buildMessage(token));
      finish('draft saved');
    } catch (err) {
      toast.error(`save failed: ${err instanceof Error ? err.message : 'unknown'}`);
    } finally {
      setSaving(false);
    }
  }

  /** Close up after the message was sent or saved. */
  function finish(message: string) {
    dropDraft();
    toast.dismiss('draft-kept');
    toast.success(message);
    if (mode === 'draft') window.dispatchEvent(new CustomEvent('cleave:refresh', { detail: { sectionId: 'go-drafts' } }));
    // The pane may have been closed meanwhile; don't close a newer one
    if (mountedRef.current) {
      onSent?.();
      onClose();
    }
  }

  async function handleSend() {
    if (!canSend || isTooBig()) return;
    const token = getAccessToken();
    if (!token) { toast.error('not authenticated'); return; }
    setSending(true);
    try {
      const message = await buildMessage(token);
      message.subject ||= '(no subject)';
      if (gmailDraftRef.current) await sendDraft(token, gmailDraftRef.current.id, message);
      else await sendMessage(token, message);
      if (userEmail) {
        recordSentRecipients(userEmail, [...toRecipients, ...ccRecipients, ...bccRecipients]);
      }
      finish('sent');
    } catch (err) {
      toast.error(`send failed: ${err instanceof Error ? err.message : 'unknown'}`);
    } finally {
      setSending(false);
    }
  }

  function onKeyDown(e: React.KeyboardEvent) {
    // Keys pressed in the pane must never reach the inbox shortcuts
    e.stopPropagation();
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); handleSend(); }
    if (e.key === 'Escape') onClose();
  }

  const title = { new: 'new message', reply: 'reply', forward: 'forward', draft: 'edit draft' }[mode];
  // Everything but a new message must finish loading, or the quote and files would be missing
  const canSend = toRecipients.length > 0 && !sending && !saving && (initialized || mode === 'new');

  const fieldStyle: React.CSSProperties = {
    fontFamily: 'var(--font-mono)',
    fontSize: '12px',
    color: 'var(--text-primary)',
    background: 'transparent',
    outline: 'none',
    width: '100%',
  };

  const containerClass = inline
    ? 'flex flex-col relative mx-4 my-4'
    : 'fixed bottom-0 right-0 md:right-8 z-40 flex flex-col';

  function hasFiles(e: React.DragEvent) {
    return Array.from(e.dataTransfer?.types ?? []).includes('Files');
  }

  function onDragEnter(e: React.DragEvent) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragCounterRef.current += 1;
    setIsDragging(true);
  }

  function onDragOver(e: React.DragEvent) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }

  function onDragLeave(e: React.DragEvent) {
    if (!hasFiles(e)) return;
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) setIsDragging(false);
  }

  function onDrop(e: React.DragEvent) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragCounterRef.current = 0;
    setIsDragging(false);
    const files = Array.from(e.dataTransfer.files);
    addFiles(files);
  }

  const containerStyle: React.CSSProperties = inline
    ? {
        background: 'var(--bg-surface)',
        border: '1px solid var(--border-subtle)',
        borderRadius: '10px',
        overflow: 'hidden',
        boxShadow: '0 1px 2px rgba(22, 21, 15, 0.04), 0 4px 16px rgba(22, 21, 15, 0.05)',
      }
    : {
        width: 'min(560px, 100vw)',
        maxHeight: '100dvh',
        background: 'var(--bg-surface)',
        border: '1px solid var(--border-subtle)',
        borderBottom: 'none',
        borderTopLeftRadius: '10px',
        borderTopRightRadius: '10px',
        overflow: 'hidden',
        boxShadow: '0 -6px 32px rgba(22, 21, 15, 0.12)',
      };

  return (
    <div
      ref={paneRef}
      tabIndex={-1}
      role={inline ? 'group' : 'dialog'}
      aria-label={title}
      className={`${containerClass} outline-none`}
      style={containerStyle}
      onKeyDown={onKeyDown}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const files = e.target.files ? Array.from(e.target.files) : [];
          addFiles(files);
          if (fileInputRef.current) fileInputRef.current.value = '';
        }}
      />
      {isDragging && (
        <div
          className="absolute inset-0 flex items-center justify-center pointer-events-none"
          style={{
            background: 'rgba(107, 95, 255, 0.08)',
            border: '2px dashed var(--selected-border)',
            zIndex: 50,
          }}
        >
          <span
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: '12px',
              color: 'var(--accent-bright)',
              letterSpacing: '0.04em',
            }}
          >
            drop files to attach
          </span>
        </div>
      )}
      {/* Title bar */}
      <div
        className="flex items-center justify-between px-4 py-2.5 flex-shrink-0 cursor-pointer select-none"
        style={{ borderBottom: minimized ? 'none' : '1px solid var(--border-subtle)' }}
        onClick={() => !inline && setMinimized((v) => !v)}
      >
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-secondary)', letterSpacing: '0.06em' }}>
          {title}
        </span>
        <div className="flex items-center md:gap-3" onClick={(e) => e.stopPropagation()}>
          {!inline && (
            <button onClick={() => setMinimized((v) => !v)} className="icon-btn" style={{ color: 'var(--text-muted)' }} title="minimise" aria-label="Minimise">
              <Minimize2 size={11} />
            </button>
          )}
          <button onClick={discard} className="icon-btn" style={{ color: 'var(--text-muted)' }} title={mode === 'draft' ? 'close without saving' : 'discard'} aria-label={mode === 'draft' ? 'Close without saving' : 'Discard'}>
            <X size={12} />
          </button>
        </div>
      </div>

      {/* Hidden rather than removed when minimised, so the text stays */}
      <div style={{ display: minimized ? 'none' : 'contents' }}>
          {/* To */}
          <RecipientInput
            label="To"
            inputRef={toInputRef}
            recipients={toRecipients}
            onChange={edit(setToRecipients)}
            userEmail={userEmail}
            moveLabel="Move to Cc"
            onMoveRecipient={(r, i) => {
              dirtyRef.current = true;
              setToRecipients((prev) => prev.filter((_, idx) => idx !== i));
              setCcRecipients((prev) => [...prev, r]);
            }}
          />

          {/* Cc */}
          <RecipientInput
            label="Cc"
            recipients={ccRecipients}
            onChange={edit(setCcRecipients)}
            userEmail={userEmail}
            moveLabel="Move to To"
            onMoveRecipient={(r, i) => {
              dirtyRef.current = true;
              setCcRecipients((prev) => prev.filter((_, idx) => idx !== i));
              setToRecipients((prev) => [...prev, r]);
            }}
          />

          {/* Bcc */}
          <RecipientInput label="Bcc" recipients={bccRecipients} onChange={edit(setBccRecipients)} userEmail={userEmail} />

          {/* Subject */}
          <div className="field-row flex items-center gap-2 px-4 py-2" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
            <span style={{
              fontFamily: 'var(--font-mono)',
              fontSize: '11px',
              color: 'var(--text-muted)',
              width: '52px',
              flexShrink: 0,
            }}>subject</span>
            <input type="text" aria-label="Subject" value={subject} onChange={(e) => edit(setSubject)(e.target.value)} placeholder="(no subject)" style={fieldStyle} />
          </div>

          {/* Body — always contentEditable */}
          <div
            ref={editableRef}
            contentEditable
            role="textbox"
            aria-multiline="true"
            aria-label="Message"
            suppressContentEditableWarning
            onInput={(e) => {
              editorHtmlRef.current = e.currentTarget.innerHTML;
              dirtyRef.current = true;
              persistDraft();
            }}
            className="field-row px-4 py-3 overflow-y-auto"
            onPaste={(e) => {
              const pastedFiles = e.clipboardData?.files
                ? Array.from(e.clipboardData.files)
                : [];
              if (pastedFiles.length > 0) {
                e.preventDefault();
                addFiles(pastedFiles);
              }
            }}
            style={{
              fontFamily: 'sans-serif',
              fontSize: '13px',
              color: 'var(--text-secondary)',
              background: 'transparent',
              outline: 'none',
              minHeight: inline ? '80px' : '140px',
              maxHeight: inline ? '300px' : '400px',
              lineHeight: '1.6',
              cursor: 'text',
              // Keep positioned elements in forwarded mail from covering the app
              contain: 'layout paint',
            }}
          />

          {/* Quoted content (reply only) — rendered as React, outside contentEditable */}
          {quotePreviewHtml && (
            <div className="px-4 pb-2">
              <button
                onClick={() => setQuoteExpanded((v) => !v)}
                style={{
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  padding: '2px 6px',
                  borderRadius: '3px',
                  fontFamily: 'var(--font-mono)',
                  fontSize: '14px',
                  color: 'var(--text-muted)',
                  lineHeight: 1,
                  letterSpacing: '2px',
                }}
                title={quoteExpanded ? 'Hide quoted text' : 'Show quoted text'}
              >
                {quoteExpanded ? '▾' : '···'}
              </button>
              {quoteExpanded && (
                <div
                  className="overflow-y-auto mt-1"
                  style={{
                    color: 'var(--text-muted)',
                    borderLeft: '2px solid var(--border-default)',
                    paddingLeft: '12px',
                    fontSize: '12px',
                    maxHeight: '200px',
                    contain: 'layout paint',
                    lineHeight: '1.5',
                  }}
                  dangerouslySetInnerHTML={{ __html: quotePreviewHtml }}
                />
              )}
            </div>
          )}

          {/* Attachments */}
          {attachments.length + forwardedAttachments.length > 0 && (
            <div
              className="flex flex-wrap gap-1.5 px-4 py-2"
              style={{ borderTop: '1px solid var(--border-subtle)' }}
            >
              {[
                ...forwardedAttachments.map((a, i) => ({ name: a.filename, size: a.size, remove: () => removeForwardedAttachment(i) })),
                ...attachments.map((f, i) => ({ name: f.name, size: f.size, remove: () => removeAttachment(i) })),
              ].map((f, i) => (
                <div
                  key={`${f.name}-${i}`}
                  className="flex items-center gap-1.5 px-2 py-1"
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: '11px',
                    color: 'var(--text-secondary)',
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: '5px',
                    maxWidth: '260px',
                  }}
                >
                  <Paperclip size={10} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    title={f.name}
                  >
                    {f.name}
                  </span>
                  <span style={{ color: 'var(--text-muted)', flexShrink: 0 }}>
                    {formatFileSize(f.size)}
                  </span>
                  <button
                    onClick={f.remove}
                    style={{ color: 'var(--text-muted)', flexShrink: 0, cursor: 'pointer' }}
                    title="remove"
                    type="button"
                  >
                    <X size={10} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Footer */}
          <div
            className="flex items-center justify-between px-4 py-3 flex-shrink-0"
            style={{ borderTop: '1px solid var(--border-subtle)' }}
          >
            <div className="flex items-center gap-3">
              <button
                onClick={handleSend}
                disabled={!canSend}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs"
                style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '11px',
                  background: canSend ? 'var(--text-secondary)' : 'var(--bg-elevated)',
                  color: canSend ? 'var(--bg-base)' : 'var(--text-muted)',
                  border: 'none',
                  borderRadius: '6px',
                  cursor: canSend ? 'pointer' : 'not-allowed',
                  transition: 'background 120ms ease',
                }}
              >
                <Send size={10} />
                {sending ? 'sending…' : 'send'}
              </button>
              {mode === 'draft' && (
                <button
                  onClick={handleSaveDraft}
                  disabled={!initialized || sending || saving}
                  className="px-2.5 py-1.5"
                  style={{ fontSize: '11px', color: 'var(--text-secondary)', border: '1px solid var(--border-subtle)', borderRadius: '6px' }}
                >
                  {saving ? 'saving…' : 'save draft'}
                </button>
              )}
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-muted)' }}>
                ⌘↵
              </span>
              <button
                onClick={() => fileInputRef.current?.click()}
                className="flex items-center gap-1.5 px-2.5 py-1.5"
                style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '11px',
                  background: 'transparent',
                  color: 'var(--text-secondary)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '6px',
                  cursor: 'pointer',
                  transition: 'background 120ms ease, border-color 120ms ease',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = 'var(--bg-elevated)';
                  e.currentTarget.style.borderColor = 'var(--border-default)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'transparent';
                  e.currentTarget.style.borderColor = 'var(--border-subtle)';
                }}
                title="attach file"
                type="button"
              >
                <Paperclip size={10} />
                attach
              </button>
            </div>
            {userEmail && (
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-muted)' }}>
                from {userEmail}
              </span>
            )}
          </div>
      </div>
    </div>
  );
}
