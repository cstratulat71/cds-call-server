# CDS Call Server

Single-file Node server (`server.js`) for the CDS call portal.

## Call summaries

When a call reaches `SUMMARY_READY`, or when the caller hangs up after speaking, the server asks xAI for a short plain-text summary and texts it from the called customer number. The SMS is GSM-7 and capped at 306 characters, in the form `<Business name> call: <short summary>` (or `call (ended early)`). If the model call fails, a trimmed caller transcript is sent instead.

The portal Summary column shows that short summary. The full transcript is stored on the call and shown under **Full transcript**. `SUMMARY_READY` and `TRANSFER_NOW` are stripped from stored text. If the call ends with no caller speech, the portal logs `Missed/hung up - no message` and no SMS is sent.

Existing `XAI_API_KEY` is used for the summary request. Optional `XAI_SUMMARY_MODEL` defaults to `grok-4.7`. No new Render settings are required.

## Recordings

Each portal call should show a **Play** link for that call's recording.

Twilio recording status callbacks do **not** include `To`. `POST /recording` therefore:

1. Accepts `RecordingStatus=completed` (or a missing status).
2. Looks up `Calls/{CallSid}` with `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN`.
3. Extracts the E.164 number from `to` (`+1…` or `sip:+1…@…`).
4. Attaches the recording to the most recent call for that number that still has no recording and whose time is within about 15 minutes of the Twilio call start. If none match, it creates `{ time, summary: '(no summary)', recording }`.
5. Stores `recordingSid` and `callSid`. The same `RecordingSid` is never attached twice.
6. Always returns 200.

Elastic SIP Trunk numbers (for example Inter Jump `+19452125796`) do not send a recording callback. When a call summary is saved, the server stores both the display time and an ISO timestamp, then retries a Twilio lookup at about 60 seconds, 3 minutes, and 10 minutes. That lookup lists recent calls whose `to` contains the number and attaches completed recordings with the same matcher.

The portal never links to raw `api.twilio.com` URLs. **Play** goes to `GET /recordings/:recordingSid`, which requires the existing session login, checks that the user is an admin or owns that number, and streams the mp3 from Twilio.

No extra Render or Twilio settings are required if recording is already enabled on the TwiML Dial (`recordingStatusCallback` → `/recording`) and on the SIP trunk, and the existing Twilio credentials are set.
