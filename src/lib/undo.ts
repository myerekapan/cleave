import { toast } from 'sonner';
import { getAccessToken, getActiveEmail } from '@/lib/gmail-token';

interface UndoEntry {
  account: string | null;
  run: (token: string) => Promise<void>;
  toastId?: string | number;
}

// Newest last. Each entry leaves when its own toast closes, so closing an old
// toast never cancels the undo of a newer one.
let stack: UndoEntry[] = [];

function forget(entry: UndoEntry) {
  stack = stack.filter((e) => e !== entry);
}

async function runUndo(entry: UndoEntry) {
  if (!stack.includes(entry)) return;
  forget(entry);
  toast.dismiss(entry.toastId);
  const token = getAccessToken();
  try {
    // The ids belong to the account the action was done in
    if (!token || entry.account !== getActiveEmail()) throw new Error('account changed');
    await entry.run(token);
  } catch {
    toast.error('undo failed');
  }
}

/** Show a toast for a finished action that can be undone by clicking it or pressing Z. */
export function offerUndo(message: string, run: UndoEntry['run']) {
  const entry: UndoEntry = { account: getActiveEmail(), run };
  stack.push(entry);
  entry.toastId = toast(message, {
    action: { label: 'undo (Z)', onClick: () => { void runUndo(entry); } },
    duration: 8000,
    onDismiss: () => forget(entry),
    onAutoClose: () => forget(entry),
  });
}

/** Undo the most recent action that is still on screen. Press again for the one before. */
export function undoLast() {
  const entry = stack[stack.length - 1];
  if (entry) void runUndo(entry);
}
