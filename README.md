https://github.com/user-attachments/assets/e5f86768-e215-406f-b1b5-4ec1cffd49b9

<img src="docs/logo.png" alt="" width="96">

# Licensed Crawl Receipts

A crawler pays a publisher for each page over [x402](https://developers.stellar.org/docs/build/agentic-payments/x402) on Stellar. The money goes straight to the page's authors, and the same transaction writes an on-chain receipt saying **which exact bytes** were licensed, under **which [RSL 1.0](https://rslstandard.org/rsl) terms**, and whether **AI training** is allowed. Anyone holding a dataset can then check it page by page.

**Stellar Testnet only.** A working prototype with a demo publisher; it has no users and has not been audited.

## The problem

- In a [report of 1 July 2026](https://blog.cloudflare.com/agentic-internet-bot-report/), Cloudflare says more than half of Internet traffic is now non-human, that 52% of crawler requests were for AI training in June 2026 (22% in spring 2025), and that content is increasingly used without traffic returning to its source. It also says licensing "remains largely bespoke".
- Paying to crawl a page is not permission to train on it. RSL 1.0 (a published recommendation since 10 December 2025) lets a publisher say which uses are allowed, but a text file of terms does not show that a particular copy of a page was ever paid for.
- So whoever assembles or audits a dataset cannot tell an unlicensed page from a crawl-only one from a properly licensed one.

Who this is for: **publishers** with several authors who want to charge crawlers per page and pay each author their share, and **dataset builders or auditors** who need evidence, per page, that a given use was licensed. We have not interviewed either group; the need above comes from the public sources cited.

## How it works

```
crawler ── GET /pages/x?crawler=G… ──▶ publisher
        ◀─ 402 + x402 offers ─────────  one per RSL licence; payTo = an address derived from
        ◀─ Link: <licence.xml> ───────  (page, terms, licence, crawler)
   crawler checks the offer against the RSL file and the registry contract
        ── PAYMENT-SIGNATURE ────────▶ facilitator settles an ordinary USDC transfer to payTo
                                       publisher calls registry.issue():
                                         payTo ─▶ author shares  +  receipt   (one transaction)
        ◀─ 200 + the page ────────────
```

**The receipt is tied to the payment by the contract, not by the publisher's word.**

- Each offer is paid to its own contract address, computed by the registry from the page's content hash, the RSL document's hash, the licence chosen and the crawler. Money there can only be for that purchase.
- `issue` is the only way to create a receipt. It fails unless the full price is at that address, and it moves the money to the authors in the same transaction.
- `issue` needs no signature. If a publisher takes a payment and stops, the crawler claims the receipt itself.
- The payment is a plain x402 `exact` transfer, so the client needs no custom scheme.

**One registry** ([`contracts/registry`](contracts/registry/src/lib.rs)) holds any number of publishers, pages, licences and sales. Listings are immutable: a new price or new terms is a new listing. Authors and shares come from the publisher's configuration ([`publisher/site.json`](publisher/site.json)), up to 10 authors per page. [`contracts/payment-slot`](contracts/payment-slot/src/lib.rs) is the 29-line contract behind each payment address; only the registry can move its funds.

**The dataset check** hashes each row's bytes and asks the registry whether the row's licensee holds a receipt from a publisher *the auditor* trusts:

| Result | Meaning |
|---|---|
| `LICENSED` | paid, and the licence permits AI training |
| `CRAWL_ONLY` | paid, but the licence does not permit AI training |
| `NO_RECEIPT` | never paid for, or changed since it was |
| `TERMS_MISMATCH` | the RSL file in the row is not the one the receipt was issued under |
| `UNAVAILABLE` | the ledger could not be read; never reported as "no receipt" |
| `INVALID_ROW` | the row has no content or licensee |

A dataset is JSON Lines: `{"id", "content" or "content_base64", "licensee", "url", "rsl"}`. Only the content and the licensee are required. The crawler writes this format.

## Try it

You need Node.js 22.12 or later.

```bash
git clone https://github.com/dnxcore/licensed-crawl-receipts
```

```bash
cd licensed-crawl-receipts && npm ci
```

### Check the published deployment (no keys, no setup)

Confirm the claims in this README against Testnet: deployed code, listings, the four sales and their transactions, and the example dataset.

```bash
npm run verify
```

Check the example dataset (four crawled pages, one altered, one never paid for):

```bash
npm run check
```

Check your own file:

```bash
npm run check -- path/to/dataset.jsonl
```

With your own file it uses your deployment if `npm run setup` has made one, and the published one otherwise. The first line of the output says which.

Open the web page for publishers and auditors at http://localhost:4173. It reads the ledger from your browser; nothing is uploaded.

```bash
npm run web
```

### Run the whole journey yourself

One command creates throwaway Testnet accounts, deploys both contracts, lists the pages, starts the publisher, buys all four pages over x402, interrupts two of the sales, recovers both without paying twice, and checks the resulting dataset. It takes a few minutes and needs no account or API key.

```bash
npm run demo
```

### Or step by step

Deploy and list (writes keys and your deployment to `.testnet/`, which git ignores):

```bash
npm run setup
```

Start the publisher on http://127.0.0.1:4500 and leave it running:

```bash
npm run publisher
```

In a second terminal, buy the pages. `--train` buys a training licence where the publisher offers one:

```bash
npm run crawl -- --train
```

```bash
npm run check -- .testnet/dataset.jsonl
```

With `npm run web` running, the page offers a "Show yours" link for your own deployment.

### Interrupted settlements

| What happened | What fixes it |
|---|---|
| The publisher's reply was lost after payment | Run `npm run crawl` again. It finds the receipt and collects the page with a signed proof, without paying. |
| The publisher was paid but wrote no receipt | The crawler asks it to finish, and otherwise calls `issue` itself. The publisher can also run `npm run reconcile`. |
| The signed payment never reached the ledger | The crawler waits until its authorisation has expired, then buys again. |
| Money arrived twice, or too little | `refund` on the registry returns it to the crawler, and only to the crawler. |

To rehearse these: `npm run crawl -- --drop-reply city-bees`, or start the publisher with `npm run publisher -- --fault-skip-issue`.

### After a Testnet reset

```bash
npm run demo -- --fresh
```

This redeploys everything. Add `--publish` to also rewrite `deployments/testnet.json` and `examples/`.

## On Testnet

Registry: [`CB3H2AMUJ4KPCU6ZH7ES32U2442NX7GKGDQ225J7D2CPKN2QD3HOCFGE`](https://stellar.expert/explorer/testnet/contract/CB3H2AMUJ4KPCU6ZH7ES32U2442NX7GKGDQ225J7D2CPKN2QD3HOCFGE)

| | |
|---|---|
| Registry WASM hash | `580b2f91b201c8212ed860053c7741a6dec1cca2fae15d60019a9f88a7c61ed3` |
| Payment-slot WASM hash | `7ccdf5d065215eb8047159683a7719bf25bb6a55975e67f3da80fe24759ffbf8` |
| Demo publisher | `GBT3NVJXNGIMLMZR5QGL7YMEVAKBJJ272PGFGIC4FPCVOH3LFS7KVCNQ` |
| Demo crawler | `GBOAEAJQNPQEAMPFYAA7NHWO5HSSBKCJMVPUJGV4S5W2VX2YSKJDU4SO` |
| Deploy transaction | [`e35f3a65…`](https://stellar.expert/explorer/testnet/tx/e35f3a6554a231cbc376f19707491cf0f1c336fedeec091e90ed1e31c742a0a1) |
| Lifetime extension (code and registry) | [`44c5ded0…`](https://stellar.expert/explorer/testnet/tx/44c5ded072efe3b21f4ffcf276d2b4dd1d66e97320984ea6c63d429baa9d9d85) |

The four sales of the published run:

| Page | Price (USDC) | x402 payment | Split and receipt | Note |
|---|---|---|---|---|
| tide-pools (training) | 0.03 | [`d626562b…`](https://stellar.expert/explorer/testnet/tx/d626562b0df9d75fd0b3a712b1723e89e972487a7c7e914ebf729d78edc6c218) | [`9915c818…`](https://stellar.expert/explorer/testnet/tx/9915c818cd5b0a4d147107ef21b29118d0a5cbcf322e1c5344cbac749dbff905) | |
| sourdough (crawl only) | 0.02 | [`42ea2f41…`](https://stellar.expert/explorer/testnet/tx/42ea2f41d20d4e1c627cf20a3901bbc48765adb2dd686479a287696da05bfe69) | [`0aec4eab…`](https://stellar.expert/explorer/testnet/tx/0aec4eabc26894867e42ac86f5c87d93a6971eb8cb30bfae8b284df05419a3dd) | publisher stopped after payment; the crawler issued the receipt |
| river-gauge (training) | 0.02 | [`6c2ecc56…`](https://stellar.expert/explorer/testnet/tx/6c2ecc564cf50daa90cd280ee8001ad40ea4e4f5926f1cabbfb5111945c96272) | [`ac653f8f…`](https://stellar.expert/explorer/testnet/tx/ac653f8f970151a4527b5be8ec3a3e1490121e7eef0ac5685a04faf402c4f984) | |
| city-bees (crawl only) | 0.01 | [`bb99a625…`](https://stellar.expert/explorer/testnet/tx/bb99a62543097ee2660ca204e4fb2daf0157bacde1579af25acce91e403e22a8) | [`846abae2…`](https://stellar.expert/explorer/testnet/tx/846abae2891a30d64ce681559a69e7029e079f8ae6382fee109b07bb77a75480) | reply lost; collected on the next run |

The registry, its code, the listings and these four receipts were extended to about 120 days on 23 December 2026. Full record: [`deployments/testnet.json`](deployments/testnet.json).

## Compared with what exists

| | What it does | What this adds, and what it lacks |
|---|---|---|
| [Cloudflare Pay Per Crawl](https://blog.cloudflare.com/introducing-pay-per-crawl/) ([docs](https://developers.cloudflare.com/ai-crawl-control/features/pay-per-crawl/what-is-pay-per-crawl/)) | Charges AI crawlers at the network edge with HTTP 402; a site sets a price for its zone; Cloudflare is merchant of record. In closed beta when checked. | Adds per-page terms, author splits and a public receipt anyone can verify, with no intermediary holding the money. Lacks everything Cloudflare has for **enforcement**: it cannot detect or block a crawler that does not pay, and it has no billing, scale or customers. |
| [RSL 1.0](https://rslstandard.org/rsl) | The vocabulary for licensing terms, plus a licence-server protocol that issues tokens to crawlers. | Uses RSL for the terms. It is not an RSL licence server and issues no RSL tokens. What it adds is a public, per-content-hash record that a payment under those terms happened. |
| Plain x402 paywalls | Pay per request. | The payment buys a lasting, checkable licence record for exact bytes, and is split to authors. |

## Cost

Measured on the published run, in network fees, separate from the page price:

- x402 payment: about 0.020 XLM, paid by the facilitator. Most of it is creating the balance entry of a new payment address.
- Split and receipt: about 0.027 to 0.030 XLM, paid by whoever calls `issue`.

Together about **0.05 XLM per sale**. At $0.113 per XLM (CoinGecko, 23 December 2026) that is roughly half a US cent, which is large next to a one-cent page. Prices of several cents absorb it; true sub-cent crawling would need batching, which is not built. Testnet fee settings can differ from Mainnet; Mainnet cost has not been measured.

To keep it that low, sale records are written with the network's minimum lifetime (about 7 days on Testnet). Anyone relying on a receipt can call `extend` for about 120 days more. An expired record is archived and restorable; the network does not treat it as absent.

## Limits

- **A receipt is only as good as its publisher.** It proves who was paid and under which terms, not that the seller owns the page. Anyone can list any content hash, which is why the auditor names the publishers they trust. Tying a publisher address to a domain is left to the auditor.
- **Exact bytes only.** A cleaned, chunked or reformatted copy hashes differently and shows as `NO_RECEIPT`. Check the dataset as crawled, or keep the crawled originals.
- **Public x402 facilitators may refuse the first payment.** It costs about 0.023 XLM to sponsor, over the default ceiling of 0.005 XLM; the x402.org Testnet facilitator rejected it (`invalid_exact_stellar_payload_fee_exceeds_maximum`). The publisher therefore runs the `@x402/stellar` facilitator itself by default. OpenZeppelin Channels was not tested.
- **No delivery guarantee.** The crawler pays before it sees the page. It rejects bytes that do not match the listed hash, but the money is not returned.
- **Part of RSL.** Usage permissions and prohibitions, and `crawl` or `purchase` payments in USD (taken 1:1 as USDC). Licences with user or country restrictions are not sold. Licences are discovered through the HTTP `Link` header only; no licence server, `robots.txt` discovery or encrypted media.
- **One author can hold up a sale.** If an author cannot receive USDC (for example after removing the trustline), `issue` fails as a whole. The money waits at the payment address until they can; `refund` does not apply to a full payment.
- **One licence per offer and crawler.** A changed page or new terms is a new listing.
- **No enforcement.** A crawler that fetches pages some other way is not stopped. Nothing here is legal advice, and a receipt grants no more than the publisher's terms say.
- **Local demo.** The publisher listens on your own computer, keeps its journal in a file and serves one payment at a time. A collection proof can be replayed for five minutes, so a real publisher must serve over HTTPS. Nothing is hosted.

## Development

Running the project needs only Node. Building the contracts also needs Rust (the version in `rust-toolchain.toml` installs itself through rustup) and [Stellar CLI](https://developers.stellar.org/docs/tools/cli) 30.

| Command | What it does |
|---|---|
| `npm test` | JavaScript tests: RSL parsing, and the publisher, crawler and dataset check over real HTTP against an in-memory ledger |
| `npm run test:contracts` | Contract tests, run against the WASM in `contracts/wasm/` |
| `npm run lint:contracts` | `cargo fmt --check` and `clippy -D warnings` |
| `npm run build:contracts` | Rebuild that WASM from source |
| `npm run web:build` | Build the static web page into `web/dist/` |

```
contracts/     registry and payment-slot (Rust, soroban-sdk 30)
publisher/     x402 server, reconcile, demo pages, their RSL files and author shares
crawler/       the paying crawler
src/           shared: RSL parser, registry reads, dataset check, x402 facilitator
cli/           setup, publisher, crawl, check, reconcile, verify, demo
web/           publisher and auditor page
deployments/   the published Testnet deployment; examples/ its dataset
```

Optional settings are in [`.env.example`](.env.example).

## Licence

[MIT](LICENSE)
