import DOMPurify from 'dompurify';

/**
 * Makes untrusted email HTML safe to insert into the app's own document.
 * Must be used for any email body rendered outside the sandboxed iframe:
 * script running here could read the Gmail tokens from browser storage.
 *
 * <style> is dropped as well, since its rules would apply to the whole app.
 */
export function sanitizeEmailHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'],
  });
}
