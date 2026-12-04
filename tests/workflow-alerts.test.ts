import nodemailer from "nodemailer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkflowAlertSender } from "../server/services/workflow-alerts.js";

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock("nodemailer", () => ({ default: { createTransport: vi.fn(() => ({ sendMail })) } }));

const config = {
  region: "us-west-2",
  from: "alerts@example.com",
  to: "ops@example.com",
  username: "smtp-user",
  password: "smtp-password",
};
const alert = { campaignId: "campaign-1", runId: "run-1", reason: "failed" } as const;

beforeEach(() => vi.clearAllMocks());

describe("workflow alerts", () => {
  it("uses TLS to send a minimal operational alert", async () => {
    sendMail.mockResolvedValueOnce({ messageId: "message-1" });
    await createWorkflowAlertSender(config)(alert);

    expect(nodemailer.createTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: "email-smtp.us-west-2.amazonaws.com",
      port: 465,
      secure: true,
    }));
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: config.from,
      to: config.to,
      text: expect.stringContaining("Run ID: run-1"),
    }));
  });

  it("contains failures in email delivery", async () => {
    sendMail.mockRejectedValueOnce(new Error("provider unavailable"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(createWorkflowAlertSender(config)(alert)).resolves.toBeUndefined();
      expect(log).toHaveBeenCalledWith("Workflow alert delivery failed", expect.objectContaining({ runId: "run-1" }));
    } finally {
      log.mockRestore();
    }
  });
});
