# Help note triage

Use the latest attempt and last successful run together. Compare UTC hours across rows. A task fire describes the task, and the source receipt says whether the individual source delivered. Exact source and bank labels can be identified on the owner's own screen from the row and source kind.

## Bank

| Code | What it means | Reply or fix |
| --- | --- | --- |
| `ITEM_LOGIN_REQUIRED` | Plaid needs the bank holder to sign in again. | “Open Banks and choose Sign in again for the connection that needs attention.” |
| `PENDING_EXPIRATION` | Plaid reports that permission is approaching expiry. | “Open Banks and renew the connection's sign-in if prompted.” |
| `USER_PERMISSION_REVOKED` | The holder's prior Plaid permission was revoked. | “Open Banks and follow the connection's sign-in prompt to grant access again.” |
| `ITEM_NOT_FOUND` | Plaid could not find the saved connection. | “Open Banks and review the connection with the repair option shown there.” Route retained-history repair through the supported bank recovery flow. |
| `ACCESS_NOT_GRANTED` | Plaid access is missing or incomplete. | “Open Banks and follow the connection's permission prompt.” |
| `INVALID_ACCESS_TOKEN` | Plaid rejected the saved access reference. | “Open Banks and follow the connection's repair prompt.” |
| `INSTITUTION_DOWN` | Plaid reports that the bank is unavailable. | Let the scheduled sync retry. Check the next attempt before asking for owner action. |
| `INSTITUTION_NOT_RESPONDING` | Plaid did not get a response from the bank. | Let the scheduled sync retry. Escalate repeated attempts with their UTC hours. |
| `RATE_LIMIT_EXCEEDED` | The bank provider reached its request limit. | Let the existing retry backoff expire and check the next sync. |
| `PRODUCT_NOT_READY` | Plaid has yet to make the requested data available. | Check again after the next scheduled attempt. |
| `INVALID_SYNC_PAGE` | The sync page failed validation. | Support checks whether a subsequent retry or a reviewed bank sync update clears the error. Saved history stays in place during that check. |
| `simplefin_login_required` | SimpleFIN rejected access to the bank feed. | “Sign in to SimpleFIN Bridge and repair the bank connection, then use the Banks repair check.” |
| `simplefin_daily_request_limit` | The SimpleFIN request budget for the day ran out. | Let the daily request window reset. The next scheduled sync can pick up. |
| `simplefin_payment_required` | SimpleFIN wants a payment before it delivers (HTTP 402). | “Sign in at SimpleFIN and check your plan.” The Brain asks again every day. |
| `simplefin_pull_refused` | SimpleFIN refused the request, was out of order or pointed to another address. | The Brain asks again 1, 3 and 6 hours later, then the next day. Read the HTTP number beside the code. If it stays the same for two days, ask SimpleFIN about it. |
| `simplefin_pull_unavailable` | SimpleFIN could not be reached or did not deliver a readable pull. | The Brain asks again at the same hours. Support checks for a later successful pull or a repeated provider failure. |
| `BANK_ACCESS_REFERENCE_UNREADABLE` | Financial Brain could not open its saved bank access. | “Open Banks and choose the offered reconnect action.” Use the reviewed recovery path if history is retained. |
| `BANK_SYNC_PARTIAL` | The read did not prove complete bank coverage. | Check the next sync. Review a repeat partial with its last success hour. |
| `BANK_SYNC_FAILED` | An older record reports a generic bank read failure. | Use attempt and success hours and bank state to decide whether to wait or check connection repair. |

## Sources and schedules

| Code | What it means | Reply or fix |
| --- | --- | --- |
| `AUTH_DENIED` | The service refused the authorization it received. | “Review the source's permissions in the connected account.” |
| `AUTH_EXPIRED` | The provider requires new authorization. | “Reconnect this source in the same account, then let it refresh again.” |
| `AUTH_REQUIRED` | A required connection or local credential was unavailable. | “Open the source connection in Financial Brain and complete the offered sign-in.” |
| `COMMAND_FAILED` | A product command stopped without a more specific code. | Support uses the command stage and previous success to select the documented continuation. |
| `CONFIG_INVALID` | The source or install settings failed validation. | Support reviews the affected source settings locally with the owner's assistant. |
| `EXTRACTION_FAILED` | A record could not be read into searchable text. | “Try loading a readable copy of the item that was set aside.” |
| `FORMAT_UNSUPPORTED` | The current importer does not read that format. | “Export the affected material in a supported format and load that copy.” |
| `HEALTH_CHECK_FAILED` | The expected health read did not pass. | Support checks the named health step and last good observation. |
| `INDEX_WRITE_FAILED` | An index write failed after work was submitted. | Support checks the queue and the reviewed retry path for the named source. |
| `INGEST_FAILED` | The source import or refresh stopped with a generic failure. | Use the failure class and attempt time to pick the connector-specific check. |
| `GMAIL_REFRESH_PENDING` | Gmail still has queued progress to confirm. | Wait for the next scheduled Gmail refresh, then check the last good run. |
| `GMAIL_REFRESH_WRITE_PENDING` | The latest cloud Gmail save could not be confirmed. | Keep the saved checkpoint. The next permitted refresh retries uncovered mail; after three executions at one position, wait for its six-hour recovery attempt. |
| `GMAIL_HISTORY_RECONCILIATION_REQUIRED` | Gmail no longer serves the saved history checkpoint. | Retain stored mail and the old marker. Use reviewed history reconciliation; do not replace it with today's profile marker. |
| `INPUT_REFUSED` | The importer refused input under its format or policy rules. | “Review the items Financial Brain set aside and approve a supported correction if offered.” |
| `INTERNAL_ERROR` | The product stopped unexpectedly. | Support compares the stage and installed version to the reviewed fix list. |
| `MIGRATION_FAILED` | A database migration failed its checks. | Resume the same approved update through its saved recovery point once support confirms the prerequisite. |
| `MICROSOFT_ACCOUNT_NOT_SUPPORTED` | The connected Microsoft account is unsupported for this route. | “Reconnect with a supported Microsoft account for this source.” |
| `MICROSOFT_DRIVE_UNAVAILABLE` | The Microsoft drive could not be reached or read. | “Check that the connected Microsoft drive opens in the same account.” |
| `MICROSOFT_FILE_SKIPPED` | A Microsoft file was set aside. | Use the refusal count and local source report to review the skipped files. |
| `NETWORK_UNREACHABLE` | The connector could not reach its service. | “Restore the connection to the service and let the next refresh run.” |
| `PDF_PROCESS_FAILED` | A PDF processor failed to read the document. | “Load a readable export of that PDF.” |
| `PDF_PROCESS_TIMEOUT` | PDF processing reached its time limit. | “Load a smaller readable export of that PDF.” |
| `RATE_LIMITED` | The provider asked the connector to slow down. | Wait for the next scheduled retry and check whether the last success advances. |
| `REMOTE_NOT_FOUND` | The configured provider object could not be found. | “Confirm the selected source still exists in the connected account.” |
| `REMOTE_PERMISSION_DENIED` | The connection lacks access to the chosen resource. | “Restore access to the approved folder or source in the connected account.” |
| `REMOTE_UNAVAILABLE` | The provider indicated its service was unavailable. | Let the next scheduled attempt retry and compare its result. |
| `SAFETY_REVIEW_REQUIRED` | A source change is waiting for owner review. | “Review the items Financial Brain held and confirm the exact change you intend.” |
| `SCHEDULE_INSTALL_FAILED` | The native scheduler could not verify the registration. | Run the reviewed schedule repair after the owner says “Turn daily imports back on.” |
| `SCHEDULE_RUN_FAILED` | A task ran and ended unsuccessfully. | Check the reported exit and task time before repairing the runner. |
| `UPGRADE_FAILED` | The updater stopped before verification finished. | Support checks the saved stage and resumes the same approved update. |
| `VECTOR_DRAIN_FAILED` | The pending semantic index work did not drain successfully. | Support checks the pending count and applies the documented drain recovery. |
| `DRIVE_CHECKPOINT_PENDING` | Drive has a saved checkpoint and more work to confirm. | Let the verified Drive task resume the saved checkpoint. |
| `DAILY_SOURCE_DEFERRED` | The daily run deferred this leg for a retry. | Check the next scheduled leg before changing the connection. |
| `DAILY_SOURCE_PARTIAL` | The daily leg recorded an incomplete refresh. | Review the last failure class and measured refused/failed counts. |
| `DAILY_SOURCE_UNAVAILABLE` | The daily run could not inspect that source. | “Check that this source opens in its connected account.” |
| `GMAIL_CONTINUATION` | The Gmail refresh has remaining work from a verified continuation. | Keep the scheduled task running and check the next confirmed Gmail receipt. |
| `BANK_SYNC_NEEDS_ATTENTION` | The daily check found a bank issue. | Read the per-bank item code before choosing a repair. |
| `SOURCE_STALE` | The stored source observation has aged past its expected cadence. | Check the last attempt and the Brain or Claude schedule that feeds the source. |
| `SCHEDULE_OFF` | The expected native task is absent or disabled. | “Turn daily imports back on” for an intended Brain task. For an external feed, verify its configured schedule first. |
| `NOT_RECORDED` | The checkup did not find a usable reason receipt. | Use the next verified attempt or routine observation. |
| `CHECK_OK` | The source check had no recorded failure. | Use the separate success time for freshness. |

## Setup, update and unavailable evidence

| Code or field | What it means | Reply or fix |
| --- | --- | --- |
| `CLOUDFLARE_OAUTH_REAUTH_REQUIRED` | The named Cloudflare session needs sign-in again. | “Complete the Cloudflare sign-in window for the same account.” |
| `SETUP_PROGRESS_SAVED` | Setup recorded a stage before its terminal result was available. | Check whether the setup window is still running. Use the same saved setup record if it stopped. |
| `UPDATE_PROGRESS_SAVED` | Update recorded a stage before its terminal result was available. | Check whether the update window is still running. Resume the same approved update if it stopped. |
| `update checkpoint paused` | A durable transaction records paused daily imports. | Let the update's verified continuation restore daily imports. |
| `update checkpoint recovery_required` | The saved daily state is fenced for reviewed recovery. | Use the update recovery runbook and preserve the saved transaction. |
| `other` | The value was absent, unrecognized or could not be verified. | Use the remaining observed fields. Ask for one exact readback only if it can distinguish the likely causes. |
| Routine present and last run failed | Claude observed a failed routine for the matching destination. | “Open the routine's last run and restore the connection it shows as needing sign-in.” A routine with a completed run still needs a matching Brain receipt to prove delivery. |

When the reply needs a source identity, ask for its checkup row and kind. When it needs an owner action, ask for the one phrase or screen action tied to that code.


# Provider-specific owner fixes

Checked 2026-12-05. This is the triage companion to the PROVCODES provider catalog; the linked catalog gives the exact field and official source for every row. Fix phrases are recommendations after checking the signal's context. They do not assert that a fix shipped or that a retry already exists. No repair is labeled `fixed by update` because no shipped repair was verified in this lane.

Use normal token renewal before asking for a reconnect, except where the refresh grant itself is unusable. Rate limits need safe delayed retry, not repeated sign-in. A request blocked by policy may need the owner's administrator. A code with several causes must not be translated into a more specific diagnosis without evidence. Missing evidence stays explicit and does not stop the owner receiving an answer.

Each last-column cell is one phrase. “we fix it on our side” assigns investigation to the team; it is not a claim that the team controls a provider outage or policy. “Wait for the next retry” assumes a verified read-retry mechanism; if none exists, the team must arrange it before promising it to an owner.

## Plaid

| Exact code | Applicable surface | Owner fix |
| --- | --- | --- |
| `ACCESS_NOT_GRANTED` | Item / Link | Approve required bank sharing |
| `INSUFFICIENT_CREDENTIALS` | Item / Link | Complete bank sign-in |
| `INVALID_CREDENTIALS` | Item / Link | Check bank sign-in details |
| `INVALID_MFA` | Item / Link | Repeat bank verification |
| `INVALID_OTP` | Item / Link | Request a new bank code |
| `INVALID_UPDATED_USERNAME` | Item / Link | Reconnect the original bank login |
| `ITEM_LOCKED` | Item / Link | Unlock access at your bank |
| `ITEM_NOT_FOUND` | Item / Link | we fix it on our side |
| `ITEM_NOT_SUPPORTED` | Item / Link | we fix it on our side |
| `MFA_NOT_SUPPORTED` | Item / Link | we fix it on our side |
| `NO_ACCOUNTS` | Item / Link | Review shared bank accounts |
| `NO_AUTH_ACCOUNTS` | Item / Link | Choose an eligible bank account |
| `PASSWORD_RESET_REQUIRED` | Item / Link | Reset your password at the bank |
| `PRODUCT_NOT_ENABLED` | Item / Link | we fix it on our side |
| `PRODUCT_NOT_READY` | Item / Link | Wait for the next retry |
| `PRODUCTS_NOT_SUPPORTED` | Item / Link | we fix it on our side |
| `USER_SETUP_REQUIRED` | Item / Link | Complete setup at your bank |
| `USER_INPUT_TIMEOUT` | Item / Link | Restart bank sign-in |
| `ITEM_LOGIN_REQUIRED` | Item / Link update mode | Reconnect your bank |
| `INSTITUTION_DOWN` | Institution | Wait for the next retry |
| `INSTITUTION_NOT_RESPONDING` | Institution | Wait for the next retry |
| `INSTITUTION_NOT_AVAILABLE` | Institution | Wait for the next retry |
| `INSTITUTION_NO_LONGER_SUPPORTED` | Institution | we fix it on our side |
| `INSTITUTION_NOT_ENABLED_IN_ENVIRONMENT` | Institution | we fix it on our side |
| `UNAUTHORIZED_INSTITUTION` | Institution | we fix it on our side |
| `INSTITUTION_REGISTRATION_REQUIRED` | Institution | we fix it on our side |
| `UNSUPPORTED_RESPONSE` | Institution | we fix it on our side |
| `ACCOUNTS_LIMIT` | Rate / plan limits | Wait for the next retry |
| `ACCOUNTS_BALANCE_GET_LIMIT` | Rate / plan limits | Wait for the next retry |
| `BALANCE_LIMIT` | Rate / plan limits | Wait for the next retry |
| `AUTH_LIMIT` | Rate / plan limits | Wait for the next retry |
| `INSTITUTION_RATE_LIMIT` | Rate / plan limits | Wait for the next retry |
| `ITEM_GET_LIMIT` | Rate / plan limits | Wait for the next retry |
| `RATE_LIMIT` | Rate / plan limits | Wait for the next retry |
| `TRANSACTIONS_LIMIT` | Rate / plan limits | Wait for the next retry |
| `TRANSACTIONS_REFRESH_LIMIT` | Rate / plan limits | Wait for the next retry |
| `TRANSACTIONS_SYNC_LIMIT` | Rate / plan limits | Wait for the next retry |
| `CREDITS_EXHAUSTED` | Rate / plan limits | we fix it on our side |
| `TRIAL_CONNECTION_LIMIT` | Rate / plan limits | we fix it on our side |
| `INVALID_ACCESS_TOKEN` | API / Link | we fix it on our side |
| `INVALID_API_KEYS` | API / Link | we fix it on our side |
| `INVALID_LINK_TOKEN` | API / Link | Restart bank connection |
| `USER_PERMISSION_REVOKED` | API / Link | Reconnect your bank |
| `INCORRECT_OAUTH_NONCE` | OAuth return to Link | we fix it on our side |
| `INCORRECT_LINK_TOKEN` | OAuth return to Link | we fix it on our side |
| `OAUTH_STATE_ID_ALREADY_PROCESSED` | OAuth return to Link | we fix it on our side |
| `OAUTH_STATE_ID_NOT_FOUND` | OAuth return to Link | we fix it on our side |
| `INTERNAL_SERVER_ERROR` | API | Wait for the next retry |
| `plaid-internal-error` | API | Wait for the next retry |
| `PLANNED_MAINTENANCE` | API | Wait for the next retry |
| `ITEM_ERROR` | API category | we fix it on our side |
| `INSTITUTION_ERROR` | API category | we fix it on our side |
| `RATE_LIMIT_EXCEEDED` | API category | we fix it on our side |
| `OAUTH_ERROR` | API category | we fix it on our side |
| `API_ERROR` | API category | we fix it on our side |
| `INVALID_INPUT` | API category | we fix it on our side |
| `INVALID_REQUEST` | API category | we fix it on our side |
| `INVALID_RESULT` | API category | we fix it on our side |
| `OAUTH_INVALID_TOKEN` | OAuth Item error detail | Reconnect your bank |
| `OAUTH_CONSENT_EXPIRED` | OAuth Item error detail | Renew bank consent |
| `OAUTH_USER_REVOKED` | OAuth Item error detail | Reconnect your bank |
| `ERROR` | ITEM webhook | we fix it on our side |
| `PENDING_EXPIRATION` | ITEM webhook | Renew bank consent |
| `PENDING_DISCONNECT` | ITEM webhook | Renew your bank connection |
| `USER_PERMISSION_REVOKED` | ITEM webhook | Reconnect your bank |
| `USER_ACCOUNT_REVOKED` | ITEM webhook | Approve bank account sharing |
| `LOGIN_REPAIRED` | ITEM webhook | No action needed |
| `CONSENT_UPDATED` | ITEM webhook | Review bank consent expiry |
| `INSTITUTION_MIGRATION` | ITEM PENDING_DISCONNECT webhook | Renew your bank connection |
| `INSTITUTION_TOKEN_EXPIRATION` | ITEM PENDING_DISCONNECT webhook | Renew bank consent |

## SimpleFIN

| Exact code | Applicable surface | Owner fix |
| --- | --- | --- |
| `402` | v1/v2 account read | Review your SimpleFIN subscription |
| `403` | v1/v2 account read | Reconnect SimpleFIN |
| `403` | v1/v2 token claim | Replace the SimpleFIN setup token |
| `gen.` | v2.0.0-draft only | we fix it on our side |
| `gen.api` | v2.0.0-draft only | we fix it on our side |
| `gen.auth` | v2.0.0-draft only | Reconnect SimpleFIN |
| `con.` | v2.0.0-draft only | we fix it on our side |
| `con.auth` | v2.0.0-draft only | Sign in again in SimpleFIN |
| `act.` | v2.0.0-draft only | we fix it on our side |
| `act.failed` | v2.0.0-draft only | Wait for the next retry |
| `act.missingdata` | v2.0.0-draft only | Wait for the next retry |

## Google OAuth, Gmail, and Drive

| Exact code | Applicable surface | Owner fix |
| --- | --- | --- |
| `invalid_grant` | OAuth token refresh | Reconnect Google |
| `invalid_client` | OAuth token refresh | we fix it on our side |
| `deleted_client` | OAuth token refresh | we fix it on our side |
| `redirect_uri_mismatch` | OAuth token refresh | we fix it on our side |
| `access_denied` | OAuth | Approve Google access if wanted |
| `invalid_request` | OAuth | we fix it on our side |
| `unauthorized_client` | OAuth | we fix it on our side |
| `unsupported_grant_type` | OAuth | we fix it on our side |
| `invalid_scope` | OAuth | we fix it on our side |
| `admin_policy_enforced` | OAuth | Ask your administrator to allow access |
| `org_internal` | OAuth | Use the permitted Google account |
| `disallowed_useragent` | OAuth | we fix it on our side |
| `invalid_rapt` | OAuth GCP session policy | Sign in to Google again |
| `authError` | Gmail / Drive | Reconnect Google if refresh fails |
| `badRequest` | Gmail / Drive | we fix it on our side |
| `dailyLimitExceeded` | Gmail / Drive | we fix it on our side |
| `domainPolicy` | Gmail / Drive | Ask your administrator to allow access |
| `rateLimitExceeded` | Gmail / Drive | Wait for the next retry |
| `userRateLimitExceeded` | Gmail / Drive | Wait for the next retry |
| `backendError` | Gmail / Drive | Wait for the next retry |
| `insufficientPermissions` | Google APIs global error domain | Reconnect Google with required permissions |
| `quotaExceeded` | Google APIs global error domain | we fix it on our side |
| `accessNotConfigured` | Google APIs global error domain | we fix it on our side |
| `appNotAuthorizedToFile` | Drive | Grant the application file access |
| `insufficientFilePermissions` | Drive | Request the required file access |
| `notFound` | Drive | Restore access to the source file |
| `storageQuotaExceeded` | Drive | Add Google storage capacity |
| `fileNotDownloadable` | Drive | we fix it on our side |
| `teamDriveMembershipRequired` | Drive | Request shared-drive membership |
| `401` | Gmail / Drive | Reconnect Google if refresh fails |
| `403` | Gmail / Drive | we fix it on our side |
| `404` | Gmail / Drive | we fix it on our side |
| `429` | Gmail / Drive | Wait for the next retry |
| `500` | Gmail / Drive | Wait for the next retry |
| `502` | Gmail / Drive | Wait for the next retry |
| `503` | Gmail / Drive | Wait for the next retry |
| `504` | Gmail / Drive | Wait for the next retry |

## Microsoft Entra, Graph, and Outlook

| Exact code | Applicable surface | Owner fix |
| --- | --- | --- |
| `invalid_grant` | Entra OAuth | Reconnect Microsoft |
| `invalid_client` | Entra OAuth | we fix it on our side |
| `unauthorized_client` | Entra OAuth | we fix it on our side |
| `invalid_request` | Entra OAuth | we fix it on our side |
| `invalid_scope` | Entra OAuth | we fix it on our side |
| `invalid_resource` | Entra OAuth | we fix it on our side |
| `interaction_required` | Entra OAuth | Complete Microsoft sign-in |
| `consent_required` | Entra OAuth | Approve Microsoft permissions |
| `temporarily_unavailable` | Entra OAuth | Wait for the next retry |
| `AADSTS65001` | Entra STS diagnostics | Approve Microsoft permissions |
| `AADSTS65004` | Entra STS diagnostics | Approve Microsoft access if wanted |
| `AADSTS90094` | Entra STS diagnostics | Ask your administrator to approve access |
| `AADSTS50074` | Entra STS diagnostics | Complete Microsoft verification |
| `AADSTS50076` | Entra STS diagnostics | Complete Microsoft verification |
| `AADSTS50079` | Entra STS diagnostics | Register Microsoft verification |
| `AADSTS53000` | Entra STS diagnostics | Use a compliant work device |
| `AADSTS53001` | Entra STS diagnostics | Use a domain-joined work device |
| `AADSTS53003` | Entra STS diagnostics | Ask your administrator to review access |
| `AADSTS50173` | Entra STS diagnostics | Reconnect Microsoft |
| `AADSTS700082` | Entra STS diagnostics | Reconnect Microsoft |
| `AADSTS700084` | Entra STS diagnostics | Sign in to Microsoft again |
| `AADSTS70043` | Entra STS diagnostics | Sign in to Microsoft again |
| `AADSTS70011` | Entra STS diagnostics | we fix it on our side |
| `AADSTS700016` | Entra STS diagnostics | we fix it on our side |
| `AADSTS7000215` | Entra STS diagnostics | we fix it on our side |
| `AADSTS7000222` | Entra STS diagnostics | we fix it on our side |
| `401` | Graph | Reconnect Microsoft if refresh fails |
| `403` | Graph | we fix it on our side |
| `404` | Graph | we fix it on our side |
| `429` | Graph | Wait for the next retry |
| `500` | Graph | Wait for the next retry |
| `503` | Graph | Wait for the next retry |
| `504` | Graph | Wait for the next retry |
| `TooManyRequests` | Graph | Wait for the next retry |
| `insufficient_claims` | Graph access challenge | Complete Microsoft sign-in |
| `ErrorAccessDenied` | Graph / Exchange policy | Ask your administrator to review access |
| `MailboxNotEnabledForRESTAPI` | Graph mailbox | Ask your administrator to enable the mailbox |
| `MailboxNotSupportedForRESTAPI` | Outlook REST mailbox | Ask your administrator to review the mailbox |

## Cloudflare Workers, Wrangler, D1, and Vectorize

| Exact code | Applicable surface | Owner fix |
| --- | --- | --- |
| `1101` | Workers runtime page | we fix it on our side |
| `1102` | Workers runtime page | we fix it on our side |
| `1103` | Workers runtime page | we fix it on our side |
| `1105` | Workers runtime page | we fix it on our side |
| `1019` | Workers runtime page | we fix it on our side |
| `1027` | Workers runtime page | we fix it on our side |
| `1042` | Workers runtime page | we fix it on our side |
| `10021` | Workers runtime page | we fix it on our side |
| `7403` | D1 / Wrangler API | we fix it on our side |
| `7404` | D1 / Wrangler API | we fix it on our side |
| `7406` | D1 / Wrangler API | we fix it on our side |
| `7429` | D1 / Wrangler API | Wait for the next retry |
| `7500` | D1 / Wrangler API | we fix it on our side |
| `10000` | D1 / Wrangler API | we fix it on our side |
| `D1_ERROR` | D1 binding | we fix it on our side |
| `D1_EXEC_ERROR` | D1 binding | we fix it on our side |
| `D1_TYPE_ERROR` | D1 binding | we fix it on our side |
| `D1_COLUMN_NOTFOUND` | D1 binding | we fix it on our side |
| `401` | REST APIs including Vectorize | we fix it on our side |
| `403` | REST APIs including Vectorize | we fix it on our side |
| `404` | REST APIs including Vectorize | we fix it on our side |
| `429` | REST APIs including Vectorize | Wait for the next retry |
| `AuthenticationError` | Official TypeScript SDK only | we fix it on our side |
| `PermissionDeniedError` | Official TypeScript SDK only | we fix it on our side |
| `NotFoundError` | Official TypeScript SDK only | we fix it on our side |
| `RateLimitError` | Official TypeScript SDK only | Wait for the next retry |
| `InternalServerError` | Official TypeScript SDK only | Wait for the next retry |
| `APIConnectionError` | Official TypeScript SDK only | we fix it on our side |
| `APIConnectionTimeoutError` | Official TypeScript SDK only | Wait for the next retry |

## Intuit QuickBooks Online and Desktop

| Exact code | Applicable surface | Owner fix |
| --- | --- | --- |
| `invalid_grant` | Online OAuth refresh | Reconnect QuickBooks Online |
| `AuthenticationFault` | Online Accounting API | we fix it on our side |
| `AuthorizationFault` | Online Accounting API | Reconnect the intended QuickBooks company |
| `ValidationFault` | Online Accounting API | we fix it on our side |
| `SystemFault` | Online Accounting API | Wait for the next retry |
| `100` | Online Accounting API | we fix it on our side |
| `110` | Online Accounting API | we fix it on our side |
| `120` | Online Accounting API | Reconnect with a company administrator |
| `130` | Online Accounting API | we fix it on our side |
| `140` | Online Accounting API | we fix it on our side |
| `150` | Online Accounting API | Wait for the next retry |
| `3100` | Online Accounting API | Reconnect with QuickBooks accounting permission |
| `3200` | Online Accounting API | we fix it on our side |
| `6190` | Online Accounting API | Review the QuickBooks company subscription |
| `10000` | Online Accounting API | we fix it on our side |
| `401` | Online Accounting API | Reconnect QuickBooks if refresh fails |
| `403` | Online Accounting API | we fix it on our side |
| `503` | Online Accounting API | Wait for the next retry |
| `429` | Online Accounting API | we fix it on our side |
| `0x80040408` | Desktop local SDK | Open QuickBooks Desktop |
| `0x80040409` | Desktop local SDK | Use the compatible QuickBooks version |
| `0x8004040A` | Desktop local SDK | Open the intended company file |
| `0x8004040C` | Desktop local SDK | we fix it on our side |
| `0x80040410` | Desktop local SDK | Use the required company-file mode |
| `0x80040414` | Desktop local SDK | Close the QuickBooks dialog |
| `0x80040418` | Desktop local SDK | Approve access as QuickBooks administrator |
| `0x8004041A` | Desktop local SDK | Approve the integrated application |
| `0x8004041D` | Desktop local SDK | Approve automatic QuickBooks access |
| `0x8004041E` | Desktop local SDK | we fix it on our side |
| `0x80040420` | Desktop local SDK | Approve QuickBooks access if wanted |
| `QBWC1000` | Desktop Web Connector | we fix it on our side |
| `QBWC1003` | Desktop Web Connector | we fix it on our side |
| `QBWC1012` | Desktop Web Connector | we fix it on our side |
| `QBWC1013` | Desktop Web Connector | Open the intended QuickBooks company |
| `QBWC1039` | Desktop Web Connector | we fix it on our side |
| `QBWC1040` | Desktop Web Connector | Enter the correct Web Connector password |
| `QBWC1041` | Desktop Web Connector | we fix it on our side |
| `QBWC1042` | Desktop Web Connector | we fix it on our side |

## Anthropic API and documented Claude Code routine triggers

| Exact code | Applicable surface | Owner fix |
| --- | --- | --- |
| `invalid_request_error` | Claude Platform API | we fix it on our side |
| `authentication_error` | Claude Platform API | we fix it on our side |
| `billing_error` | Claude Platform API | Review Claude billing |
| `permission_error` | Claude Platform API | we fix it on our side |
| `not_found_error` | Claude Platform API | we fix it on our side |
| `conflict_error` | Claude Platform API | we fix it on our side |
| `request_too_large` | Claude Platform API | we fix it on our side |
| `rate_limit_error` | Claude Platform API | we fix it on our side |
| `api_error` | Claude Platform API | Wait for the next retry |
| `timeout_error` | Claude Platform API | Wait for the next retry |
| `overloaded_error` | Claude Platform API | Wait for the next retry |
| `invalid_request_error` | Claude Code routine API trigger | we fix it on our side |
| `authentication_error` | Claude Code routine API trigger | we fix it on our side |
| `permission_error` | Claude Code routine API trigger | we fix it on our side |
| `not_found_error` | Claude Code routine API trigger | we fix it on our side |
| `rate_limit_error` | Claude Code routine API trigger | Wait for the next retry |
| `api_error` | Claude Code routine API trigger | Wait for the next retry |
| `overloaded_error` | Claude Code routine API trigger | Wait for the next retry |

## When the code is missing or ambiguous

| Situation | What remains missing | Owner fix |
| --- | --- | --- |
| Unrecognized provider code | A reviewed meaning for the code | we fix it on our side |
| SimpleFIN v1 errors | A structured bank failure reason | Review the connection in SimpleFIN |
| Repeated Google invalid_grant after about seven days | Verified OAuth project status and token dates | we fix it on our side |
| Graph mailbox resource unavailable | Verified mailbox state and access permissions | Ask your administrator to review the mailbox |
| Wrangler renewal failed | Whether credentials, network, or TLS caused it | we fix it on our side |
| D1 failure with generic code | The precise quota or SQL cause | we fix it on our side |
| Vectorize quota suspected | A verified quota-specific signal | we fix it on our side |
| QuickBooks Online wrong company suspected | A local expected-company binding comparison | Reconnect the intended QuickBooks company |
| A routine-fed source is stale | Verified routine and ingest outcomes | Review the routine's latest run |

Keep the owner's existing data available and state the missing period or source plainly. These phrases do not authorize deleting, reconnecting, sending, or changing anything automatically.
