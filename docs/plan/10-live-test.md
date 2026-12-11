# 10 Live test on a real number

**The owner does:** a Meta developer app with WhatsApp added, a test number, a public HTTPS address (a tunnel such as `cloudflared` is fine), and two phones. Connect it with the wizard from 09. **Never paste tokens into a chat with Claude;** type them into the app.

**Sonnet does:** create `docs/LIVE-TEST.md` with this table, help the owner run it, record date and result, and turn each failure into a fix with a test built from the real payload (phone numbers and names replaced).

| # | Try | Pass when |
| --- | --- | --- |
| 1 | Text both ways | Appears within 3 s; ticks go to read |
| 2 | Photo, voice note, video, PDF both ways | Play or open on both sides |
| 3 | React, reply to a message | Shown both ways |
| 4 | Message from a phone with a WhatsApp username | Shown, and can be answered |
| 5 | Template with image, variable and link | Looks right on the phone |
| 6 | New template submitted | Status updates by itself |
| 7 | Button bot, and a Form | Answers saved to the contact |
| 8 | STOP, then a broadcast, then START | Skipped, then allowed |
| 9 | Broadcast to 5 people | Counts match the phones |
| 10 | Stop the server for 5 minutes while messages arrive | All arrive once |
| 11 | Wrong token | Clear banner; recovers when fixed |
| 12 | Message after 24 hours | Blocked; template works |
| 13 | Call both ways, if the number allows calling | Audio both ways |

Update the README to say which features are live-tested. Don't start stage 3 while 1–10 have failures.
