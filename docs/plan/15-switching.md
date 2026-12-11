# 15 Switch from DoubleTick, and Google Sheets

## A. Switching
1. Import wizard (Contacts → Import): upload CSV, match columns by dropdown with good guesses (phone, mobile, name, tags, opted in), choose a default country for numbers without one, preview 10 rows, then import. Report rows skipped and why, downloadable.
2. Ask consent plainly: "Did these people agree to get messages from you?" Yes records `consent_source = 'import <file> <date> by <user>'`; No or Not sure imports without opt-in. A STOP is never overridden.
3. Import quick replies by CSV too, and products if task 13 is done.
4. `docs/SWITCHING.md`: how to export from DoubleTick, how to move the number, what doesn't come across (chat history). Check the steps against Meta's and DoubleTick's current docs, and advise testing with a new number first.

## B. Google Sheets
1. Connector type `google_sheets`: the admin makes a Google service account, uploads its JSON (sealed like other secrets) and shares the sheet with its email. No OAuth screen, so it works self-hosted. Sign the JWT with `node:crypto`; no dependency. Fixed Google hosts only.
2. Out: append a row when a form is submitted, an order is placed or a contact is tagged. Pick the sheet and columns. Queue and retry like task 01, and guard cells starting with `= + - @` the way `toCsv` does.
3. In: read a sheet every 15 minutes, add or update contacts by phone, under the same consent rules.
4. A bot step "Add to sheet".

## C. WooCommerce
Signed webhooks (`x-wc-webhook-signature`), sharing refactored order logic with `handleShopify`.

## Tests
Numbers with and without country codes; duplicates; consent rules; an unshared sheet gives a clear message; the Google key never leaves the server; a wrong WooCommerce signature is refused.
