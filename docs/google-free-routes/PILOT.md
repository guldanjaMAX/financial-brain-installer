# Personal Google pilot

Use one test Gmail account, one isolated test Brain, and a dedicated test computer user. Put one made-up email, one made-up document in a test Drive folder, and one made-up event in the primary calendar. Give each a different search phrase. Configure the test Brain to read only the intended test sources. Budget 30–45 minutes of hands-on work before the wait. Times below are estimates.

Google says a Personal app can authorize only the account that creates it and is exempt from verification and the seven-day test-token expiry. The three scopes below are documented read-only scopes. Together these docs support trying all three against the creator's account. The pilot must prove the actual grant and day-8 reads in this Brain. Google still lists other reasons a refresh grant can stop working, including revocation or a password change when Gmail access is granted. [Personal audience](https://support.google.com/cloud/answer/15544987#personal-mode) · [Token expiration](https://developers.google.com/identity/protocols/oauth2#expiration) · [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes) · [Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [Calendar scopes](https://developers.google.com/workspace/calendar/api/auth)

## Day 1

1. **2 min.** In a browser profile for the test Gmail account, open the Personal mode setup page. Check the account at the top right. If the page offers a **Personal mode project** menu, click **Create a new project**. For a first Personal project Google creates it when you continue. [Personal setup](https://console.cloud.google.com/auth/overview/personal) · [Google instructions](https://support.google.com/cloud/answer/15544987)
2. **3 min.** Set **Application type** to **Desktop app**. Review the terms, select the checkbox if you accept, and click **Continue**. The OAuth client is for this local read-only connector. [Personal setup](https://support.google.com/cloud/answer/15544987) · [Desktop OAuth flow](https://developers.google.com/identity/protocols/oauth2/native-app)
3. **2 min.** In **OAuth client created**, click **Download JSON** before closing the window. Save locally outside Git and cloud sync, with the neutral name `google-client.json`. Keep the file private. [Download instructions](https://support.google.com/cloud/answer/15544987)
4. **6 min.** In Cloud Console select the new project in the project picker. Open **Menu → APIs & Services → Library**. Search **Gmail API**, click the match, then click **Enable** if offered. Return to **Library** and repeat for **Google Drive API** and **Google Calendar API**. Standard use of the three APIs is available without an additional API charge. Keep this pilot within standard quotas and stop if the console asks for billing. [Enable APIs](https://cloud.google.com/apis/docs/getting-started#enabling_apis) · [Gmail quota](https://developers.google.com/workspace/gmail/api/reference/quota) · [Drive quota](https://developers.google.com/workspace/drive/api/guides/limits) · [Calendar quota](https://developers.google.com/workspace/calendar/api/guides/quota)
5. **4 min.** If the console offers **Google Auth Platform → Data Access → Add or Remove Scopes**, select the three scopes below, then click **Update** and **Save** where shown. Record whether that screen was available. The Desktop sign-in requests these exact scopes. There is no publishing status to set for Personal. [Data Access](https://developers.google.com/workspace/guides/configure-oauth-consent) · [Personal audience](https://support.google.com/cloud/answer/15544987)

   - `https://www.googleapis.com/auth/gmail.readonly`
   - `https://www.googleapis.com/auth/drive.readonly`
   - `https://www.googleapis.com/auth/calendar.events.readonly`

6. **5 min.** Open a terminal in the private download folder and run the commands below in order. In the browser, pick the same test account, check each requested permission, and click the consent button. Wait for **Google connected** in the terminal before removing the download and its trash copy. Run the second command and record the three results and consent time in UTC. [Google consent flow](https://developers.google.com/identity/protocols/oauth2/native-app)

   ```sh
   brain connect google --client-json "google-client.json" --scopes drive,gmail,calendar
   brain google-connection
   ```

7. **10–20 min.** Run the three commands below with your test Brain's manifest in place of `<manifest>`. Once indexing finishes, confirm that a search finds each made-up item under its correct source. Record the three outcomes. Plan the next check for at least seven full days after consent, preferably with a few hours to spare. Leave the original grant in place while you wait.

   ```sh
   brain ingest <manifest> --from drive
   brain ingest <manifest> --from gmail
   brain ingest <manifest> --from calendar
   ```

## Day 8 or later

1. **2 min.** From the same test computer user, run `brain google-connection --day-8` before any reconnect. Require exit 0 and **still connected** for Drive, Gmail, and Calendar. The check obtains a new access token using the saved grant, then reads each API, including the primary calendar. It prints outcomes and leaves Brain data, credentials, and ingest progress alone. **Expired** means Google rejected the saved grant. **Could not verify** leaves the result open. [Google refresh flow](https://developers.google.com/identity/protocols/oauth2/native-app#offline)
2. **10 min.** Add a second set of made-up items and run normal refresh. Confirm that all three new items are searchable with their correct source. Record the date, read outcomes, and search outcomes.
3. **5 min.** After recording the pass, open the test account's Google connections page. Click **Access to your Google Account**, select the test app, and click **See details → Remove access → Confirm**. On the same computer user, run the day-8 check again. Expect exit 1 and **expired** for all three sources once Google rejects the grant. Record the second outcome before releasing the owner guide. [Manage Google connections](https://support.google.com/accounts/answer/13533235)

The founder owns the pilot and records the live pass and deliberate failure. If consent, the day-8 read, or the normal refresh fails, hold owner rollout and use the Testing stopgap where appropriate. The existing shared External drafts are in `partner/GOOGLE-VERIFY-PACKAGE-0435`, under `docs/google-verification/`. Keep the scope inventory, privacy gaps, demo, submission sheet, and CASA prep ready for the founder's review. Submission or lab work remains a separate decision. [Verification requirements](https://support.google.com/cloud/answer/13464321) · [Restricted-scope review](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification)
