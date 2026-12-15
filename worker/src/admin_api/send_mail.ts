import { Context } from "hono";
import { WorkerMailerOptions } from "worker-mailer";
import { isSendMailBindingEnabled } from "../common";
import i18n from "../i18n";
import { sendMail, sendRichMailBySmtp } from "../mails_api/send_mail_api";
import { ensureSendMailLimit, increaseSendMailLimitCount } from "../mails_api/send_mail_limit_utils";
import { getDomainMapValue, getJsonObjectValue, getMailDomain } from "../utils";
import { decodeBase64Attachment } from "./send_mail_attachments";

const getAdminSendMailErrorMessage = (
    msgs: ReturnType<typeof i18n.getMessagesbyContext>,
    error: unknown
): string => {
    const message = error instanceof Error ? error.message : "";
    return Object.values(msgs).includes(message)
        ? message
        : msgs.OperationFailedMsg;
}

export const sendMailbyAdmin = async (c: Context<HonoCustomType>) => {
    const msgs = i18n.getMessagesbyContext(c);
    let reqJson;
    try {
        reqJson = await c.req.json();
    } catch (e) {
        console.error("Admin send_mail invalid json", e);
        return c.text(msgs.InvalidInputMsg, 400)
    }
    const {
        from_name, from_mail,
        to_mail, to_name,
        subject, content, is_html,
        in_reply_to, references,
        attachments,
    } = reqJson;
    try {
        await sendMail(c, from_mail, {
            from_name: from_name,
            to_name: to_name,
            to_mail: to_mail,
            subject: subject,
            content: content,
            is_html: is_html,
            in_reply_to: in_reply_to,
            references: references,
            attachments: attachments,
        }, {
            isAdmin: true
        })
    } catch (e) {
        console.error("Admin send_mail failed", e);
        return c.text(getAdminSendMailErrorMessage(msgs, e), 400)
    }
    return c.json({ status: "ok" });
}

export const sendMailByBindingAdmin = async (c: Context<HonoCustomType>) => {
    const msgs = i18n.getMessagesbyContext(c);
    const smtpConfigMap = getJsonObjectValue<Record<string, WorkerMailerOptions>>(c.env.SMTP_CONFIG);
    if (!c.env.SEND_MAIL && !smtpConfigMap) {
        return c.text(msgs.EnableSendMailMsg, 400)
    }
    let reqJson;
    try {
        reqJson = await c.req.json();
    } catch (e) {
        console.error("Admin raw send_mail invalid json", e);
        return c.text(msgs.InvalidInputMsg, 400)
    }
    const {
        from, to, subject,
        html, text,
        cc, bcc, replyTo,
        attachments, headers,
    } = reqJson;
    if (!from || !to || !subject || (!html && !text)) {
        return c.text(msgs.InvalidInputMsg, 400)
    }
    const fromMail = typeof from === "string" ? from : from?.email;
    const mailDomain = getMailDomain(fromMail);
    if (!mailDomain) {
        return c.text(msgs.InvalidInputMsg, 400)
    }
    const smtpConfig = getDomainMapValue(smtpConfigMap, mailDomain);
    const canUseBinding = Boolean(c.env.SEND_MAIL && isSendMailBindingEnabled(c, mailDomain));
    if (!canUseBinding && !smtpConfig) {
        return c.text(msgs.EnableSendMailForDomainMsg, 400)
    }
    try {
        await ensureSendMailLimit(c);
        if (canUseBinding) {
            await c.env.SEND_MAIL.send({
                from,
                to,
                subject,
                ...(html ? { html } : {}),
                ...(text ? { text } : {}),
                ...(cc ? { cc } : {}),
                ...(bcc ? { bcc } : {}),
                ...(replyTo ? { replyTo } : {}),
                ...(attachments && attachments.length ? { attachments: attachments.map(decodeBase64Attachment) } : {}),
                ...(headers ? { headers } : {}),
            });
        } else if (smtpConfig) {
            await sendRichMailBySmtp(smtpConfig, {
                from,
                to,
                subject,
                ...(html ? { html } : {}),
                ...(text ? { text } : {}),
                ...(cc ? { cc } : {}),
                ...(bcc ? { bcc } : {}),
                ...(replyTo ? { replyTo } : {}),
                ...(attachments && attachments.length ? { attachments } : {}),
                ...(headers ? { headers } : {}),
            });
        }
        await increaseSendMailLimitCount(c);
    } catch (e) {
        console.error("Admin raw send_mail failed", e);
        return c.text(getAdminSendMailErrorMessage(msgs, e), 400)
    }
    return c.json({ status: "ok" });
}
