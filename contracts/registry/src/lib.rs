//! Licensed crawl receipts.
//!
//! One registry holds many publishers, pages and purchases.
//!
//! * A publisher **lists** an offer: the SHA-256 of a page, the SHA-256 of its RSL document, the
//!   licence inside that document, the uses it permits, a price and the authors' shares.
//! * A crawler pays the price to the offer's **payment address** for that crawler. This is an
//!   ordinary token `transfer`, so any x402 `exact` client can do it.
//! * **issue** moves the price from that address to the authors and writes the receipt in the same
//!   transaction. It is the only way to write a receipt, and it fails unless the money is there.
//!   Anyone may call it, so a publisher cannot take a payment and withhold the receipt.
#![no_std]

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, xdr::ToXdr, Address, BytesN, ContractExecutable, Env, Vec,
};

/// Bits of `uses`, after the RSL 1.0 usage vocabulary.
pub const USE_SEARCH: u32 = 1;
pub const USE_AI_TRAIN: u32 = 2;
pub const USE_AI_INPUT: u32 = 4;
pub const USE_AI_INDEX: u32 = 8;
const USE_ALL: u32 = USE_SEARCH | USE_AI_TRAIN | USE_AI_INPUT | USE_AI_INDEX;

const DAY_IN_LEDGERS: u32 = 17_280;
/// The registry, its code and every listing are kept alive for about 120 days. Purchase records are
/// written with the network's minimum lifetime, because rent is by far the largest cost of a sale;
/// anyone who relies on a receipt can `extend` it. An expired record is archived, not lost.
pub const TTL_LEDGERS: u32 = 120 * DAY_IN_LEDGERS;
const TTL_THRESHOLD: u32 = TTL_LEDGERS - DAY_IN_LEDGERS;

const MAX_AUTHORS: u32 = 10;
const BASIS_POINTS: u32 = 10_000;
const MAX_PAGE: u32 = 20;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Share {
    pub author: Address,
    /// Basis points. The shares of one listing add up to 10 000.
    pub bps: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Listing {
    pub publisher: Address,
    /// SHA-256 of the exact page bytes.
    pub content: BytesN<32>,
    /// SHA-256 of the exact RSL document bytes.
    pub terms: BytesN<32>,
    /// Which `<license>` of that document this offer sells.
    pub license: u32,
    pub uses: u32,
    pub price: i128,
    pub shares: Vec<Share>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub publisher: Address,
    pub crawler: Address,
    pub content: BytesN<32>,
    pub terms: BytesN<32>,
    pub license: u32,
    pub uses: u32,
    pub price: i128,
    pub listing: BytesN<32>,
    pub payment_address: Address,
    pub ledger: u32,
    pub issued_at: u64,
    /// Position in the publisher's sales, from zero.
    pub sale: u32,
}

/// An entry of a publisher's sales index: where to find the receipt.
#[contracttype]
#[derive(Clone)]
pub struct SaleRef {
    pub crawler: Address,
    pub content: BytesN<32>,
    pub listing: BytesN<32>,
}

#[contracttype]
enum Key {
    Asset,
    SlotWasm,
    Listing(BytesN<32>),
    /// Set when a refund had to deploy a payment address that has no receipt yet.
    Slot(BytesN<32>),
    /// publisher, crawler, content
    Receipts(Address, Address, BytesN<32>),
    SaleCount(Address),
    Sale(Address, u32),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidListing = 1,
    ListingConflict = 2,
    UnknownListing = 3,
    NotPaid = 4,
    AlreadyLicensed = 5,
    NothingToRefund = 6,
    PaymentComplete = 7,
}

#[contractevent]
pub struct Listed {
    #[topic]
    pub publisher: Address,
    #[topic]
    pub content: BytesN<32>,
    pub listing: BytesN<32>,
    pub uses: u32,
    pub price: i128,
}

#[contractevent]
pub struct Licensed {
    #[topic]
    pub publisher: Address,
    #[topic]
    pub crawler: Address,
    #[topic]
    pub content: BytesN<32>,
    pub listing: BytesN<32>,
    pub uses: u32,
    pub price: i128,
}

#[contractevent]
pub struct Refunded {
    #[topic]
    pub crawler: Address,
    pub listing: BytesN<32>,
    pub amount: i128,
}

#[contractclient(name = "SlotClient")]
pub trait Slot {
    fn sweep(env: Env, asset: Address, transfers: Vec<(Address, i128)>);
}

#[contract]
pub struct Registry;

#[contractimpl]
impl Registry {
    /// `asset` is the token every price is in; `slot_wasm` is the payment-slot code.
    pub fn __constructor(env: Env, asset: Address, slot_wasm: BytesN<32>) {
        env.storage().instance().set(&Key::Asset, &asset);
        env.storage().instance().set(&Key::SlotWasm, &slot_wasm);
        keep_instance(&env);
    }

    /// Publish an offer. Offers never change: new terms or a new price mean a new RSL document and
    /// so a new listing, and money already sent to an old payment address can still be claimed.
    pub fn list(env: Env, listing: Listing) -> BytesN<32> {
        listing.publisher.require_auth();
        validate(&env, &listing);
        let id = Self::listing_id(
            env.clone(),
            listing.publisher.clone(),
            listing.content.clone(),
            listing.terms.clone(),
            listing.license,
        );
        let key = Key::Listing(id.clone());
        match env.storage().persistent().get::<_, Listing>(&key) {
            Some(existing) if existing != listing => {
                panic_with_error!(&env, Error::ListingConflict)
            }
            Some(_) => {}
            None => {
                env.storage().persistent().set(&key, &listing);
                Listed {
                    publisher: listing.publisher,
                    content: listing.content,
                    listing: id.clone(),
                    uses: listing.uses,
                    price: listing.price,
                }
                .publish(&env);
            }
        }
        keep(&env, &key);
        keep_instance(&env);
        id
    }

    pub fn listing_id(
        env: Env,
        publisher: Address,
        content: BytesN<32>,
        terms: BytesN<32>,
        license: u32,
    ) -> BytesN<32> {
        let bytes = (publisher, content, terms, license).to_xdr(&env);
        env.crypto().sha256(&bytes).into()
    }

    pub fn get_listing(env: Env, listing: BytesN<32>) -> Option<Listing> {
        env.storage().persistent().get(&Key::Listing(listing))
    }

    /// Where `crawler` must send the price of `listing`. Usable before anything is deployed there.
    pub fn payment_address(env: Env, listing: BytesN<32>, crawler: Address) -> Address {
        env.deployer()
            .with_current_contract(salt(&env, &listing, &crawler))
            .deployed_address()
    }

    /// Pay the authors out of the crawler's payment address and write the receipt, atomically.
    pub fn issue(env: Env, listing: BytesN<32>, crawler: Address) -> Receipt {
        let offer = load(&env, &listing);
        let receipts_key = Key::Receipts(
            offer.publisher.clone(),
            crawler.clone(),
            offer.content.clone(),
        );
        let mut receipts: Vec<Receipt> = env
            .storage()
            .persistent()
            .get(&receipts_key)
            .unwrap_or_else(|| Vec::new(&env));
        if receipts.iter().any(|r| r.listing == listing) {
            panic_with_error!(&env, Error::AlreadyLicensed);
        }

        let payment_address = Self::payment_address(env.clone(), listing.clone(), crawler.clone());
        if balance(&env, &payment_address) < offer.price {
            panic_with_error!(&env, Error::NotPaid);
        }

        let mut transfers = Vec::new(&env);
        let mut left = offer.price;
        for (index, share) in offer.shares.iter().enumerate() {
            let amount = if index as u32 + 1 == offer.shares.len() {
                left
            } else {
                portion(offer.price, share.bps)
            };
            left -= amount;
            transfers.push_back((share.author, amount));
        }
        let deployed = env
            .storage()
            .persistent()
            .has(&Key::Slot(salt(&env, &listing, &crawler)));
        sweep(&env, &listing, &crawler, deployed, &transfers);

        let count_key = Key::SaleCount(offer.publisher.clone());
        let sale: u32 = env.storage().persistent().get(&count_key).unwrap_or(0);
        let receipt = Receipt {
            publisher: offer.publisher.clone(),
            crawler: crawler.clone(),
            content: offer.content.clone(),
            terms: offer.terms,
            license: offer.license,
            uses: offer.uses,
            price: offer.price,
            listing: listing.clone(),
            payment_address,
            ledger: env.ledger().sequence(),
            issued_at: env.ledger().timestamp(),
            sale,
        };
        receipts.push_back(receipt.clone());
        env.storage().persistent().set(&receipts_key, &receipts);
        env.storage().persistent().set(
            &Key::Sale(offer.publisher.clone(), sale),
            &SaleRef {
                crawler: crawler.clone(),
                content: offer.content.clone(),
                listing: listing.clone(),
            },
        );
        env.storage().persistent().set(&count_key, &(sale + 1));
        keep(&env, &Key::Listing(listing.clone()));
        keep_instance(&env);

        Licensed {
            publisher: offer.publisher,
            crawler,
            content: offer.content,
            listing,
            uses: offer.uses,
            price: offer.price,
        }
        .publish(&env);
        receipt
    }

    /// Return money that buys nothing to the crawler: a second payment for a licence it already
    /// holds, or an underpayment. A full, unclaimed payment is not refundable: call `issue`.
    pub fn refund(env: Env, listing: BytesN<32>, crawler: Address) -> i128 {
        let offer = load(&env, &listing);
        let payment_address = Self::payment_address(env.clone(), listing.clone(), crawler.clone());
        let amount = balance(&env, &payment_address);
        if amount <= 0 {
            panic_with_error!(&env, Error::NothingToRefund);
        }
        let licensed =
            Self::get_receipts(env.clone(), offer.publisher, crawler.clone(), offer.content)
                .iter()
                .any(|r| r.listing == listing);
        if !licensed && amount >= offer.price {
            panic_with_error!(&env, Error::PaymentComplete);
        }
        let transfers = Vec::from_array(&env, [(crawler.clone(), amount)]);
        let salt = salt(&env, &listing, &crawler);
        let key = Key::Slot(salt);
        // A receipt means `issue` deployed the address; otherwise remember that this call did.
        let deployed = licensed || env.storage().persistent().has(&key);
        sweep(&env, &listing, &crawler, deployed, &transfers);
        if !deployed {
            env.storage().persistent().set(&key, &true);
        }
        keep_instance(&env);
        Refunded {
            crawler,
            listing,
            amount,
        }
        .publish(&env);
        amount
    }

    /// Every licence `crawler` holds from `publisher` for the page with this content hash.
    pub fn get_receipts(
        env: Env,
        publisher: Address,
        crawler: Address,
        content: BytesN<32>,
    ) -> Vec<Receipt> {
        env.storage()
            .persistent()
            .get(&Key::Receipts(publisher, crawler, content))
            .unwrap_or_else(|| Vec::new(&env))
    }

    pub fn sales_count(env: Env, publisher: Address) -> u32 {
        env.storage()
            .persistent()
            .get(&Key::SaleCount(publisher))
            .unwrap_or(0)
    }

    /// A publisher's sales, oldest first, at most 20 per call.
    pub fn get_sales(env: Env, publisher: Address, start: u32, limit: u32) -> Vec<Receipt> {
        let count = Self::sales_count(env.clone(), publisher.clone());
        let end = count.min(start.saturating_add(limit.min(MAX_PAGE)));
        let mut sales = Vec::new(&env);
        for index in start..end {
            let Some(sale) = env
                .storage()
                .persistent()
                .get::<_, SaleRef>(&Key::Sale(publisher.clone(), index))
            else {
                continue;
            };
            let receipts =
                Self::get_receipts(env.clone(), publisher.clone(), sale.crawler, sale.content);
            if let Some(receipt) = receipts.iter().find(|r| r.listing == sale.listing) {
                sales.push_back(receipt);
            }
        }
        sales
    }

    /// Keep one licence, its place in the sales index and its listing alive for about 120 days.
    /// The caller pays the rent.
    pub fn extend(env: Env, listing: BytesN<32>, crawler: Address) {
        let offer = load(&env, &listing);
        let receipts = Self::get_receipts(
            env.clone(),
            offer.publisher.clone(),
            crawler.clone(),
            offer.content.clone(),
        );
        let Some(receipt) = receipts.iter().find(|r| r.listing == listing) else {
            panic_with_error!(&env, Error::NotPaid);
        };
        keep(
            &env,
            &Key::Receipts(offer.publisher.clone(), crawler, offer.content),
        );
        keep(&env, &Key::Sale(offer.publisher.clone(), receipt.sale));
        keep(&env, &Key::SaleCount(offer.publisher));
        keep(&env, &Key::Listing(listing));
        keep_instance(&env);
    }
}

fn validate(env: &Env, listing: &Listing) {
    let count = listing.shares.len();
    let mut valid = count > 0
        && count <= MAX_AUTHORS
        && listing.price > 0
        && listing.price <= i128::MAX / BASIS_POINTS as i128
        && listing.uses & !USE_ALL == 0;
    if valid {
        let mut total: u32 = 0;
        for (index, share) in listing.shares.iter().enumerate() {
            total = total.saturating_add(share.bps);
            // Every author gets something, and appears once.
            valid &= portion(listing.price, share.bps) > 0;
            valid &= listing.shares.first_index_of_author(&share.author) == index as u32;
        }
        valid &= total == BASIS_POINTS;
    }
    if !valid {
        panic_with_error!(env, Error::InvalidListing);
    }
}

trait FirstAuthor {
    fn first_index_of_author(&self, author: &Address) -> u32;
}

impl FirstAuthor for Vec<Share> {
    fn first_index_of_author(&self, author: &Address) -> u32 {
        let mut index = 0;
        for share in self.iter() {
            if share.author == *author {
                break;
            }
            index += 1;
        }
        index
    }
}

fn portion(price: i128, bps: u32) -> i128 {
    price * bps as i128 / BASIS_POINTS as i128
}

fn load(env: &Env, listing: &BytesN<32>) -> Listing {
    env.storage()
        .persistent()
        .get(&Key::Listing(listing.clone()))
        .unwrap_or_else(|| panic_with_error!(env, Error::UnknownListing))
}

fn asset(env: &Env) -> Address {
    env.storage().instance().get(&Key::Asset).unwrap()
}

fn balance(env: &Env, of: &Address) -> i128 {
    token::TokenClient::new(env, &asset(env)).balance(of)
}

fn salt(env: &Env, listing: &BytesN<32>, crawler: &Address) -> BytesN<32> {
    let bytes = (listing.clone(), crawler.clone()).to_xdr(env);
    env.crypto().sha256(&bytes).into()
}

/// Deploy the payment address if this is its first use, then move its funds.
fn sweep(
    env: &Env,
    listing: &BytesN<32>,
    crawler: &Address,
    deployed: bool,
    transfers: &Vec<(Address, i128)>,
) {
    let deployer = env
        .deployer()
        .with_current_contract(salt(env, listing, crawler));
    let address = if deployed {
        deployer.deployed_address()
    } else {
        let wasm: BytesN<32> = env.storage().instance().get(&Key::SlotWasm).unwrap();
        deployer.deploy_contract(
            ContractExecutable::Wasm(wasm),
            (env.current_contract_address(),),
        )
    };
    SlotClient::new(env, &address).sweep(&asset(env), transfers);
}

fn keep(env: &Env, key: &Key) {
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_LEDGERS);
}

fn keep_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_LEDGERS);
}
