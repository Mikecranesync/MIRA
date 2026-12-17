# Twilio inbound voice setup

Observed in Twilio Console on 2026-12-17. Menus can change. Check [ConversationRelay onboarding](https://www.twilio.com/docs/voice/conversationrelay/onboarding) before replay.

## Observed browser path

1. Open [Console](https://console.twilio.com/). Use secure sign-in and MFA. Match the account in the switcher. Check View all accounts for a suspension even if the dashboard loads.
2. Check Billing Overview and Phone Numbers → Manage → Active numbers. A suspended trial with a negative balance blocked service. Recharge led to a missing page in this run. Upgrade Now reached Starting balance and Payment details. Verify amount and auto-recharge separately. Hand payment entry to the owner. Require success confirmation and recheck account access.
3. Reuse only an authorized dedicated line. If none exists, Phone Numbers → Manage → Buy a number. Select country, Voice and first part of number. A missing area code can have a local overlay. Verify recurring fees and emergency terms before approval. Dismiss an obstructing console tour with Remind me later. Require Number Purchased and confirm the same line on Configure. Do not send emergency test calls.
4. Voice → Settings → General → Predictive and Generative AI/ML Features Addendum. Check current state. For a new console look under Privacy & Security. Account-wide acceptance requires authority. If approved, enable, Save and reload to confirm Enabled.
5. On the number's Configure tab inspect Voice Configuration → A call comes in. The observed default was Twilio's welcome demo. Preserve the previous route privately. A purchased number with this route cannot reach MIRA.

## Proposed integration and verification

- For automation, check whether an authorized connector supports listing and updating IncomingPhoneNumber resources. Use the [official API](https://www.twilio.com/docs/phone-numbers/api/incomingphonenumber-resource) for supported fields. Check account-level agreements in Console. This API path was not exercised in the recorded run.
- For MIRA require a verified HTTPS POST /twilio/voice and secure WebSocket /ws/voice on the intended isolated deployment. Match the public signature URL. Reject unsigned requests and missing secrets. Confirm authentication and caller restrictions before switching. Never point Twilio at localhost, LAN addresses or an unverified tunnel.
- Change only the inbound voice route. Save and read back the exact POST destination. Keep messaging and unrelated routes intact. If tests fail, restore the recorded prior route when authorized and verify it.
- Within approved spend, test a real inbound call using synthetic data. Verify audible disclosure, unscripted turns, correction, interruption, wait and emergency preemption. Check caller-side audio, redacted call events and actual cost. Do not claim a successful call from HTTP status alone.
