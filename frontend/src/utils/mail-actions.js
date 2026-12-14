import DOMPurify from 'dompurify';

/**
 * HTML-escape special characters for plain text content.
 */
function escapeHtml(str) {
  const text = String(str ?? '');
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Sanitize mail content: HTML-escape plain text, whitelist-sanitize HTML.
 */
function sanitizeContent(mail) {
  if (mail.message) {
    return DOMPurify.sanitize(mail.message);
  }
  if (mail.text) {
    return escapeHtml(mail.text);
  }
  return '';
}

function extractRawHeader(raw, headerName) {
  if (typeof raw !== 'string' || !raw) return '';
  const sep = raw.search(/\r?\n\r?\n/);
  const block = sep === -1 ? raw : raw.slice(0, sep);
  const lines = block.split(/\r?\n/);
  const target = headerName.toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    while (i + 1 < lines.length && /^[ \t]/.test(lines[i + 1])) {
      line += ' ' + lines[i + 1].trim();
      i++;
    }
    const idx = line.indexOf(':');
    if (idx > 0 && line.slice(0, idx).trim().toLowerCase() === target) {
      return line.slice(idx + 1).trim();
    }
  }
  return '';
}

function splitMessageIds(value) {
  if (typeof value !== 'string' || !value.trim()) return [];
  const matches = value.match(/<[^<>\s]+>/g);
  if (matches && matches.length > 0) return matches;
  return value.trim().split(/\s+/).filter(Boolean);
}

/**
 * Build the send-mail model for replying to an email.
 * @param {Object} mail - The mail object (curMail)
 * @param {string} replyLabel - Translated "Reply" label
 * @returns {Object} Fields to assign onto sendMailModel
 */
export function buildReplyModel(mail, replyLabel) {
  const emailRegex = /(.+?) <(.+?)>/;
  let toMail = mail.originalSource || '';
  let toName = "";
  const match = emailRegex.exec(mail.source);
  if (match) {
    toName = match[1];
    toMail = match[2];
  }
  const rawSubject = String(mail.subject || '').trim();
  const hasReplyPrefix = /^(re|回复|回覆)\s*[:：]/i.test(rawSubject);
  const subject = hasReplyPrefix ? rawSubject : `Re: ${rawSubject}`;

  const originalMessageId = String(
    mail.messageId || mail.message_id || extractRawHeader(mail.raw, 'message-id') || ''
  ).trim();
  const originalReferences = String(
    mail.references || extractRawHeader(mail.raw, 'references') || ''
  ).trim();
  const refChain = [
    ...splitMessageIds(originalReferences),
    ...(originalMessageId ? [originalMessageId] : []),
  ];
  const references = [...new Set(refChain)].join(' ');

  const safeContent = sanitizeContent(mail);
  return {
    toName,
    toMail,
    subject,
    inReplyTo: originalMessageId,
    references,
    contentType: mail.message ? 'html' : 'rich',
    content: safeContent
      ? `<p><br></p><blockquote>${safeContent}</blockquote><p><br></p>`
      : '',
  };
}

/**
 * Build the send-mail model for forwarding an email.
 * @param {Object} mail - The mail object (curMail)
 * @param {string} forwardLabel - Translated "Forward" label
 * @returns {Object} Fields to assign onto sendMailModel
 */
export function buildForwardModel(mail, forwardLabel) {
  return {
    subject: `${forwardLabel}: ${mail.subject}`,
    inReplyTo: '',
    references: '',
    contentType: mail.message ? 'html' : 'text',
    content: sanitizeContent(mail),
  };
}
