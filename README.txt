MAPS LEAD EXPORTER  (v1.4.4)
==========================

Install (free, no store needed)
1. Open Chrome and go to   chrome://extensions
2. Turn on "Developer mode" (top right).
3. Click "Load unpacked" and select this folder (the one that contains manifest.json).
   Updating from v1.0? Replace the old folder's files with these, then click the refresh icon on the extension card.
4. Open Google Maps in a tab. If it was already open, press F5 once so the extension loads.
   IMPORTANT: after every update (refresh icon in chrome://extensions) press F5 on the Maps tab again,
   otherwise the old version of the script keeps running in that tab.
   Set Google Maps to English (the extension reads some English labels).

Use
1. Search for businesses on Google Maps, e.g. "dentists in Port Harcourt".
2. Click the extension icon, then Start.
   - Leave "Open each place..." OFF for a fast run: name, category, rating, address, and often phone/website.
   - Turn it ON to open every place and read phone, website and address from its details panel (slower).
   - Tick "Also read the latest review date" to open each place's Reviews tab, sort by Newest and read the newest
     review. Google only shows relative times ("3 months ago"), so the sheet has that text plus an approximate
     date worked out on the day of the run. The date is blank if it could not be read reliably.
   - Sponsored (ad) listings are never opened, because clicking an ad listing counts as an ad click for the
     advertiser. They are still collected from the list card (no review date).
3. Want more? Search something else on Google Maps and press Start again. New businesses are ADDED to the
   same list; businesses already collected are skipped, so there are no duplicates across runs.
   "Max places per run" counts new businesses plus updated ones.
   Businesses collected in an earlier run that have no review date yet are NOT skipped when "Also read the latest
   review date" is ticked: they are opened again and the review columns are filled in (the status line shows
   how many were "updated"). Places that already have a review date are skipped as duplicates.
4. Choose the export format (Excel .xlsx or CSV) and press Export.
   Columns: Name, Category, Rating, Reviews, Address, Phone, Website, Latest Review, Latest Review Date (approx.),
   Review Note, Google Maps URL, Checked, Approved.
   Review Note says why a review date is blank: sponsored listing, no reviews, or the reason the read failed.
   A failed read is retried once automatically. To retry the rest later, run the same search again with the
   review box ticked: places with no review date are opened again (sponsored ones never are).
   Checked and Approved start as "No" on every row. In the Excel file each cell is a Yes/No dropdown (click the cell, then the
   arrow). CSV files cannot hold dropdowns, so the CSV just contains the text "No" to edit by hand.
5. "Clear all" empties the list so the next run starts fresh. Stop ends a run early.
   Results are kept if you close the popup or the browser.

How duplicates are detected
A business is a duplicate if Google's internal place id matches one already collected, or if the name and address
match. Two different branches of the same chain are kept as separate businesses.

If a column comes back empty
Google changes its page often. Open the popup > Troubleshooting:
 - "Check page" shows what the extension can find.
 - "Test review date": open one business, press it, and it reports each step of the review-date read
   (and the sort menu markup if that step fails). The report is copied to the clipboard.
 - "Copy sample card HTML" / "Copy open place HTML" copies the exact markup so selectors can be fixed.

Notes
- Reading Google Maps pages automatically is against Google's terms of service. Use small runs at a normal pace
  and do not keep the delay low. Business emails/phones that belong to people are personal data (NDPA, GDPR).
- The extension does not hide itself or get around blocks. If Google shows a CAPTCHA, stop.
