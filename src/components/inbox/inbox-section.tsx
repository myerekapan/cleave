'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Section } from '@/types/preferences';
import { GmailApiError, ParsedEmail } from '@/types/gmail';
import { fetchSectionEmails, getSnoozeLabelId, getThread, listFilters, modifyMessage, modifyThread, snoozeThread, trashThread, unsnoozeThread, untrashThread } from '@/lib/gmail';
import { ComposeState } from './compose-pane';
import { getAccessToken, getActiveEmail } from '@/lib/gmail-token';
import { offerUndo } from '@/lib/undo';
import { EmailRow } from './email-row';
import { SectionSkeleton } from '@/components/ui/loading-skeleton';
import { toast } from 'sonner';
import { bucketLabel, dayBucket, type DayBucket } from '@/lib/date-utils';

const REFRESH_INTERVAL_MS = 60_000;
const PAGE_SIZE = 100;

/** `email` is set when an email is open; otherwise the action applies to the selected row. */
type TargetDetail = { sectionId: string; email?: ParsedEmail };

/** Height of the sticky day heading, so a selected row never scrolls in behind it. */
const DAY_HEADING_PX = 48;

function readCachedEmails(key: string): ParsedEmail[] {
  try {
    const cached = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(cached) ? cached : [];
  } catch {
    return [];
  }
}

/** Ways to take a thread out of the list for good. */
const REMOVALS = {
  trash: {
    done: 'moved to trash',
    failed: 'could not move to trash',
    apply: trashThread,
    revert: untrashThread,
  },
  spam: {
    done: 'reported as spam',
    failed: 'could not report spam',
    apply: (token: string, id: string) => modifyThread(token, id, { addLabelIds: ['SPAM'], removeLabelIds: ['INBOX'] }),
    revert: (token: string, id: string) => modifyThread(token, id, { removeLabelIds: ['SPAM'] }),
  },
  mute: {
    done: 'thread muted',
    failed: 'mute failed',
    apply: (token: string, id: string, labels: string[]) => modifyThread(token, id, { addLabelIds: ['MUTED'], removeLabelIds: labels }),
    revert: (token: string, id: string) => modifyThread(token, id, { removeLabelIds: ['MUTED'] }),
  },
};

interface InboxSectionProps {
  section: Section;
  sectionIndex: number;
  isActive: boolean;
  activeEmailIndex: number;
  hideHeader?: boolean;
  isSpecialView?: boolean;
  allSections?: Section[];
  userEmail?: string;
  onEmailCountChange?: (count: number) => void;
  onHasMoreChange?: (hasMore: boolean) => void;
  onUnreadCountChange?: (count: number) => void;
  onSectionClick: () => void;
  onEmailSelect?: (index: number) => void;
  onPreviewEmail?: (email: ParsedEmail) => void;
  onCompose?: (state: ComposeState) => void;
  onSelectedEmailChange?: (email: ParsedEmail | null) => void;
  onRequestSnooze?: () => void;
}

export function InboxSection({
  section,
  sectionIndex,
  isActive,
  activeEmailIndex,
  hideHeader = false,
  isSpecialView = false,
  allSections = [],
  onEmailCountChange,
  onHasMoreChange,
  onUnreadCountChange,
  onSectionClick,
  onEmailSelect,
  onPreviewEmail,
  onCompose,
  onSelectedEmailChange,
  onRequestSnooze,
  userEmail,
}: InboxSectionProps) {
  const sectionLabelIds = useMemo(
    () => allSections.map((s) => s.gmailLabel).filter((id): id is string => id !== null),
    [allSections]
  );
  // Scope the cache by active account so swapping accounts doesn't show
  // the previous account's threads. The component is also remounted on
  // account change (key includes activeEmail in split-inbox) so this is
  // computed fresh per instance.
  const [account] = useState(() => getActiveEmail());
  const cacheKey = `cleave:emails:${account ?? 'legacy'}:${section.gmailLabel ?? 'primary'}`;
  const [emails, setEmails] = useState<ParsedEmail[]>(() => readCachedEmails(cacheKey));
  const [loading, setLoading] = useState(emails.length === 0);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  /** How many threads to show; grows with "load more" and is kept on refresh. */
  const limitRef = useRef(PAGE_SIZE);
  const loadIdRef = useRef(0);
  /** Threads with an archive request on its way. */
  const archivingRef = useRef(new Set<string>());
  const selectedRef = useRef<HTMLDivElement>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const emailsRef = useRef<ParsedEmail[]>([]);
  emailsRef.current = emails;
  const activeEmailIndexRef = useRef(activeEmailIndex);
  activeEmailIndexRef.current = activeEmailIndex;

  // Selection is stored as an index, so when the list changes underneath the
  // user (new mail, bulk moves) move the index to stay on the same thread.
  function keepSelection(next: ParsedEmail[]) {
    const selected = emailsRef.current[activeEmailIndexRef.current];
    if (!selected) return;
    const index = next.findIndex((e) => e.threadId === selected.threadId);
    if (index !== -1 && index !== activeEmailIndexRef.current) {
      activeEmailIndexRef.current = index;
      onEmailSelect?.(index);
    }
  }

  // All list changes go through here. The ref is updated at once, so several
  // actions in a row each build on the last one instead of on an old render.
  function updateList(change: (prev: ParsedEmail[]) => ParsedEmail[]) {
    const next = change(emailsRef.current);
    keepSelection(next);
    emailsRef.current = next;
    setEmails(next);
    saveCache(next);
  }

  // Saved on every change, so the next launch doesn't show mail that was just archived
  function saveCache(list: ParsedEmail[]) {
    // Not after signing out or switching account while something was in flight
    if (!getAccessToken() || getActiveEmail() !== account) return;
    try { localStorage.setItem(cacheKey, JSON.stringify(list.slice(0, PAGE_SIZE))); } catch { /* storage full */ }
  }

  function insertInList(email: ParsedEmail, index: number) {
    updateList((prev) => prev.some((e) => e.threadId === email.threadId)
      ? prev
      : [...prev.slice(0, index), email, ...prev.slice(index)]);
  }

  function targetEmail(detail: TargetDetail): ParsedEmail | undefined {
    if (!detail.email) return emails[activeEmailIndex];
    return emails.find((e) => e.threadId === detail.email!.threadId) ?? detail.email;
  }

  function removeFromList(email: ParsedEmail) {
    updateList((prev) => prev.filter((e) => e.threadId !== email.threadId));
  }

  /** Returns false if loading failed. */
  async function loadEmails(silent = false): Promise<boolean> {
    // If loads overlap, only the newest one may update the list
    const loadId = ++loadIdRef.current;
    const isStale = () => loadId !== loadIdRef.current;
    if (!silent) setLoading(true);
    setError(null);

    try {
      const token = getAccessToken();
      if (!token) { setError('not authenticated'); return false; }
      // Pass the known emails so fetchSectionEmails can skip re-fetching unchanged threads
      const existing = emailsRef.current.length > 0 ? emailsRef.current : undefined;
      // For Done view, exclude emails that still have any Cleave label (section labels + snooze)
      const isDone = section.gmailLabel === 'done';
      const excludeIds = isDone
        ? [...sectionLabelIds, ...(getSnoozeLabelId() ? [getSnoozeLabelId()!] : [])]
        : undefined;
      const { emails: results, hasMore: more } = await fetchSectionEmails(token, section.gmailLabel, limitRef.current, existing, excludeIds);
      if (isStale()) return true;
      updateList(() => isSpecialView ? results : results.filter((e) => !archivingRef.current.has(e.threadId)));
      setHasMore(more);
      onHasMoreChange?.(more);
      setLastUpdated(new Date());
      return true;
    } catch (err) {
      if (isStale()) return false;
      const isRateLimit = err instanceof GmailApiError && (err.status === 429 || err.status === 403);
      if (!silent || emailsRef.current.length === 0) {
        setError(isRateLimit ? 'rate limited, try again in a moment' : 'failed to load');
      }
      return false;
    } finally {
      if (!isStale()) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }

  async function loadMore() {
    if (!hasMore || loadingMore || loading) return;
    setLoadingMore(true);
    limitRef.current += PAGE_SIZE;
    if (!(await loadEmails(true))) {
      limitRef.current -= PAGE_SIZE;
      toast.error('could not load more');
    }
  }

  function openEmail(email: ParsedEmail) {
    if (section.gmailLabel === 'DRAFT') { onCompose?.({ mode: 'draft', email }); return; }
    if (email.isUnread) toggleReadUnread(email);
    onPreviewEmail?.({ ...email, isUnread: false });
  }

  useEffect(() => {
    // Stagger initial fetches to avoid Gmail rate limits when all sections mount at once
    const delay = sectionIndex * 300;
    const t = setTimeout(async () => {
      const showingCache = emailsRef.current.length > 0;
      const ok = await loadEmails(showingCache);
      if (!ok && showingCache) toast.error('could not refresh, showing saved emails', { id: 'refresh-failed' });
    }, delay);
    return () => clearTimeout(t);
  }, [section.gmailLabel, section.id]); // eslint-disable-line
  useEffect(() => {
    intervalRef.current = setInterval(() => loadEmails(true), REFRESH_INTERVAL_MS);
    return () => { if (intervalRef.current) clearInterval(intervalRef.current); };
  }, [section.gmailLabel, section.id]); // eslint-disable-line
  useEffect(() => { onEmailCountChange?.(emails.length); }, [emails.length]); // eslint-disable-line
  useEffect(() => { onUnreadCountChange?.(emails.filter((e) => e.isUnread).length); }, [emails]); // eslint-disable-line
  useEffect(() => { onSelectedEmailChange?.(emails[activeEmailIndex] ?? null); }, [emails, activeEmailIndex, !!onSelectedEmailChange]); // eslint-disable-line
  useEffect(() => { selectedRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [activeEmailIndex]);

  // Archive single email (with undo toast)
  // In special views (Sent, Starred, etc.), toggles archive state and keeps the email in the list.
  // Resolve the section a sender belongs to by checking Gmail filters against known sections.
  async function resolveSection(token: string, senderEmail: string): Promise<{ label: string; name: string } | null> {
    try {
      const filters = await listFilters(token);
      const sectionLabels = new Set(allSections.filter((s) => s.gmailLabel).map((s) => s.gmailLabel));
      for (const f of filters) {
        const from = f.criteria.from?.toLowerCase() ?? '';
        const sender = senderEmail.toLowerCase();
        // Match full email or @domain
        if (from && (sender === from || sender.endsWith(from.startsWith('@') ? from : `@${from}`))) {
          const labelId = f.action.addLabelIds?.find((id) => sectionLabels.has(id));
          if (labelId) {
            const sec = allSections.find((s) => s.gmailLabel === labelId);
            if (sec) return { label: labelId, name: sec.name };
          }
        }
      }
    } catch { /* filter lookup failed, fall back */ }
    return null;
  }

  // Archive / unarchive a single email (with undo toast).
  async function archiveEmail(email: ParsedEmail) {
    const token = getAccessToken();
    if (!token || archivingRef.current.has(email.threadId)) return;
    archivingRef.current.add(email.threadId);
    try {
      if (isSpecialView) await toggleArchived(token, email);
      else if (!emails.some((e) => e.threadId === email.threadId)) await archiveOutsideList(token, email);
      else await archiveFromList(token, email);
    } catch (err) {
      toast.error(`archive failed: ${err instanceof Error ? err.message : 'unknown'}`);
    } finally {
      archivingRef.current.delete(email.threadId);
    }
  }

  // Special views (Sent, Starred, ...) keep the row in the list and only change its
  // archived state. Unarchiving uses the Gmail filters to find the right section.
  async function toggleArchived(token: string, email: ParsedEmail) {
    const setLabels = (labelIds: string[]) =>
      updateList((prev) => prev.map((e) => (e.id === email.id ? { ...e, labelIds } : e)));
    const refresh = (label: string) => {
      const target = allSections.find((s) => (s.gmailLabel ?? 'INBOX') === label);
      if (target) window.dispatchEvent(new CustomEvent('cleave:refresh', { detail: { sectionId: target.id } }));
    };
    const archive = email.labelIds.includes('INBOX');
    const match = archive ? null : await resolveSection(token, email.fromEmail);
    const label = match?.label ?? 'INBOX';
    const add = { addLabelIds: [label] };
    const remove = { removeLabelIds: [label] };

    setLabels(archive ? email.labelIds.filter((l) => l !== label) : [...email.labelIds, label]);
    try {
      await modifyThread(token, email.threadId, archive ? remove : add);
    } catch (err) {
      setLabels(email.labelIds);
      throw err;
    }
    refresh(label);
    offerUndo(archive ? 'archived' : `moved to ${match?.name ?? 'Inbox'}`, async (t) => {
      await modifyThread(t, email.threadId, archive ? add : remove);
      setLabels(email.labelIds);
      refresh(label);
    });
  }

  async function archiveFromList(token: string, email: ParsedEmail) {
    const index = emailsRef.current.findIndex((e) => e.threadId === email.threadId);
    const labels = [section.gmailLabel ?? 'INBOX'];
    removeFromList(email);
    try {
      await modifyThread(token, email.threadId, { removeLabelIds: labels });
    } catch (err) {
      insertInList(email, index);
      throw err;
    }
    offerUndo('archived', async (t) => {
      await modifyThread(t, email.threadId, { addLabelIds: labels });
      insertInList(email, index);
    });
  }

  // Archive an open email that isn't in this section's list (e.g. a search result).
  async function archiveOutsideList(token: string, email: ParsedEmail) {
    // Look up the thread's real labels so undo restores exactly what was removed
    const thread = await getThread(token, email.threadId);
    const current = new Set((thread.messages ?? []).flatMap((m) => m.labelIds ?? []));
    const removed = ['INBOX', ...sectionLabelIds].filter((id) => current.has(id));
    if (removed.length === 0) { toast('already archived'); return; }

    const refreshAffected = () => {
      for (const s of allSections) {
        if (removed.includes(s.gmailLabel ?? 'INBOX')) {
          window.dispatchEvent(new CustomEvent('cleave:refresh', { detail: { sectionId: s.id } }));
        }
      }
    };
    await modifyThread(token, email.threadId, { removeLabelIds: removed });
    refreshAffected();
    offerUndo('archived', async (t) => {
      await modifyThread(t, email.threadId, { addLabelIds: removed });
      refreshAffected();
    });
  }

  // Archive all emails in this section (with undo toast)
  async function archiveAll() {
    // In Starred, Trash, etc. this would strip that label from every email
    if (isSpecialView) { toast(`archive all doesn't work in ${section.name}`); return; }
    const token = getAccessToken();
    if (!token || emails.length === 0) return;
    const snapshot = [...emails];
    const labels = [section.gmailLabel ?? 'INBOX'];
    // A few at a time: the list can hold hundreds, and Gmail limits bursts
    const modifyAll = async (t: string, change: { addLabelIds?: string[]; removeLabelIds?: string[] }) => {
      for (let i = 0; i < snapshot.length; i += 10) {
        await Promise.all(snapshot.slice(i, i + 10).map((e) => modifyThread(t, e.threadId, change)));
      }
    };
    snapshot.forEach((e) => archivingRef.current.add(e.threadId));
    updateList(() => []);
    try {
      await modifyAll(token, { removeLabelIds: labels });
      offerUndo(`archived ${snapshot.length}`, async (t) => {
        await modifyAll(t, { addLabelIds: labels });
        await loadEmails(true);
      });
    } catch (err) {
      toast.error(`archive all failed: ${err instanceof Error ? err.message : 'unknown'}`);
    } finally {
      snapshot.forEach((e) => archivingRef.current.delete(e.threadId));
    }
    // Some may have failed, and older emails may now fit in the list
    await loadEmails(true);
  }

  async function toggleReadUnread(email: ParsedEmail) {
    const token = getAccessToken();
    if (!token) return;
    const wasUnread = email.isUnread;
    updateList((prev) => prev.map((e) => (e.id === email.id ? { ...e, isUnread: !wasUnread } : e)));
    try {
      await modifyThread(token, email.threadId, wasUnread ? { removeLabelIds: ['UNREAD'] } : { addLabelIds: ['UNREAD'] });
    } catch {
      updateList((prev) => prev.map((e) => (e.id === email.id ? { ...e, isUnread: wasUnread } : e)));
      toast.error('mark read/unread failed');
    }
  }

  async function toggleStar(email: ParsedEmail) {
    const token = getAccessToken();
    if (!token) return;
    const wasStarred = email.isStarred;
    updateList((prev) => prev.map((e) => (e.id === email.id ? { ...e, isStarred: !wasStarred } : e)));
    try {
      await modifyMessage(token, email.id, wasStarred ? { removeLabelIds: ['STARRED'] } : { addLabelIds: ['STARRED'] });
      toast.success(wasStarred ? 'unstarred' : 'starred');
    } catch {
      updateList((prev) => prev.map((e) => (e.id === email.id ? { ...e, isStarred: wasStarred } : e)));
      toast.error('star failed');
    }
  }

  async function toggleImportant(email: ParsedEmail) {
    const token = getAccessToken();
    if (!token) return;
    const was = email.isImportant ?? false;
    updateList((prev) => prev.map((e) => (e.id === email.id ? { ...e, isImportant: !was } : e)));
    try {
      await modifyMessage(token, email.id, was ? { removeLabelIds: ['IMPORTANT'] } : { addLabelIds: ['IMPORTANT'] });
    } catch {
      updateList((prev) => prev.map((e) => (e.id === email.id ? { ...e, isImportant: was } : e)));
      toast.error('mark important failed');
    }
  }

  /** The inbox and section labels a thread has, so undo can put it back where it was. */
  async function homeLabels(token: string, email: ParsedEmail, inList: boolean): Promise<string[]> {
    if (inList && !isSpecialView) return [section.gmailLabel ?? 'INBOX'];
    const thread = await getThread(token, email.threadId);
    const current = new Set((thread.messages ?? []).flatMap((m) => m.labelIds ?? []));
    return ['INBOX', ...sectionLabelIds].filter((id) => current.has(id));
  }

  /** Trash, report as spam or mute a thread (with undo toast). */
  async function removeThread(email: ParsedEmail, kind: keyof typeof REMOVALS) {
    const token = getAccessToken();
    if (!token || archivingRef.current.has(email.threadId)) return;
    const { done, failed, apply, revert } = REMOVALS[kind];
    const index = emailsRef.current.findIndex((e) => e.threadId === email.threadId);
    const restore = () => { if (index !== -1) insertInList(email, index); };

    archivingRef.current.add(email.threadId);
    removeFromList(email);
    try {
      const labels = await homeLabels(token, email, index !== -1);
      await apply(token, email.threadId, labels);
      const others = allSections.filter((s) => s.id !== section.id && labels.includes(s.gmailLabel ?? 'INBOX'));
      for (const s of others) {
        window.dispatchEvent(new CustomEvent('cleave:remove-threads', { detail: { threadIds: [email.threadId], sectionId: s.id } }));
      }
      offerUndo(done, async (t) => {
        await revert(t, email.threadId);
        if (labels.length > 0) await modifyThread(t, email.threadId, { addLabelIds: labels });
        restore();
        for (const s of others) {
          window.dispatchEvent(new CustomEvent('cleave:refresh', { detail: { sectionId: s.id } }));
        }
      });
    } catch {
      restore();
      toast.error(failed);
    } finally {
      archivingRef.current.delete(email.threadId);
    }
  }

  // Custom events
  useEffect(() => {
    const on = (name: string, fn: EventListener) => window.addEventListener(name, fn);
    const off = (name: string, fn: EventListener) => window.removeEventListener(name, fn);

    const archiveHandler = (e: CustomEvent<TargetDetail>) => {
      if (e.detail.sectionId !== section.id) return;
      const email = targetEmail(e.detail);
      if (email) archiveEmail(email);
    };
    const archiveAllHandler = (e: CustomEvent<{ sectionId: string }>) => {
      if (e.detail.sectionId !== section.id) return;
      archiveAll();
    };
    const openHandler = (e: CustomEvent<{ sectionIndex: number; emailIndex: number }>) => {
      if (e.detail.sectionIndex !== sectionIndex) return;
      const email = emails[e.detail.emailIndex];
      if (!email) return;
      openEmail(email);
    };
    const replyHandler = (e: CustomEvent<TargetDetail & { replyAll?: boolean }>) => {
      if (e.detail.sectionId !== section.id) return;
      const email = targetEmail(e.detail);
      if (email) onCompose?.({ mode: 'reply', email, replyAll: e.detail.replyAll });
    };
    const forwardHandler = (e: CustomEvent<TargetDetail>) => {
      if (e.detail.sectionId !== section.id) return;
      const email = targetEmail(e.detail);
      if (email) onCompose?.({ mode: 'forward', email });
    };
    const markUnreadHandler = (e: CustomEvent<TargetDetail>) => {
      if (e.detail.sectionId !== section.id) return;
      const email = targetEmail(e.detail);
      if (email) toggleReadUnread(email);
    };
    const starHandler = (e: CustomEvent<TargetDetail>) => {
      if (e.detail.sectionId !== section.id) return;
      const email = targetEmail(e.detail);
      if (email) toggleStar(email);
    };
    const importantHandler = (e: CustomEvent<TargetDetail>) => {
      if (e.detail.sectionId !== section.id) return;
      const email = targetEmail(e.detail);
      if (email) toggleImportant(email);
    };
    const removeHandler = (e: CustomEvent<TargetDetail & { kind: keyof typeof REMOVALS }>) => {
      if (e.detail.sectionId !== section.id) return;
      const email = targetEmail(e.detail);
      if (email) removeThread(email, e.detail.kind);
    };
    const snoozeHandler = (e: CustomEvent<TargetDetail & { label: string; until: string }>) => {
      if (e.detail.sectionId !== section.id) return;
      const email = targetEmail(e.detail);
      if (!email) return;
      const token = getAccessToken();
      if (!token || !userEmail) return;
      const index = emailsRef.current.findIndex((em) => em.threadId === email.threadId);
      const restore = () => { if (index !== -1) insertInList(email, index); };
      removeFromList(email);
      snoozeThread(token, email.threadId, userEmail, new Date(e.detail.until), email.subject).then(() => {
        offerUndo(`snoozed until ${e.detail.label}`, async (t) => {
          await unsnoozeThread(t, email.threadId);
          restore();
        });
      }).catch(() => {
        restore();
        toast.error('snooze failed');
      });
    };

    const refreshHandler = (e: CustomEvent<{ sectionId: string; onDone?: (ok: boolean) => void }>) => {
      if (e.detail.sectionId !== section.id) return;
      loadEmails(true).then((ok) => e.detail.onDone?.(ok));
    };
    const loadMoreHandler = (e: CustomEvent<TargetDetail>) => {
      if (e.detail.sectionId === section.id) loadMore();
    };
    const removeThreadsHandler = (e: CustomEvent<{ threadIds: string[]; sectionId: string }>) => {
      if (e.detail.sectionId !== section.id) return;
      const idsToRemove = new Set(e.detail.threadIds);
      updateList((prev) => prev.filter((em) => !idsToRemove.has(em.threadId)));
    };
    const syncEmailHandler = (e: CustomEvent<{ threadId: string; isStarred?: boolean; isUnread?: boolean; isImportant?: boolean }>) => {
      const { threadId, isStarred, isUnread, isImportant } = e.detail;
      updateList((prev) => prev.map((em) => {
        if (em.threadId !== threadId) return em;
        return {
          ...em,
          ...(isStarred !== undefined ? { isStarred } : {}),
          ...(isUnread !== undefined ? { isUnread } : {}),
          ...(isImportant !== undefined ? { isImportant } : {}),
        };
      }));
    };

    on('cleave:refresh', refreshHandler as EventListener);
    on('cleave:load-more', loadMoreHandler as EventListener);
    on('cleave:remove-threads', removeThreadsHandler as EventListener);
    on('cleave:sync-email', syncEmailHandler as EventListener);
    on('cleave:archive', archiveHandler as EventListener);
    on('cleave:archive-all', archiveAllHandler as EventListener);
    on('cleave:open', openHandler as EventListener);
    on('cleave:reply', replyHandler as EventListener);
    on('cleave:forward', forwardHandler as EventListener);
    on('cleave:mark-unread', markUnreadHandler as EventListener);
    on('cleave:star', starHandler as EventListener);
    on('cleave:important', importantHandler as EventListener);
    on('cleave:remove', removeHandler as EventListener);
    on('cleave:snooze', snoozeHandler as EventListener);

    return () => {
      off('cleave:refresh', refreshHandler as EventListener);
      off('cleave:load-more', loadMoreHandler as EventListener);
      off('cleave:remove-threads', removeThreadsHandler as EventListener);
      off('cleave:sync-email', syncEmailHandler as EventListener);
      off('cleave:archive', archiveHandler as EventListener);
      off('cleave:archive-all', archiveAllHandler as EventListener);
      off('cleave:open', openHandler as EventListener);
      off('cleave:reply', replyHandler as EventListener);
      off('cleave:forward', forwardHandler as EventListener);
      off('cleave:mark-unread', markUnreadHandler as EventListener);
      off('cleave:star', starHandler as EventListener);
      off('cleave:important', importantHandler as EventListener);
      off('cleave:remove', removeHandler as EventListener);
      off('cleave:snooze', snoozeHandler as EventListener);
    };
  }, [section.id, sectionIndex, emails, activeEmailIndex, hasMore, loadingMore, loading]); // eslint-disable-line

  const unreadCount = emails.filter((e) => e.isUnread).length;

  function formatLastUpdated(date: Date): string {
    const secs = Math.floor((Date.now() - date.getTime()) / 1000);
    if (secs < 10) return 'just now';
    if (secs < 60) return `${secs}s ago`;
    return `${Math.floor(secs / 60)}m ago`;
  }

  return (
    <div className="flex flex-col h-full" onClick={onSectionClick} style={{ cursor: 'default' }}>
      {/* Section header — hidden when parent renders its own tab bar */}
      {!hideHeader && (
        <div
          className="flex items-center justify-between px-4 py-3 flex-shrink-0"
          style={{
            borderBottom: '1px solid var(--border-subtle)',
            background: isActive ? 'var(--bg-surface)' : 'var(--bg-base)',
          }}
        >
          <div
            className="flex items-center gap-2 cursor-pointer select-none"
            onClick={(e) => { e.stopPropagation(); setCollapsed((v) => !v); }}
            title={collapsed ? 'expand' : 'collapse'}
          >
            <span
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: '11px',
                color: 'var(--text-muted)',
                display: 'inline-block',
                transition: 'transform 120ms ease',
                transform: collapsed ? 'rotate(-90deg)' : 'rotate(0deg)',
              }}
            >
              ▾
            </span>
            <span
              className="text-xs uppercase tracking-widest"
              style={{
                fontFamily: 'var(--font-mono)',
                color: isActive ? 'var(--text-primary)' : 'var(--text-muted)',
                letterSpacing: '0.12em',
                fontWeight: isActive ? '500' : '300',
              }}
            >
              {section.name}
            </span>
            {!loading && !error && unreadCount > 0 && (
              <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-accent)', fontSize: '11px', fontWeight: '600' }}>
                ({unreadCount})
              </span>
            )}
            {lastUpdated && (
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-muted)' }}>
                {formatLastUpdated(lastUpdated)}
              </span>
            )}
          </div>

        </div>
      )}

      {/* Email list */}
      {!collapsed && (
        <div className="flex-1 overflow-y-auto">
          {loading ? (
            <SectionSkeleton />
          ) : error ? (
            <div className="px-4 py-8 text-center">
              <p style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-error)' }}>{error}</p>
              <button onClick={() => loadEmails()} className="mt-2 underline" style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-secondary)' }}>
                retry
              </button>
            </div>
          ) : emails.length === 0 ? (
            <div className="px-4 py-8 text-center">
              <p style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-muted)' }}>all clear ✓</p>
            </div>
          ) : (
            <div>
              {(() => {
                const order: DayBucket[] = ['today', 'yesterday', 'earlier-week', 'archive'];
                const groups = new Map<DayBucket, { email: ParsedEmail; index: number }[]>();
                emails.forEach((email, index) => {
                  const b = dayBucket(email.date);
                  const arr = groups.get(b) ?? [];
                  arr.push({ email, index });
                  groups.set(b, arr);
                });
                return order
                  .filter((b) => (groups.get(b)?.length ?? 0) > 0)
                  .map((b) => {
                    const items = groups.get(b)!;
                    return (
                      <div key={b}>
                        <div
                          style={{
                            padding: '18px 24px 8px',
                            display: 'flex',
                            alignItems: 'baseline',
                            gap: '12px',
                            background: 'var(--bg-base)',
                            position: 'sticky',
                            top: 0,
                            zIndex: 1,
                          }}
                        >
                          <span
                            style={{
                              fontFamily: 'var(--font-serif)',
                              fontSize: '15px',
                              fontStyle: 'italic',
                              color: 'var(--text-primary)',
                              fontWeight: 500,
                              letterSpacing: '-0.005em',
                            }}
                          >
                            {bucketLabel(b)}
                          </span>
                          <div
                            style={{
                              flex: 1,
                              height: 1,
                              borderTop: '1px solid var(--border-subtle)',
                              transform: 'translateY(-4px)',
                            }}
                          />
                          <span
                            style={{
                              fontSize: '11px',
                              color: 'var(--text-muted)',
                              letterSpacing: '0.1em',
                              textTransform: 'uppercase',
                              fontFeatureSettings: '"tnum"',
                            }}
                          >
                            {items.length} {items.length === 1 ? 'letter' : 'letters'}
                          </span>
                        </div>
                        {items.map(({ email, index }) => (
                          <div
                            key={email.id}
                            ref={isActive && index === activeEmailIndex ? selectedRef : null}
                            style={{ scrollMarginTop: DAY_HEADING_PX }}
                          >
                            <EmailRow
                              email={email}
                              isSelected={isActive && index === activeEmailIndex}
                              sectionLabelIds={sectionLabelIds}
                              onClick={() => { onSectionClick(); onEmailSelect?.(index); openEmail(email); }}
                              onHover={() => { onSectionClick(); onEmailSelect?.(index); }}
                              onSwipeLeft={() => archiveEmail(email)}
                              onSwipeRight={() => {
                                onSectionClick();
                                onEmailSelect?.(index);
                                onRequestSnooze?.();
                              }}
                            />
                          </div>
                        ))}
                      </div>
                    );
                  });
              })()}
              {hasMore && (
                <div className="py-5 text-center">
                  <button
                    onClick={(e) => { e.stopPropagation(); loadMore(); }}
                    disabled={loadingMore}
                    className="px-4 py-2"
                    style={{ fontSize: '12px', color: 'var(--text-secondary)', border: '1px solid var(--border-default)', borderRadius: '6px' }}
                  >
                    {loadingMore ? 'loading…' : 'load more'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
