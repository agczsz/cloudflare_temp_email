import PostalMime from 'postal-mime';

function humanFileSize(size) {
    const i = size === 0 ? 0 : Math.floor(Math.log(size) / Math.log(1024));
    return parseFloat((size / Math.pow(1024, i)).toFixed(2)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i];
}

function extractHeaderFromRaw(raw, headerName) {
    if (typeof raw !== 'string' || !raw) return '';
    const sepIndex = raw.search(/\r?\n\r?\n/);
    const headerBlock = sepIndex === -1 ? raw : raw.slice(0, sepIndex);
    const lines = headerBlock.split(/\r?\n/);
    const target = headerName.toLowerCase();
    for (let i = 0; i < lines.length; i++) {
        let line = lines[i];
        while (i + 1 < lines.length && /^[ \t]/.test(lines[i + 1])) {
            line += ' ' + lines[i + 1].trim();
            i++;
        }
        const colon = line.indexOf(':');
        if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === target) {
            return line.slice(colon + 1).trim();
        }
    }
    return '';
}

function getHeaderFromList(headers, headerName) {
    if (!Array.isArray(headers)) return '';
    const target = headerName.toLowerCase();
    for (const h of headers) {
        const key = String(h?.key ?? h?.name ?? '').toLowerCase();
        if (key === target) {
            return String(h?.value ?? '').trim();
        }
    }
    return '';
}

export async function processItem(item) {
    // Try to parse the email using mail-parser-wasm
    item.originalSource = item.source;
    item.messageId = extractHeaderFromRaw(item.raw, 'message-id');
    item.inReplyTo = extractHeaderFromRaw(item.raw, 'in-reply-to');
    item.references = extractHeaderFromRaw(item.raw, 'references');
    try {
        const { parse_message } = await import('mail-parser-wasm');
        const parsedEmail = parse_message(item.raw);
        item.source = parsedEmail.sender || item.source;
        item.subject = parsedEmail.subject || '';
        item.messageId = getHeaderFromList(parsedEmail.headers, 'message-id') || item.messageId;
        item.inReplyTo = getHeaderFromList(parsedEmail.headers, 'in-reply-to') || item.inReplyTo;
        item.references = getHeaderFromList(parsedEmail.headers, 'references') || item.references;
        item.message = parsedEmail.body_html || parsedEmail.text || '';
        item.text = parsedEmail.text || '';
        item.bodyFormat = parsedEmail.bodyFormat;
        item.attachments = parsedEmail.attachments?.map((a_item) => {
            const blob = new Blob(
                [a_item.content],
                { type: a_item.content_type || 'application/octet-stream' }
            );
            const blob_url = URL.createObjectURL(blob);
            if (a_item.content_id && a_item.content_id.length > 0) {
                item.message = item.message.replace(`cid:${a_item.content_id}`, blob_url);
            }
            return {
                id: a_item.content_id || Math.random().toString(36).substring(2, 15),
                filename: a_item.filename || a_item.content_id || "",
                size: humanFileSize(a_item.content?.length || 0),
                url: blob_url,
                blob: blob
            }
        }) || [];
    } catch (error) {
        console.log('Error parsing email with mail-parser-wasm');
        console.error(error);
    }
    if (item.subject && item.subject.length > 0 && item.message && item.message.length > 0) {
        return item;
    }
    // Fallback to PostalMime
    try {
        const parsedEmail = await PostalMime.parse(item.raw);
        item.source = parsedEmail.from?.address || item.source;
        if (parsedEmail.from?.address && parsedEmail.from.name) {
            item.source = `${parsedEmail.from.name} <${parsedEmail.from.address}>`;
        }
        item.subjectIsPlaceholder = !parsedEmail.subject;
        item.subject = parsedEmail.subject || 'No Subject';
        item.messageId = parsedEmail.messageId || getHeaderFromList(parsedEmail.headers, 'message-id') || item.messageId;
        item.inReplyTo = parsedEmail.inReplyTo || getHeaderFromList(parsedEmail.headers, 'in-reply-to') || item.inReplyTo;
        item.references = parsedEmail.references || getHeaderFromList(parsedEmail.headers, 'references') || item.references;
        item.message = parsedEmail.html || parsedEmail.text || item.raw;
        item.text = parsedEmail.text || '';
        item.bodyFormat = parsedEmail.html ? 'html' : undefined;
        if (parsedEmail.text) item.bodyFormat = parsedEmail.html ? 'both' : 'text';
        item.attachments = parsedEmail.attachments?.map((a_item) => {
            const blob = new Blob(
                [a_item.content],
                { type: a_item.mimeType || 'application/octet-stream' }
            );
            const blob_url = URL.createObjectURL(blob)
            if (a_item.contentId && a_item.contentId.length > 0) {
                item.message = item.message.replace(`cid:${a_item.contentId}`, blob_url);
            }
            return {
                id: a_item.contentId || Math.random().toString(36).substring(2, 15),
                filename: a_item.filename || a_item.contentId || "",
                size: humanFileSize(a_item.content?.length || 0),
                url: blob_url,
                blob: blob
            }
        }) || [];
    } catch (error) {
        console.log('Error parsing email with PostalMime');
        console.error(error);
        item.subjectIsPlaceholder = true;
        item.subject = 'No Subject';
        item.message = item.raw;
    }
    return item;
}

export function getDownloadEmlUrl(raw) {
    return URL.createObjectURL(
        new Blob([raw], { type: 'text/plain' }
        ))
}

