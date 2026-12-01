import nodemailer, { type Transporter } from "nodemailer";

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface MailerConfig {
  host: string;
  port: number;
  from: string;
}

export interface Mailer {
  sendMail(message: MailMessage): Promise<void>;
  close(): void;
}

/** Creates a Nodemailer-backed mailer targeting Mailpit/SMTP or an injected test transport. */
export function createMailer(
  config: MailerConfig,
  transport: Transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: false,
  }),
): Mailer {
  return {
    async sendMail(message: MailMessage): Promise<void> {
      await transport.sendMail({
        from: config.from,
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
      });
    },

    close(): void {
      transport.close();
    },
  };
}
