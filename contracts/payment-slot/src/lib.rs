//! A one-purpose payment address.
//!
//! The registry derives one of these addresses for every (listing, crawler) pair and offers it as
//! the x402 `payTo`. Money can sit there before the contract exists. The registry deploys it when
//! it needs to move the money, and it is the only caller this contract obeys.
#![no_std]

use soroban_sdk::{contract, contractimpl, contracttype, token, Address, Env, Vec};

#[contracttype]
enum Key {
    Registry,
}

#[contract]
pub struct PaymentSlot;

#[contractimpl]
impl PaymentSlot {
    pub fn __constructor(env: Env, registry: Address) {
        env.storage().instance().set(&Key::Registry, &registry);
    }

    /// Send this address's funds where the registry says.
    pub fn sweep(env: Env, asset: Address, transfers: Vec<(Address, i128)>) {
        let registry: Address = env.storage().instance().get(&Key::Registry).unwrap();
        registry.require_auth();
        let token = token::TokenClient::new(&env, &asset);
        let from = env.current_contract_address();
        for (to, amount) in transfers.iter() {
            token.transfer(&from, &to, &amount);
        }
    }
}
