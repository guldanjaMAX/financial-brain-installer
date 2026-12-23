import type { FinSnapshot } from "../lib/api";
import { dateLabel } from "../lib/finance";

export function RemovedBalances({ cash }: { cash: NonNullable<FinSnapshot["cash"]> }) {
  return cash.removed?.map(row => (
    <span key={row.account_slug} className="block text-[13px] text-ink-soft mt-1">
      {row.label} left out of cash (bank removed). {row.last_confirmed_as_of && `Last balance on ${dateLabel(row.last_confirmed_as_of)}.`}
    </span>
  ));
}
