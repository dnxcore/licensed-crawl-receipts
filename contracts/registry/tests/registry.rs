//! These tests run the compiled WASM in `contracts/wasm/`, the same files that are deployed.
//! Rebuild them with `npm run build:contracts`.
use receipts_registry::{
    Error, Listing, Receipt, RegistryClient, Share, TTL_LEDGERS, USE_AI_INPUT, USE_AI_TRAIN,
    USE_SEARCH,
};
use soroban_sdk::{
    testutils::{
        storage::{Instance as _, Persistent as _},
        Address as _, Events as _, IssuerFlags, Ledger as _,
    },
    token, Address, BytesN, Env, IntoVal, Vec,
};

const REGISTRY_WASM: &[u8] = include_bytes!("../../wasm/receipts_registry.wasm");
const SLOT_WASM: &[u8] = include_bytes!("../../wasm/payment_slot.wasm");
const PRICE: i128 = 100_000;

struct World {
    env: Env,
    registry: Address,
    asset: Address,
    publisher: Address,
    crawler: Address,
    authors: [Address; 3],
}

impl World {
    fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(1_000);
        let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
        sac.issuer().set_flag(IssuerFlags::RevocableFlag);
        let asset = sac.address();
        let slot = env.deployer().upload_contract_wasm(SLOT_WASM);
        let registry = env.register(REGISTRY_WASM, (asset.clone(), slot));
        let publisher = Address::generate(&env);
        let crawler = Address::generate(&env);
        let authors = [
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
        ];
        Self {
            env,
            registry,
            asset,
            publisher,
            crawler,
            authors,
        }
    }

    fn client(&self) -> RegistryClient<'_> {
        RegistryClient::new(&self.env, &self.registry)
    }

    fn digest(&self, byte: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[byte; 32])
    }

    fn listing(&self, page: u8, license: u32, uses: u32, bps: &[u32]) -> Listing {
        let mut shares = Vec::new(&self.env);
        for (author, bps) in self.authors.iter().zip(bps) {
            shares.push_back(Share {
                author: author.clone(),
                bps: *bps,
            });
        }
        Listing {
            publisher: self.publisher.clone(),
            content: self.digest(page),
            terms: self.digest(100 + page),
            license,
            uses,
            price: PRICE,
            shares,
        }
    }

    fn pay(&self, to: &Address, amount: i128) {
        token::StellarAssetClient::new(&self.env, &self.asset).mint(to, &amount);
    }

    fn balance(&self, of: &Address) -> i128 {
        token::TokenClient::new(&self.env, &self.asset).balance(of)
    }

    fn receipts(&self, page: u8) -> Vec<Receipt> {
        self.client()
            .get_receipts(&self.publisher, &self.crawler, &self.digest(page))
    }
}

fn fails_with<T: core::fmt::Debug, E: core::fmt::Debug>(
    result: Result<T, Result<soroban_sdk::Error, E>>,
    error: Error,
) {
    let found = result
        .expect_err("call should fail")
        .expect("contract error");
    assert_eq!(found, soroban_sdk::Error::from_contract_error(error as u32));
}

#[test]
fn a_paid_listing_is_split_to_its_own_authors_and_receipted() {
    let w = World::new();
    let r = w.client();
    let id = r.list(&w.listing(1, 0, USE_SEARCH, &[5_000, 3_000, 2_000]));
    let pay_to = r.payment_address(&id, &w.crawler);

    w.pay(&pay_to, PRICE);
    let receipt = r.issue(&id, &w.crawler);
    assert_eq!(w.env.events().all().events().len(), 4); // three transfers and `Licensed`

    assert_eq!(receipt.uses, USE_SEARCH);
    assert_eq!(receipt.price, PRICE);
    assert_eq!(receipt.payment_address, pay_to);
    assert_eq!(receipt.ledger, 1_000);
    let paid: [i128; 3] = core::array::from_fn(|i| w.balance(&w.authors[i]));
    assert_eq!(paid, [50_000, 30_000, 20_000]);
    assert_eq!(w.balance(&pay_to), 0);
    assert_eq!(w.receipts(1), Vec::from_array(&w.env, [receipt.clone()]));
    assert_eq!(r.sales_count(&w.publisher), 1);
    assert_eq!(
        r.get_sales(&w.publisher, &0, &20),
        Vec::from_array(&w.env, [receipt])
    );
}

#[test]
fn no_receipt_without_the_money() {
    let w = World::new();
    let r = w.client();
    let id = r.list(&w.listing(1, 0, USE_SEARCH, &[10_000]));
    fails_with(r.try_issue(&id, &w.crawler), Error::NotPaid);

    // One unit short is still unpaid.
    w.pay(&r.payment_address(&id, &w.crawler), PRICE - 1);
    fails_with(r.try_issue(&id, &w.crawler), Error::NotPaid);
    assert_eq!(w.receipts(1).len(), 0);
    assert_eq!(r.sales_count(&w.publisher), 0);
    fails_with(r.try_issue(&w.digest(9), &w.crawler), Error::UnknownListing);
}

#[test]
fn a_payment_counts_only_for_its_own_listing_and_crawler() {
    let w = World::new();
    let r = w.client();
    let first = r.list(&w.listing(1, 0, USE_SEARCH, &[10_000]));
    let second = r.list(&w.listing(2, 0, USE_SEARCH, &[10_000]));
    let other = Address::generate(&w.env);
    w.pay(&r.payment_address(&first, &w.crawler), PRICE);

    fails_with(r.try_issue(&second, &w.crawler), Error::NotPaid);
    fails_with(r.try_issue(&first, &other), Error::NotPaid);
    r.issue(&first, &w.crawler);
}

#[test]
fn anyone_can_claim_a_receipt_once_paid() {
    let w = World::new();
    let r = w.client();
    let id = r.list(&w.listing(1, 0, USE_SEARCH, &[10_000]));
    w.pay(&r.payment_address(&id, &w.crawler), PRICE);
    // No signature at all: the publisher cannot keep a payment and withhold the receipt.
    w.env.set_auths(&[]);
    r.issue(&id, &w.crawler);
    assert_eq!(w.receipts(1).len(), 1);
}

#[test]
fn one_registry_holds_many_pages_offers_and_purchases() {
    let w = World::new();
    let r = w.client();
    let crawl = r.list(&w.listing(1, 0, USE_SEARCH, &[6_000, 4_000]));
    let train = r.list(&w.listing(1, 1, USE_SEARCH | USE_AI_TRAIN, &[6_000, 4_000]));
    let page2 = r.list(&w.listing(2, 0, USE_AI_INPUT, &[10_000]));
    for id in [&crawl, &train, &page2] {
        w.pay(&r.payment_address(id, &w.crawler), PRICE);
        r.issue(id, &w.crawler);
    }
    let page1 = w.receipts(1);
    assert_eq!(page1.len(), 2);
    assert_eq!(page1.get(1).unwrap().uses, USE_SEARCH | USE_AI_TRAIN);
    assert_eq!(w.receipts(2).len(), 1);
    assert_eq!(r.sales_count(&w.publisher), 3);
    assert_eq!(r.get_sales(&w.publisher, &1, &20).len(), 2);
    assert_eq!(r.get_sales(&w.publisher, &0, &2).len(), 2);
    assert_eq!(r.get_sales(&w.publisher, &5, &20).len(), 0);
}

#[test]
fn paying_twice_buys_one_licence_and_the_rest_comes_back() {
    let w = World::new();
    let r = w.client();
    let id = r.list(&w.listing(1, 0, USE_SEARCH, &[10_000]));
    let pay_to = r.payment_address(&id, &w.crawler);
    w.pay(&pay_to, PRICE);
    fails_with(r.try_refund(&id, &w.crawler), Error::PaymentComplete);
    r.issue(&id, &w.crawler);

    w.pay(&pay_to, PRICE);
    fails_with(r.try_issue(&id, &w.crawler), Error::AlreadyLicensed);
    assert_eq!(r.refund(&id, &w.crawler), PRICE);
    assert_eq!(w.balance(&w.crawler), PRICE);
    assert_eq!(w.balance(&w.authors[0]), PRICE);
    fails_with(r.try_refund(&id, &w.crawler), Error::NothingToRefund);
}

#[test]
fn an_underpayment_can_be_refunded_and_then_paid_properly() {
    let w = World::new();
    let r = w.client();
    let id = r.list(&w.listing(1, 0, USE_SEARCH, &[10_000]));
    let pay_to = r.payment_address(&id, &w.crawler);
    w.pay(&pay_to, 10);
    assert_eq!(r.refund(&id, &w.crawler), 10);
    // The payment address is now deployed; the next sale must reuse it.
    w.pay(&pay_to, PRICE);
    r.issue(&id, &w.crawler);
    assert_eq!(w.balance(&w.authors[0]), PRICE);
}

#[test]
fn an_author_who_cannot_be_paid_stops_the_whole_receipt() {
    let w = World::new();
    let r = w.client();
    let id = r.list(&w.listing(1, 0, USE_SEARCH, &[5_000, 5_000]));
    let pay_to = r.payment_address(&id, &w.crawler);
    w.pay(&pay_to, PRICE);
    // The token refuses the second author, after the first has already been paid in the call.
    let admin = token::StellarAssetClient::new(&w.env, &w.asset);
    admin.set_authorized(&w.authors[1], &false);
    assert!(r.try_issue(&id, &w.crawler).is_err());
    assert_eq!(w.balance(&w.authors[0]), 0);
    assert_eq!(w.balance(&pay_to), PRICE);
    assert_eq!(w.receipts(1).len(), 0);

    // Once the author can receive, the same payment is claimed.
    admin.set_authorized(&w.authors[1], &true);
    r.issue(&id, &w.crawler);
    assert_eq!(w.balance(&w.authors[1]), PRICE / 2);
}

#[test]
fn listings_are_authorised_by_the_publisher_and_never_change() {
    let w = World::new();
    let r = w.client();
    let listing = w.listing(1, 0, USE_SEARCH, &[10_000]);
    let id = r.list(&listing);
    assert_eq!(r.list(&listing), id); // listing again is harmless
    assert_eq!(r.get_listing(&id), Some(listing.clone()));

    let mut dearer = listing.clone();
    dearer.price += 1;
    fails_with(r.try_list(&dearer), Error::ListingConflict);
    let mut wider = listing.clone();
    wider.uses |= USE_AI_TRAIN;
    fails_with(r.try_list(&wider), Error::ListingConflict);

    w.env.set_auths(&[]);
    assert!(r.try_list(&w.listing(2, 0, USE_SEARCH, &[10_000])).is_err());
}

#[test]
fn rejects_bad_shares_prices_and_uses() {
    let w = World::new();
    let r = w.client();
    let good = w.listing(1, 0, USE_SEARCH, &[6_000, 4_000]);

    let mut cases = std::vec::Vec::new();
    cases.push(w.listing(1, 0, USE_SEARCH, &[6_000, 3_999]));
    cases.push(w.listing(1, 0, USE_SEARCH, &[10_000, 0]));
    cases.push(w.listing(1, 0, 16, &[10_000]));
    let mut empty = good.clone();
    empty.shares = Vec::new(&w.env);
    cases.push(empty);
    let mut free = good.clone();
    free.price = 0;
    cases.push(free);
    let mut dust = good.clone();
    dust.price = 1; // 60 % of one unit is nothing
    cases.push(dust);
    let mut twice = good.clone();
    twice.shares.set(1, good.shares.get(0).unwrap());
    cases.push(twice);

    for case in &cases {
        fails_with(r.try_list(case), Error::InvalidListing);
    }
    r.list(&good);
}

#[test]
fn rounding_leftovers_go_to_the_last_author() {
    let w = World::new();
    let r = w.client();
    let mut listing = w.listing(1, 0, USE_SEARCH, &[3_333, 3_333, 3_334]);
    listing.price = 100;
    let id = r.list(&listing);
    w.pay(&r.payment_address(&id, &w.crawler), 100);
    r.issue(&id, &w.crawler);
    let paid: [i128; 3] = core::array::from_fn(|i| w.balance(&w.authors[i]));
    assert_eq!(paid, [33, 33, 34]);
}

#[test]
fn a_receipt_can_be_extended_by_anyone_who_relies_on_it() {
    let w = World::new();
    let r = w.client();
    let id = r.list(&w.listing(1, 0, USE_SEARCH, &[10_000]));
    fails_with(r.try_extend(&id, &w.crawler), Error::NotPaid);
    w.pay(&r.payment_address(&id, &w.crawler), PRICE);
    r.issue(&id, &w.crawler);

    let key = || {
        (
            soroban_sdk::Symbol::new(&w.env, "Receipts"),
            w.publisher.clone(),
            w.crawler.clone(),
            w.digest(1),
        )
            .into_val(&w.env)
    };
    let ttl = || {
        w.env.as_contract(&w.registry, || {
            let key: soroban_sdk::Val = key();
            w.env.storage().persistent().get_ttl(&key)
        })
    };
    // A sale alone pays only the network's minimum rent.
    assert!(ttl() < TTL_LEDGERS / 2);
    w.env.set_auths(&[]);
    r.extend(&id, &w.crawler);
    assert_eq!(ttl(), TTL_LEDGERS);
}

#[test]
fn writes_keep_the_registry_alive_for_about_120_days() {
    let w = World::new();
    w.client().list(&w.listing(1, 0, USE_SEARCH, &[10_000]));
    let ttl = w
        .env
        .as_contract(&w.registry, || w.env.storage().instance().get_ttl());
    assert!(ttl >= TTL_LEDGERS - 17_280);
}
