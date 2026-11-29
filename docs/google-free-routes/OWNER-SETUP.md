# Connect your Google account

**Use only after the pilot passes day 8.**

Your Brain can read your Gmail, Drive files, and Calendar events. Pick the steps for your account.

**Personal Gmail**

1. Sign in to Google with the same Gmail account you want your Brain to read.
2. Open Google's Personal mode setup. Make a new project. Pick **Desktop app**, review the terms, and click **Continue**. Click **Download JSON** right away. This setup works only for the account that made it. [Google Personal setup](https://console.cloud.google.com/auth/overview/personal) · [Google help](https://support.google.com/cloud/answer/15544987)

**Google Workspace at your own company**

1. In Google Cloud Console, make a new project under your company. Ask your Google Workspace admin for help if you need it.
2. Open **Google Auth Platform → Branding → Get started**. Add a name and contact email. Pick **Internal** and finish setup. Then open **Clients → Create Client → Desktop app**. Give it a name, click **Create**, and click **Download JSON**. Ask your admin for help if your company blocks access. [Google setup](https://developers.google.com/workspace/guides/configure-oauth-consent) · [Desktop client](https://developers.google.com/workspace/guides/create-credentials#desktop-app) · [Admin controls](https://support.google.com/a/answer/7281227)

**Finish on your computer**

1. In your new Google Cloud project, open **APIs & Services → Library**. Find **Gmail API**, **Google Drive API**, and **Google Calendar API**. Open each one and click **Enable**. If Google asks you to pay, stop and ask for help. [Google API Library help](https://cloud.google.com/apis/docs/getting-started#enabling_apis)
2. Save the download as `google-client.json` in a private local folder. Keep it out of chat, email, and shared folders. Open a terminal in that folder and run this command.

   ```sh
   brain connect google --client-json "google-client.json" --scopes drive,gmail,calendar
   ```

3. In the browser, pick your account and allow the three read permissions. When the terminal says **Google connected**, remove the download and empty that file from the trash. Your Brain keeps the connection safe on this computer.
4. Run `brain google-connection`. Look for **still connected** next to each source. Then run your usual Brain refresh.
