import nodemailer from "nodemailer";
import type { AppConfig } from "../config.js";

interface WorkflowAlert {
  campaignId: string;
  runId: string;
  reason: "failed" | "interrupted";
}

export function createWorkflowAlertSender(config: AppConfig["sesAlerts"]) {
  if (!config) return async (_alert: WorkflowAlert) => {};
  const transport = nodemailer.createTransport({
    host: `email-smtp.${config.region}.amazonaws.com`,
    port: 465,
    secure: true,
    auth: { user: config.username, pass: config.password },
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    socketTimeout: 5_000,
  });

  return async ({ campaignId, runId, reason }: WorkflowAlert): Promise<void> => {
    try {
      await transport.sendMail({
        from: config.from,
        to: config.to,
        subject: `Tulivu workflow ${reason}`,
        text: [
          `A Tulivu campaign workflow was ${reason}.`,
          `Campaign ID: ${campaignId}`,
          `Run ID: ${runId}`,
          "Open Tulivu to review the run and resume it if appropriate.",
        ].join("\n"),
      });
    } catch (error) {
      // The run has already been persisted. Delivery failure must not change its state.
      console.error("Workflow alert delivery failed", {
        runId,
        reason,
        errorType: error instanceof Error ? error.name : "UnknownError",
      });
    }
  };
}
