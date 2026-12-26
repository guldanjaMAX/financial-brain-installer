import { createLaptopRefreshBridge } from './laptop-refresh-bridge.mjs';
import { createTokenProvider, loadTokensReadOnly } from '../connectors/google-auth.mjs';
import { readMailboxProfile } from '../worker/src/lib/cloud-gmail-reader.js';
import { DEFAULT_EVENT_TYPES, normalizeConfig } from '../worker/src/lib/google-calendar-event.js';
import { CALENDAR_REFRESH_FORMAT, CALENDAR_ORIGINS, calendarFailure, calendarTransition,
  parseCalendarBinding, parseCalendarScope, readCalendarProposal } from '../worker/src/lib/calendar-refresh-protocol.js';

export function configuredCalendarLaptopBridge({ client, manifest, access = {} }) {
  return state => {
    const { scope } = parseCalendarBinding(state.binding);
    const planned = manifest.operations?.cloud_google_sources?.calendar;
    const local = normalizeConfig(manifest.calendar);
    if (state.source !== 'calendar' || state.kind !== 'calendar' ||
        state.cursorFormat !== CALENDAR_REFRESH_FORMAT || state.bridgeVersion !== CALENDAR_REFRESH_FORMAT ||
        planned?.writers_quiescent !== true || JSON.stringify(parseCalendarScope(planned.scope)) !== JSON.stringify(scope) ||
        local.calendars.length !== 1 || local.calendars[0].id !== scope.id || local.calendars[0].key !== scope.key ||
        local.singleEvents || local.fullSyncSince && local.fullSyncSince !== scope.since ||
        JSON.stringify([...local.eventTypes].sort()) !== JSON.stringify([...DEFAULT_EVENT_TYPES].sort())) throw calendarFailure();

    const { tokenProvider, loadStore = loadTokensReadOnly, storageOptions, transport, now, limits } = access;
    let provider = tokenProvider, activeBudget, verifiedToken;
    async function readAccessToken(budget) {
      activeBudget = budget;
      if (!provider) {
        const saved = loadStore(storageOptions).google;
        if (!saved?.refresh_token || !['gmail', 'calendar'].every(scope => saved.scopes?.includes(scope))) throw calendarFailure();
        provider = createTokenProvider({ clientId: saved.client_id, clientSecret: saved.client_secret,
          refreshToken: saved.refresh_token, requestTimeoutMs: 15000,
          fetchImpl: (url, options) => activeBudget.request(url, options, { metadata: true }) });
      }
      const accessToken = await provider();
      if (accessToken !== verifiedToken) {
        const profile = await readMailboxProfile({ accessToken,
          transport: (url, options) => budget.request(url, options, { metadata: true }) });
        if (profile.mailbox?.toLowerCase() !== scope.account) throw calendarFailure();
        verifiedToken = accessToken;
      }
      return accessToken;
    }

    const adapter = { binding: state.binding, cursorFormat: CALENDAR_REFRESH_FORMAT,
      bridgeVersion: CALENDAR_REFRESH_FORMAT, origins: CALENDAR_ORIGINS,
      async next({ cursor, budget, context }) {
        const proposal = await readCalendarProposal({ cursor, scope, budget, retryId:context?.retryId, accessToken: await readAccessToken(budget) });
        return { proposal, ...calendarTransition(proposal, cursor, scope) };
      },
    };
    return createLaptopRefreshBridge({ client, adapter, transport, now, limits });
  };
}
