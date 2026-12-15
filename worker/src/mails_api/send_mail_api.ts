import { Context, Hono } from 'hono'
import { verifyAddressToken } from '../address_auth';
import { createMimeMessage } from 'mimetext';
import { Resend } from 'resend';
import { Email, WorkerMailer, WorkerMailerOptions } from 'worker-mailer';

import i18n from '../i18n';
import { CONSTANTS } from '../constants'
import { getJsonSetting, getDomains, getBooleanValue, getJsonObjectValue, getDomainMapValue, getMailDomain, includesDomain } from '../utils';
import { GeoData } from '../models'
import { handleListQuery, isSendMailBindingEnabled, updateAddressUpdatedAt } from '../common'
import { getSendBalanceState, requestSendMailAccess } from './send_balance';
import { ensureSendMailLimit, increaseSendMailLimitCount } from './send_mail_limit_utils';


export const api = new Hono<HonoCustomType>()

api.post('/api/request_send_mail_access', async (c) => {
    const msgs = i18n.getMessagesbyContext(c);
    const { address } = c.get("jwtPayload")
    if (!address) {
        return c.text(msgs.AddressNotFoundMsg, 400)
    }
    const result = await requestSendMailAccess(c, address);
    if (result.status === "ok") {
        return c.json({ status: "ok" })
    }
    if (result.status === "already_requested") {
        return c.text(msgs.AlreadyRequestedMsg, 400)
    }
    return c.text(msgs.OperationFailedMsg, 500)
})

export type MailAttachmentInput = {
    filename?: string;
    content?: string | ArrayBuffer | Uint8Array;
    data?: string | ArrayBuffer | Uint8Array;
    type?: string;
    mimeType?: string;
    mime_type?: string;
    contentType?: string;
    content_type?: string;
    disposition?: string;
    inline?: boolean;
    contentId?: string;
    content_id?: string;
    cid?: string;
    encoding?: string;
};

type NormalizedAttachment = {
    filename: string;
    contentType: string;
    base64: string;
    inline: boolean;
    contentId?: string;
};

type SendMailPayload = {
    from_name: string,
    to_mail: string,
    to_name: string,
    subject: string,
    content: string,
    is_html: boolean,
    in_reply_to?: string,
    references?: string,
    attachments?: MailAttachmentInput[],
};

const sanitizeHeaderValue = (value?: string): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const cleaned = value.replace(/[\r\n]+/g, ' ').trim();
    return cleaned || undefined;
};

const bytesToBase64 = (bytes: Uint8Array): string => {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
};

const utf8ToBase64 = (text: string): string => bytesToBase64(new TextEncoder().encode(text));

const wrapBase64 = (b64: string): string =>
    b64.replace(/\s+/g, '').replace(/.{1,76}/g, '$&\r\n').trimEnd();

const normalizeAttachment = (
    att: MailAttachmentInput,
    index: number
): NormalizedAttachment | null => {
    if (!att || typeof att !== 'object') return null;
    const rawContent = att.content ?? att.data;
    if (rawContent === undefined || rawContent === null) return null;

    let base64 = '';
    if (rawContent instanceof Uint8Array) {
        base64 = bytesToBase64(rawContent);
    } else if (rawContent instanceof ArrayBuffer) {
        base64 = bytesToBase64(new Uint8Array(rawContent));
    } else if (typeof rawContent === 'string') {
        const enc = (att.encoding || '').toLowerCase();
        base64 = (enc === 'utf8' || enc === 'utf-8' || enc === 'text')
            ? utf8ToBase64(rawContent)
            : rawContent.replace(/\s+/g, '');
    } else {
        return null;
    }
    if (!base64) return null;

    const rawCid = sanitizeHeaderValue(att.contentId ?? att.content_id ?? att.cid);
    const cleanCid = rawCid ? rawCid.replace(/^<|>$/g, '').trim() : undefined;
    const disposition = (att.disposition || '').toLowerCase();
    const inline = att.inline === true || disposition === 'inline' || (disposition !== 'attachment' && Boolean(cleanCid));
    const contentType = sanitizeHeaderValue(
        att.contentType ?? att.content_type ?? att.type ?? att.mimeType ?? att.mime_type
    ) || 'application/octet-stream';
    const ext = contentType.split('/')[1]?.split(';')[0]?.replace(/[^a-z0-9]/gi, '') || 'bin';
    const filename = sanitizeHeaderValue(att.filename) || `${inline ? 'inline' : 'attachment'}-${index + 1}.${ext}`;

    return {
        filename,
        contentType,
        base64: wrapBase64(base64),
        inline,
        contentId: cleanCid || (inline ? `inline_${index + 1}` : undefined),
    };
};

type SmtpMailbox = string | { email: string; name?: string };

const parseMailboxAddress = (input: SmtpMailbox): { email: string; name?: string } => {
    if (typeof input !== 'string') {
        return { email: input.email.trim(), ...(input.name ? { name: input.name } : {}) };
    }
    const trimmed = input.trim();
    const m = /^(.+?)\s*<([^>]+)>$/.exec(trimmed);
    if (m) {
        return { name: m[1].replace(/^"|"$/g, '').trim(), email: m[2].trim() };
    }
    return { email: trimmed };
};

const toMailboxList = (input?: SmtpMailbox | SmtpMailbox[]): { email: string; name?: string }[] => {
    if (!input) return [];
    const arr = Array.isArray(input) ? input : [input];
    return arr.map(parseMailboxAddress).filter((m) => Boolean(m.email));
};

const applySmtpDotStuffing = (raw: string): string => {
    const crlf = raw.replace(/\r?\n/g, '\r\n');
    let stuffed = crlf.replace(/\r\n\./g, '\r\n..');
    if (stuffed.startsWith('.')) stuffed = `.${stuffed}`;
    return `${stuffed}\r\n.\r\n`;
};

export type SmtpRichMailOptions = {
    from: SmtpMailbox;
    to: SmtpMailbox | SmtpMailbox[];
    cc?: SmtpMailbox | SmtpMailbox[];
    bcc?: SmtpMailbox | SmtpMailbox[];
    replyTo?: SmtpMailbox;
    subject: string;
    text?: string;
    html?: string;
    headers?: Record<string, string>;
    attachments?: MailAttachmentInput[];
};

export const buildRichMimeMessage = (opts: SmtpRichMailOptions): {
    raw: string;
    from: { email: string; name?: string };
    to: { email: string; name?: string }[];
    cc: { email: string; name?: string }[];
    bcc: { email: string; name?: string }[];
} => {
    const from = parseMailboxAddress(opts.from);
    const to = toMailboxList(opts.to);
    const cc = toMailboxList(opts.cc);
    const bcc = toMailboxList(opts.bcc);

    const normalizedAtts = (opts.attachments || [])
        .map((att, idx) => normalizeAttachment(att, idx))
        .filter((att): att is NormalizedAttachment => att !== null);

    const html = opts.html;

    const msg = createMimeMessage();
    msg.setSender(from.name ? { name: from.name, addr: from.email } : from.email);
    msg.setRecipients(to.map((r) => (r.name ? { name: r.name, addr: r.email } : r.email)));
    if (cc.length) {
        msg.setCc(cc.map((r) => (r.name ? { name: r.name, addr: r.email } : r.email)));
    }
    if (opts.replyTo) {
        const reply = parseMailboxAddress(opts.replyTo);
        msg.setHeader('Reply-To', reply.name ? `"${reply.name.replace(/"/g, '\\"')}" <${reply.email}>` : reply.email);
    }
    msg.setSubject(opts.subject);
    if (opts.headers) {
        for (const [k, v] of Object.entries(opts.headers)) {
            if (k.toLowerCase() === 'bcc') continue;
            const cleanV = sanitizeHeaderValue(v);
            if (cleanV) msg.setHeader(k, cleanV);
        }
    }
    if (opts.text) {
        msg.addMessage({
            contentType: 'text/plain',
            encoding: 'base64',
            data: wrapBase64(utf8ToBase64(opts.text)),
        });
    }
    if (html) {
        msg.addMessage({
            contentType: 'text/html',
            encoding: 'base64',
            data: wrapBase64(utf8ToBase64(html)),
        });
    }
    for (const att of normalizedAtts) {
        msg.addAttachment({
            filename: att.filename,
            contentType: att.contentType,
            data: att.base64,
            encoding: 'base64',
            inline: att.inline,
            headers: att.contentId ? { 'Content-ID': `<${att.contentId}>` } : {},
        });
    }

    return { raw: msg.asRaw(), from, to, cc, bcc };
};

export const sendRichMailBySmtp = async (
    smtpOptions: WorkerMailerOptions,
    opts: SmtpRichMailOptions
): Promise<void> => {
    const built = buildRichMimeMessage(opts);
    const dotStuffed = applySmtpDotStuffing(built.raw);
    const mailer = await WorkerMailer.connect(smtpOptions);
    try {
        const email = new Email({
            from: built.from,
            to: built.to,
            ...(built.cc.length ? { cc: built.cc } : {}),
            ...(built.bcc.length ? { bcc: built.bcc } : {}),
            subject: opts.subject,
            text: ' ',
        });
        email.getEmailData = () => dotStuffed;
        (mailer as unknown as { emailToBeSent: { enqueue: (e: Email) => void } }).emailToBeSent.enqueue(email);
        await email.sent;
    } finally {
        await mailer.close();
    }
};

const buildReplyHeaders = (
    reqJson: Pick<SendMailPayload, 'in_reply_to' | 'references'>
): Record<string, string> | undefined => {
    const inReplyTo = sanitizeHeaderValue(reqJson.in_reply_to);
    const references = sanitizeHeaderValue(reqJson.references) || inReplyTo;
    const headers: Record<string, string> = {};
    if (inReplyTo) headers['In-Reply-To'] = inReplyTo;
    if (references) headers['References'] = references;
    return Object.keys(headers).length ? headers : undefined;
};

export const sendMailToVerifyAddress = async (
    c: Context<HonoCustomType>, address: string,
    reqJson: SendMailPayload
): Promise<void> => {
    const {
        from_name, to_mail, to_name,
        subject, content, is_html
    } = reqJson;
    const msg = createMimeMessage();
    msg.setSender(from_name ? { name: from_name, addr: address } : address);
    msg.setRecipient(to_name ? { name: to_name, addr: to_mail } : to_mail);
    msg.setSubject(subject);
    const replyHeaders = buildReplyHeaders(reqJson);
    if (replyHeaders) {
        for (const [k, v] of Object.entries(replyHeaders)) {
            msg.setHeader(k, v);
        }
    }
    msg.addMessage({
        contentType: is_html ? 'text/html' : 'text/plain',
        data: content
    });
    const { EmailMessage } = await import('cloudflare:email');
    const message = new EmailMessage(address, to_mail, msg.asRaw());
    await c.env.SEND_MAIL.send(message);
}

export const sendMailByBinding = async (
    c: Context<HonoCustomType>, address: string,
    reqJson: SendMailPayload
): Promise<void> => {
    const {
        from_name, to_mail, to_name,
        subject, content, is_html
    } = reqJson;
    const replyHeaders = buildReplyHeaders(reqJson);
    await c.env.SEND_MAIL.send({
        from: from_name ? { email: address, name: from_name } : address,
        to: to_name ? [`${to_name} <${to_mail}>`] : [to_mail],
        subject,
        ...(is_html ? { html: content } : { text: content }),
        ...(replyHeaders ? { headers: replyHeaders } : {}),
    });
}

const sendMailByResend = async (
    c: Context<HonoCustomType>, address: string,
    reqJson: SendMailPayload
): Promise<void> => {
    const mailDomain = getMailDomain(address);
    const token = c.env[
        `RESEND_TOKEN_${mailDomain.replace(/\./g, "_").toUpperCase()}`
    ] || c.env.RESEND_TOKEN;
    const resend = new Resend(token);
    const replyHeaders = buildReplyHeaders(reqJson);
    const { data, error } = await resend.emails.send({
        from: reqJson.from_name ? `${reqJson.from_name} <${address}>` : address,
        to: reqJson.to_name ? `${reqJson.to_name} <${reqJson.to_mail}>` : reqJson.to_mail,
        subject: reqJson.subject,
        ...(replyHeaders ? { headers: replyHeaders } : {}),
        ...(reqJson.is_html ? {
            html: reqJson.content,
        } : {
            text: reqJson.content,
        })
    });
    if (error) {
        throw new Error(`Resend error: ${error.name} ${error.message}`);
    }
    console.log(`Resend success: ${JSON.stringify(data)}`);
}

const sendMailBySmtp = async (
    c: Context<HonoCustomType>, address: string,
    reqJson: SendMailPayload,
    smtpOptions: WorkerMailerOptions
): Promise<void> => {
    const replyHeaders = buildReplyHeaders(reqJson);
    const hasAttachments = Array.isArray(reqJson.attachments) && reqJson.attachments.length > 0;
    if (hasAttachments) {
        await sendRichMailBySmtp(smtpOptions, {
            from: {
                name: reqJson.from_name,
                email: address,
            },
            to: {
                name: reqJson.to_name,
                email: reqJson.to_mail,
            },
            subject: reqJson.subject,
            text: reqJson.is_html ? undefined : reqJson.content,
            html: reqJson.is_html ? reqJson.content : undefined,
            headers: replyHeaders,
            attachments: reqJson.attachments,
        });
        return;
    }
    await WorkerMailer.send(
        smtpOptions,
        {
            from: {
                name: reqJson.from_name,
                email: address
            },
            to: {
                name: reqJson.to_name,
                email: reqJson.to_mail
            },
            subject: reqJson.subject,
            text: reqJson.is_html ? undefined : reqJson.content,
            html: reqJson.is_html ? reqJson.content : undefined,
            ...(replyHeaders ? { headers: replyHeaders } : {}),
        }
    )
}

export const sendMail = async (
    c: Context<HonoCustomType>, address: string,
    reqJson: SendMailPayload,
    options?: {
        isAdmin?: boolean
    }
): Promise<void> => {
    const msgs = i18n.getMessagesbyContext(c);
    if (!address) {
        throw new Error(msgs.AddressNotFoundMsg)
    }
    // check domain
    const mailDomain = getMailDomain(address);
    const domains = getDomains(c);
    if (!includesDomain(domains, mailDomain)) {
        throw new Error(msgs.InvalidDomainMsg)
    }
    const sendBalanceState = await getSendBalanceState(c, address, {
        isAdmin: options?.isAdmin,
    });
    if (sendBalanceState.needCheckBalance) {
        if (!sendBalanceState.balance || sendBalanceState.balance <= 0) {
            throw new Error(msgs.NoBalanceMsg)
        }
    }
    const {
        from_name, to_mail, to_name,
        subject, content, is_html
    } = reqJson;
    if (!to_mail) {
        throw new Error(msgs.InvalidToMailMsg)
    }
    // check SEND_BLOCK_LIST_KEY
    const sendBlockList = await getJsonSetting(c, CONSTANTS.SEND_BLOCK_LIST_KEY) as string[];
    if (sendBlockList && sendBlockList.some((item) => to_mail.includes(item))) {
        throw new Error(msgs.AddressBlockedMsg)
    }
    if (!subject) {
        throw new Error(msgs.SubjectEmptyMsg)
    }
    if (!content) {
        throw new Error(msgs.ContentEmptyMsg)
    }
    await ensureSendMailLimit(c);

    // send to verified address list, do not update balance
    const resendEnabled = c.env.RESEND_TOKEN || c.env[
        `RESEND_TOKEN_${mailDomain.replace(/\./g, "_").toUpperCase()}`
    ];
    // send by smtp
    const smtpConfigMap = getJsonObjectValue<Record<string, WorkerMailerOptions>>(c.env.SMTP_CONFIG);
    const smtpConfig = getDomainMapValue(smtpConfigMap, mailDomain);
    // send by verified address list
    let sendByVerifiedAddressList = false;
    if (c.env.SEND_MAIL) {
        const verifiedAddressList = await getJsonSetting(c, CONSTANTS.VERIFIED_ADDRESS_LIST_KEY) || [];
        if (verifiedAddressList.includes(to_mail)) {
            await sendMailToVerifyAddress(c, address, reqJson);
            sendByVerifiedAddressList = true;
        }
    }
    const sendMailBindingEnabled = isSendMailBindingEnabled(c, mailDomain);

    // send mail workflow
    if (sendByVerifiedAddressList) {
        // do not update balance
    }
    // send by resend
    else if (resendEnabled) {
        await sendMailByResend(c, address, reqJson);
    }
    else if (smtpConfig) {
        await sendMailBySmtp(c, address, reqJson, smtpConfig);
    }
    else if (sendMailBindingEnabled) {
        await sendMailByBinding(c, address, reqJson);
    }
    else {
        throw new Error(`${msgs.EnableResendOrSmtpOrSendMailMsg} (${mailDomain})`);
    }
    await increaseSendMailLimitCount(c);

    // update balance
    if (!sendByVerifiedAddressList && sendBalanceState.needCheckBalance) {
        try {
            const { success } = await c.env.DB.prepare(
                `UPDATE address_sender SET balance = balance - 1 where address = ?`
            ).bind(address).run();
            if (!success) {
                console.warn(`Failed to update balance for ${address}`);
            }
        } catch (e) {
            console.warn(`Failed to update balance for ${address}`);
        }
    }
    // update address updated_at
    updateAddressUpdatedAt(c, address);
    // save to sendbox
    try {
        const reqIp = c.req.raw.headers.get("cf-connecting-ip")
        const geoData = new GeoData(reqIp, c.req.raw.cf as any);
        const { attachments: rawAttachments, ...sendboxPayload } = reqJson;
        const body = {
            version: "v2",
            ...sendboxPayload,
            ...(Array.isArray(rawAttachments) && rawAttachments.length ? {
                attachments: rawAttachments.map((att) => ({
                    filename: att.filename,
                    contentType: att.contentType ?? att.content_type ?? att.type ?? att.mimeType,
                    disposition: att.disposition,
                    contentId: att.contentId ?? att.content_id ?? att.cid,
                })),
            } : {}),
            geoData: geoData,
        };
        const { success: success2 } = await c.env.DB.prepare(
            `INSERT INTO sendbox (address, raw) VALUES (?, ?)`
        ).bind(address, JSON.stringify(body)).run();
        if (!success2) {
            console.warn(`Failed to save to sendbox for ${address}`);
        }
    } catch (e) {
        console.warn(`Failed to save to sendbox for ${address}`);
    }
}

api.post('/api/send_mail', async (c) => {
    const { address } = c.get("jwtPayload")
    const reqJson = await c.req.json();
    try {
        await sendMail(c, address, reqJson);
    } catch (e) {
        console.error("Failed to send mail", e);
        return c.text(`Failed to send mail ${(e as Error).message}`, 400)
    }
    return c.json({ status: "ok" })
})

api.post('/external/api/send_mail', async (c) => {
    const body = await c.req.json();
    try {
        const { address } = await verifyAddressToken(c, body?.token);
        const { from_name, to_mail, to_name, subject, content, is_html, in_reply_to, references, attachments } = body;
        const reqJson = { from_name, to_mail, to_name, subject, content, is_html, in_reply_to, references, attachments };
        await sendMail(c, address as string, reqJson);
        return c.json({ status: "ok" })
    } catch (e) {
        console.error("Failed to send mail", e);
        return c.text(`Failed to send mail ${(e as Error).message}`, 400)
    }
})

export const getSendbox = async (
    c: Context<HonoCustomType>,
    address: string, limit: string, offset: string
): Promise<Response> => {
    if (!address) {
        return c.json({ "error": "No address" }, 400)
    }
    return await handleListQuery(c,
        `SELECT * FROM sendbox where address = ? `,
        `SELECT count(*) as count FROM sendbox where address = ? `,
        [address], limit, offset
    );
}

api.get('/api/sendbox', async (c) => {
    const { address } = c.get("jwtPayload")
    const { limit, offset } = c.req.query();
    return getSendbox(c, address, limit, offset);
})

api.delete('/api/sendbox/:id', async (c) => {
    const msgs = i18n.getMessagesbyContext(c);
    if (!getBooleanValue(c.env.ENABLE_USER_DELETE_EMAIL)) {
        return c.text(msgs.UserDeleteEmailDisabledMsg, 403)
    }
    const { address } = c.get("jwtPayload")
    const { id } = c.req.param();
    const { success } = await c.env.DB.prepare(
        `DELETE FROM sendbox WHERE address = ? and id = ? `
    ).bind(address, id).run();
    return c.json({
        success: success
    })
})
