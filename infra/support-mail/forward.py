import logging
import os
import re
from email import policy
from email.message import EmailMessage
from email.parser import BytesHeaderParser
from email.utils import parseaddr

import boto3
from botocore.config import Config

log = logging.getLogger(__name__)
log.setLevel(logging.INFO)
sdk_config = Config(connect_timeout=3, read_timeout=15, retries={"mode": "standard", "max_attempts": 2})
s3 = boto3.client("s3", config=sdk_config)
ses = boto3.client("ses", config=sdk_config)

SUPPORT = "hello@tulivu.app"
SENDER = "support-forwarder@tulivu.app"
DESTINATION = os.environ["FORWARD_TO"]
BUCKET = os.environ["MAIL_BUCKET"]
MAX_ORIGINAL_BYTES = 25 * 1024 * 1024


def handler(event, _context):
    for record in event["Records"]:
        inbound = record["ses"]
        receipt = inbound["receipt"]
        if SUPPORT not in [address.lower() for address in receipt["recipients"]]:
            continue
        message_id = inbound["mail"]["messageId"]
        if not re.fullmatch(r"[0-9A-Za-z-]{1,200}", message_id):
            raise ValueError("Malformed SES message ID")
        if any(receipt[name]["status"] == "FAIL" for name in ("virusVerdict", "spamVerdict")):
            log.info("Filtered SES message %s", message_id)
            continue

        stored = s3.get_object(Bucket=BUCKET, Key=f"inbound/{message_id}")
        with stored["Body"] as body:
            raw = body.read(MAX_ORIGINAL_BYTES + 1)
        headers = BytesHeaderParser(policy=policy.default).parsebytes(raw)
        subject = " ".join(str(headers.get("Subject") or "(no subject)").split())[:250]
        sender = parseaddr(str(headers.get("Reply-To") or headers.get("From") or ""))[1]
        message = EmailMessage(policy=policy.SMTP)
        message["From"] = SENDER
        message["To"] = DESTINATION
        message["Subject"] = f"[Tulivu support] {subject}"
        if re.fullmatch(r"[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+", sender) and sender.lower() not in {SUPPORT, SENDER, DESTINATION.lower()}:
            message["Reply-To"] = sender

        if len(raw) <= MAX_ORIGINAL_BYTES:
            message.set_content(
                f"Mail received at {SUPPORT}. The original message and its attachments are enclosed.\n"
                f"Original sender: {sender or 'Unavailable'}\n"
            )
            message.add_attachment(raw, maintype="application", subtype="octet-stream", filename="original.eml")
        else:
            message.set_content(
                f"An email to {SUPPORT} was too large to attach. It is stored in the private support mail bucket.\n"
                f"SES message ID: {message_id}\n"
            )
        response = ses.send_raw_email(
            Source=SENDER,
            Destinations=[DESTINATION],
            RawMessage={"Data": message.as_bytes()},
        )
        log.info("Forwarded SES message %s as %s", message_id, response["MessageId"])
