// The message a crawler signs to collect a page it already paid for, without paying again.
export const redeemMessage = ({ host, path, crawler, timestamp }) =>
  `licensed-crawl-receipts:redeem:${host}${path}:${crawler}:${timestamp}`;
