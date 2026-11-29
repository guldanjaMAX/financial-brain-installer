# Connect Google to your Brain

## The Financial Brain Google app

Fresh setup defaults to the Financial Brain app. It uses the client configured
in the release or supplied by the private install kit. With a kit, keep
`financial-brain-google-client.json` beside the Brain manifest. Setup opens
Google consent for read-only Drive, Gmail, and Calendar access. To
connect later, run `brain connect google --scopes drive,gmail,calendar`. Use
`--manifest <file>` when connecting from a different Brain location. If the
release is unconfigured and the kit file is missing or invalid, follow the own-app steps below.

If you chose your own project in prework, run setup with
`--google-connect own` and use the own-app steps below. Brain keeps using an
existing owner client. A release configured with the Financial Brain app also
supports an explicit switch with `--app company`. List every source you want
to keep in `--scopes`. Use `--app own` to restrict a connection to your own
project.

Keep the kit download in a private local folder outside Git and cloud sync.
After a successful connection, you can remove the download and reconnect
with `--stored-client`.

When Google grants only some of the permissions you select, Brain connects
those sources and tells you how to reconnect for the missing sources.
If Google grants none, Brain keeps your existing connection.

The company app requires the macOS Keychain or the Windows protected store.
Your Google sign-in (the refresh token) stays on your computer and never reaches
the company.

## Google Workspace

1. Sign in to Google Cloud Console with your Workspace account. Create a project under your Workspace organization. Ask your Workspace administrator for help if you lack permission to create it there.
2. In **APIs & Services → Library**, enable Google Drive API, Gmail API, or Google Calendar API for the sources you want to connect.
3. In **Google Auth Platform → Branding**, click **Get started** and enter the app name, support email, and contact email. Choose **Internal** for the audience. If Internal is missing, check that your Workspace organization owns the project.
4. In **Google Auth Platform → Clients**, choose **Create Client → Desktop app**, name it, and download the client JSON when Google creates it. Desktop clients support the local loopback callback.
5. Run the connection command below and select your Workspace account. If Google blocks consent, ask your Workspace administrator to review access for this app and the requested services.

Internal apps are limited to the owning organization. They are exempt from Google OAuth verification and the External Testing seven-day refresh-token limit. Administrator controls and revoked access can still interrupt the connection. [Consent setup](https://developers.google.com/workspace/guides/configure-oauth-consent) · [OAuth app states](https://developers.google.com/identity/protocols/oauth2/production-readiness/overview) · [Desktop clients](https://developers.google.com/workspace/guides/create-credentials#desktop-app) · [Refresh-token expiration](https://developers.google.com/identity/protocols/oauth2#expiration)

## Personal Gmail

A standalone Gmail account cannot use a Workspace Internal app. To connect only your own account, use Google's **Personal mode** onboarding to create a new app. Select **Desktop app**, download the client JSON, and enable the APIs you want to use in the project.

Use the [owner setup guide](google-free-routes/OWNER-SETUP.md) after the day-8 pilot passes.

Only the Google account that created the Personal app can authorize it. Existing Internal and External apps cannot switch to Personal. Personal mode avoids app verification, the unverified-app warning, and the seven-day Testing limit. If you use External Testing, add yourself as a test user and expect to reconnect every seven days for Brain's scopes. A public app requesting restricted Gmail or Drive access requires Google review. Accessing restricted data through a server also requires a security assessment. [Personal mode setup](https://support.google.com/cloud/answer/15544987) · [Restricted-scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification)

## Connect from your computer

1. Keep the download in a private local folder outside Git and cloud sync. Rename it to a neutral name such as `google-client.json` before running the command. Google's original filename may include your client ID.
2. Open a terminal in that folder and run the following command. Include all Google sources this connection should cover, including ones you already use.

   ~~~sh
   brain connect google --client-json "google-client.json" --scopes drive,gmail,calendar
   ~~~

3. In the browser, check the account and approve the permissions for every source you requested. Wait for **Google connected** in the terminal. Brain checks the permissions Google granted before saving the client pair and refresh token. Brain replaces your existing connection with the sources Google granted and tells you how to reconnect any missing sources. If Google grants none, Brain keeps your existing connection. To reconnect with the stored client, run `brain connect google --stored-client --scopes drive,gmail,calendar` and list the sources you want. To reuse the saved client and sources, run `brain connect google --stored-client`.
4. Once connected, remove the downloaded JSON from the local folder and trash. Check your normal Brain refresh for the sources you connected. When switching clients, keep the old Google grant until you confirm the new connection works.

## Weekly reconnect while in Testing

Open **Google Auth Platform → Audience** to confirm **External** and **Testing**. For a new Testing connection, add `--testing` to your connect command. If the Testing client is already saved, run `brain connect google --stored-client --testing` once. Select the same Google account and allow every source you use. [Google publishing status](https://support.google.com/cloud/answer/15544987) · [Seven-day refresh limit](https://developers.google.com/identity/protocols/oauth2#expiration)

Brain shows the expected deadline when you connect, and warns during Google source use or a `brain google-connection` check starting 24 hours before the deadline. Set a local reminder for six days after each consent so you see it even on days you skip refresh. When it rings, tell Claude **“Reconnect my Google sources.”** In the browser, approve access with the same Google account. Then check for **still connected** next to every source and run your usual refresh. Reconnecting starts the next week.
