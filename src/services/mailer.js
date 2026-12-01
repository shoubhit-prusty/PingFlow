import nodemailer from 'nodemailer';
import { config } from '../utils/config.js';

// SMTP transport. Locally this is MailHog, which accepts everything and shows
// it at http://localhost:8025 instead of really sending.
const transporter = nodemailer.createTransport({
  host: config.SMTP_HOST,
  port: config.SMTP_PORT,
  secure: false, // MailHog speaks plain SMTP
});

// messageId: we pass a stable id per delivery, so a resend after a crash
// carries the same Message-ID and a receiver CAN recognise the duplicate.
export function sendEmail({ to, subject, html, messageId, from = config.SMTP_FROM, headers }) {
  return transporter.sendMail({ from, to, subject, html, messageId, headers });
}

export function closeMailer() {
  transporter.close();
}
